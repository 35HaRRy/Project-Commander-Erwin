import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

test('real HTTP: shared PostgreSQL webhook receipts reject forged/replayed deliveries across replicas and restart', () => {
  const fixture = String.raw`
    import assert from 'node:assert/strict';
    import { createHmac, randomUUID } from 'node:crypto';
    import { createRequire } from 'node:module';
    import Fastify from 'fastify';
    const require = createRequire(import.meta.url);
    const { Pool } = require('pg');
    const { pgWebhookDeliveryStore, verifyJiraDelivery } = require('./dist/webhook-delivery.js');
    const { registerJiraWebhook } = require('./dist/jira-webhook.js');
    const { registerHttpSecurity } = require('./dist/http-security.js');
    const secret = 'synthetic-receipt-test';
    const pools = [new Pool({ connectionString: 'postgresql://control_writer:local-control-writer@postgres:5432/erwin' }),
                   new Pool({ connectionString: 'postgresql://control_writer:local-control-writer@postgres:5432/erwin' })];
    const stores = pools.map(pgWebhookDeliveryStore);
    const suffix = randomUUID();
    const makeBody = (n) => JSON.stringify({
      webhookEvent: 'jira:issue_updated', timestamp: Date.now(),
      issue: { key: 'TEST-' + n, fields: { customfield_10001: 1, summary: suffix } },
    });
    const sign = (body, key = secret) => 'sha256=' + createHmac('sha256', key).update(body).digest('hex');
    const deliveryOf = (body) => verifyJiraDelivery(Buffer.from(body), sign(body), secret);
    const apps = [];
    const calls = [];
    const audit = [];
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let failOnce = true;
    let firstPending;
    const makeReplica = async (store, rateLimit = 20) => {
      const app = Fastify();
      apps.push(app);
      registerHttpSecurity(app, { limits: { jira: rateLimit }, now: () => 0, audit: e => audit.push(e) });
      await app.register(registerJiraWebhook, { secret, runField: 'customfield_10001', deliveryStore: store,
        audit: e => audit.push(e),
        async routeRun(run) {
          calls.push(run.jiraKey);
          if (run.jiraKey === 'TEST-1') { entered.resolve(); await release.promise; }
          if (run.jiraKey === 'TEST-2' && failOnce) { failOnce = false; throw new Error('known fixture failure'); }
        },
      });
      const url = await app.listen({ host: '127.0.0.1', port: 0 });
      return { app, url };
    };
    const send = (url, body, signature = sign(body), deliveryHeader = 'a') => fetch(url + '/webhooks/jira', {
      method: 'POST', body, signal: AbortSignal.timeout(4_000),
      headers: { 'content-type': 'application/json', 'x-hub-signature': signature, 'x-atlassian-webhook-identifier': deliveryHeader },
    });
    const read = async (body) => (await pools[0].query(
      'SELECT status, attempt FROM verified_webhook_deliveries WHERE provider = $1 AND delivery_digest = $2',
      ['jira', deliveryOf(body).digest],
    )).rows[0];
    try {
      const a = await makeReplica(stores[0]);
      const b = await makeReplica(stores[1]);
      const body = makeBody(1);
      assert.equal((await send(a.url, body, sign(body, 'wrong'))).status, 401);
      assert.equal(await read(body), undefined, 'forgeries cannot even reserve an authenticated identity');
      firstPending = send(a.url, body);
      await Promise.race([
        entered.promise,
        firstPending.then(response => { throw new Error('receipt dispatch failed before entering handler: HTTP ' + response.status); }),
      ]);
      assert.equal((await read(body)).status, 'processing', 'durable claim precedes dispatch');
      const busy = await send(b.url, body, sign(body), 'forged-different-id');
      assert.equal(busy.status, 503);
      assert.equal(calls.length, 1);
      release.resolve();
      assert.equal((await firstPending).status, 202);
      assert.deepEqual(await read(body), { status: 'completed', attempt: 1 });
      const replay = await send(b.url, body);
      assert.equal(replay.status, 202);
      assert.equal(replay.headers.get('x-erwin-webhook-replay'), 'true');
      await a.app.close();
      const restarted = await makeReplica(stores[0]);
      assert.equal((await send(restarted.url, body)).headers.get('x-erwin-webhook-replay'), 'true');
      assert.equal(calls.filter(k => k === 'TEST-1').length, 1);
      const retryBody = makeBody(2);
      assert.equal((await send(b.url, retryBody)).status, 500);
      assert.deepEqual(await read(retryBody), { status: 'failed', attempt: 1 });
      assert.equal((await send(restarted.url, retryBody)).status, 202);
      assert.deepEqual(await read(retryBody), { status: 'completed', attempt: 2 });
      assert.equal(calls.filter(k => k === 'TEST-2').length, 2);
      // Simulate process loss after a committed reserve without knowing whether a downstream side effect happened.
      const uncertainBody = makeBody(3);
      const uncertain = await stores[0].claim(deliveryOf(uncertainBody));
      assert.equal(uncertain.status, 'claimed');
      assert.equal((await send(b.url, uncertainBody)).status, 503);
      assert.equal(calls.includes('TEST-3'), false);
      await assert.rejects(stores[1].settle(deliveryOf(uncertainBody), randomUUID(), 'completed'));
      assert.equal((await read(uncertainBody)).status, 'processing');
      const burst = await makeReplica(stores[1], 4);
      const replies = await Promise.all([4, 5, 6, 7].map((i) => send(burst.url, makeBody(i))));
      assert.deepEqual(replies.map(r => r.status), [202, 202, 202, 202]);
      const extra = makeBody(8);
      assert.equal((await send(burst.url, extra)).status, 429);
      assert.equal(await read(extra), undefined, 'rate control runs before receipt/dispatch');
      assert.ok(audit.some(e => e.outcome === 'retried' && e.attempt === 2));
      assert.ok(audit.some(e => e.outcome === 'throttled'));
      assert.ok(!JSON.stringify(audit).includes(secret));
      console.log('webhook-replica-fixture: PASS');
    } finally {
      release.resolve();
      await firstPending?.catch(() => undefined);
      await Promise.allSettled(apps.map(app => app.close()));
      await Promise.all(pools.map(pool => pool.end()));
    }
  `;
  const output = execFileSync('docker', ['compose', 'exec', '-T', 'worker', 'node', '--input-type=module', '-'], {
    encoding: 'utf8', timeout: 45_000, input: fixture,
  });
  assert.match(output, /webhook-replica-fixture: PASS/);
});
