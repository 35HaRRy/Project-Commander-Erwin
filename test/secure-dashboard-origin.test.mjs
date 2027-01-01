import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { createInMemoryAuthStore } from '../dist/auth-store.js';
import { registerAuthGuard } from '../dist/auth-middleware.js';
import { registerAuthApi } from '../dist/auth-api.js';
import { parseEnvServiceTokenEntries } from '../dist/auth.js';

const publicOrigin = 'https://erwin.example.test';
const oauth = { publicOrigin, github: {
  clientId: 'synthetic', clientSecret: 'synthetic', authorizeUrl: 'https://github.example.test/authorize',
  tokenUrl: 'https://github.example.test/token', userUrl: 'https://github.example.test/user', emailsUrl: 'https://github.example.test/emails',
} };
const trusted = '192.0.2.2';
const proxy = { host: 'erwin.example.test', 'x-forwarded-host': 'erwin.example.test', 'x-forwarded-proto': 'https' };

async function fixture(t) {
  let now = Date.now();
  const store = createInMemoryAuthStore(() => new Date(now));
  const a = await store.createUser({ email: 'alpha@example.test', displayName: 'Alpha', projectRoles: { ALPHA: 'admin' } });
  const b = await store.createUser({ email: 'beta@example.test', displayName: 'Beta', projectRoles: { BETA: 'admin' } });
  const [alpha, beta] = await Promise.all([a, b].map(u => store.createSession({ userId: u.userId, provider: 'github' })));
  const envServiceTokens = parseEnvServiceTokenEntries(JSON.stringify([
    { id: 'alpha-synthetic', name: 'alpha-synthetic', token: 'synthetic-bearer', role: 'operator', scopes: ['api:read', 'api:write'], projectKeys: ['ALPHA'] },
  ]));
  const audits = [];
  let writes = 0;
  async function replica() {
    const app = Fastify({ trustProxy: [trusted] });
    t.after(() => app.close());
    const config = { store, envServiceTokens, publicOrigin, requireCanonicalTransport: true,
      now: () => new Date(now), audit: event => { audits.push(event); throw Error('collector disconnected'); } };
    await registerAuthGuard(app, config);
    await registerAuthApi(app, { ...config, oauth, exchangeOAuthCode: async () => { throw Error('not called'); } });
    for (const path of ['/runs/:jiraKey/:run/plan', '/api/dashboard/tasks/:jiraKey/:run', '/simulated-runs/:jiraKey/:run/events', '/reports/runs/:jiraKey/:run']) {
      app.get(path, async () => ({ evidence: 'private run evidence' }));
    }
    app.post('/runs/:jiraKey/:run/cancel', async () => ({ writes: ++writes }));
    app.post('/api/dashboard/decisions', async () => ({ writes: ++writes }));
    app.post('/agent-assignments/preview', async () => ({ writes: ++writes }));
    app.post('/agent-assignment-changes', async () => ({ writes: ++writes }));
    return app;
  }
  const [app, other] = await Promise.all([replica(), replica()]);
  const cookie = s => ({ cookie: 'erwin_session=' + s.rawToken, 'x-csrf-token': s.session.csrfToken });
  const via = (server, request, extraHeaders = {}, address = trusted) => server.inject({
    ...request, remoteAddress: address, headers: { ...proxy, ...extraHeaders },
  });
  return { app, other, alpha, beta, cookie, via, audits, writes: () => writes, expire: () => { now += 61 * 60_000; } };
}

test('Run and Task path, not query or guessed trace, determines the Project authorization', async t => {
  const { app, cookie, alpha, via } = await fixture(t);
  for (const path of ['/runs/BETA-1/1/plan', '/api/dashboard/tasks/BETA-1/1', '/simulated-runs/BETA-1/1/events', '/reports/runs/BETA-1/1']) {
    assert.equal((await via(app, { method: 'GET', url: path + '?project=ALPHA&traceId=0123456789abcdef' }, cookie(alpha))).statusCode, 403, path);
    assert.equal((await via(app, { method: 'GET', url: path + '?traceId=0123456789abcdef' })).statusCode, 401, path);
  }
  const own = await via(app, { method: 'GET', url: '/api/dashboard/tasks/ALPHA-1/1' }, cookie(alpha));
  assert.equal(own.statusCode, 200);
  assert.equal(own.headers['cache-control'], 'no-store');
});

test('Browser mutation requires exact origin, same session CSRF and real trusted TLS proxy; service bearer is independent', async t => {
  const { app, other, alpha, beta, cookie, via, writes, expire, audits } = await fixture(t);
  const action = { method: 'POST', url: '/runs/ALPHA-1/1/cancel', payload: {} };
  for (const headers of [
    cookie(alpha), { ...cookie(alpha), origin: 'null' }, { ...cookie(alpha), origin: 'https://erwin.example.test.evil.test' },
    { ...cookie(alpha), origin: publicOrigin + ', https://evil.test' }, { ...cookie(alpha), origin: publicOrigin + '/' },
    { ...cookie(alpha), origin: publicOrigin, 'x-csrf-token': beta.session.csrfToken },
    { ...cookie(alpha), origin: publicOrigin, 'x-forwarded-proto': 'http' },
    { ...cookie(alpha), origin: publicOrigin, 'x-forwarded-proto': 'http, https' },
    { ...cookie(alpha), origin: publicOrigin, 'x-forwarded-host': 'evil.test' },
  ]) {
    assert.equal((await via(app, action, headers)).statusCode, 403, JSON.stringify(Object.keys(headers)));
  }
  assert.equal((await via(app, action, { ...cookie(alpha), origin: publicOrigin }, '192.0.2.9')).statusCode, 403);
  assert.equal(writes(), 0);
  assert.equal((await via(other, action, { ...cookie(alpha), origin: publicOrigin })).statusCode, 200);
  assert.equal((await app.inject({ ...action, headers: { authorization: 'Bearer synthetic-bearer' } })).statusCode, 200);
  assert.equal((await via(app, { method: 'POST', url: '/api/dashboard/decisions?project=ALPHA', payload: { jiraKey: 'BETA-1' } }, { ...cookie(alpha), origin: publicOrigin })).statusCode, 403);
  for (const path of ['/agent-assignments/preview', '/agent-assignment-changes']) {
    assert.equal((await via(app, { method: 'POST', url: path + '?project=ALPHA', payload: { scopeType: 'global' } },
      { ...cookie(alpha), origin: publicOrigin })).statusCode, 403);
  }
  assert.equal(writes(), 2);
  // An auth endpoint cannot bypass the same transport and CSRF boundary.
  assert.equal((await via(app, { method: 'POST', url: '/api/auth/logout' }, cookie(alpha))).statusCode, 403);
  assert.equal((await via(app, { method: 'GET', url: '/api/auth/login/github' }, {}, '192.0.2.9')).statusCode, 403);
  assert.equal((await via(app, { method: 'GET', url: '/api/auth/login/github?redirect=%2Fdashboard%2Ftasks%2FALPHA-1%2F1' })).statusCode, 302);
  expire();
  assert.equal((await via(other, action, { ...cookie(alpha), origin: publicOrigin })).statusCode, 401);
  assert.ok(audits.some(event => event.outcome === 'unauthorized'));
  assert.equal(JSON.stringify(audits).includes(alpha.rawToken), false);
});

test('only an authorized same-origin decision with a stale CSRF token gets a retryable pre-write code', async t => {
  const { app, other, alpha, beta, cookie, via, writes, expire } = await fixture(t);
  const action = { method: 'POST', url: '/api/dashboard/decisions', payload: { jiraKey: 'ALPHA-1' } };
  const headers = { ...cookie(alpha), origin: publicOrigin, 'x-csrf-token': beta.session.csrfToken };
  const stale = await via(app, action, headers);
  assert.equal(stale.statusCode, 403);
  assert.equal(stale.json().code, 'STALE_CSRF');
  assert.equal(writes(), 0);
  for (const [request, supplied, addr] of [
    [action, { ...headers, origin: 'https://foreign.example.test' }],
    [action, { ...headers, 'x-csrf-token': '' }],
    [action, { ...headers, 'x-forwarded-proto': 'http' }],
    [action, headers, '192.0.2.9'],
    [{ ...action, payload: { jiraKey: 'BETA-1' } }, headers],
    [{ ...action, url: '/api/dashboard/decisions?project=BETA' }, headers],
  ]) {
    const denied = await via(app, request, supplied, addr);
    assert.equal(denied.statusCode, 403);
    assert.notEqual(denied.json().code, 'STALE_CSRF');
  }
  assert.equal(writes(), 0);
  const refreshed = await via(other, { method: 'GET', url: '/api/auth/session' }, cookie(alpha));
  assert.equal(refreshed.statusCode, 200);
  const accepted = await via(other, action, { ...cookie(alpha), origin: publicOrigin, 'x-csrf-token': refreshed.json().csrfToken });
  assert.equal(accepted.statusCode, 200);
  assert.equal(writes(), 1);
  expire();
  const expired = await via(other, action, headers);
  assert.equal(expired.statusCode, 401);
  assert.notEqual(expired.json().code, 'STALE_CSRF');
});

test('real loopback HTTPS proxy overwrites spoofed headers; a shared session survives a backend switch', async t => {
  const { createServer, request: httpsRequest } = await import('node:https');
  const { request: httpRequest } = await import('node:http');
  const { readFile, mkdtemp, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const { once } = await import('node:events');
  const { registerHttpSecurity } = await import('../dist/http-security.js');
  const dir = await mkdtemp(join(tmpdir(), 'erwin-https-fixture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyFile = join(dir, 'key.pem');
  const certFile = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=erwin.example.test', '-addext', 'subjectAltName=DNS:erwin.example.test', '-keyout', keyFile, '-out', certFile],
  { stdio: 'ignore' });
  const [key, cert] = await Promise.all([readFile(keyFile), readFile(certFile)]);
  const store = createInMemoryAuthStore();
  const user = await store.createUser({ email: 'socket-pilot@example.test', displayName: 'Socket Pilot', projectRoles: { ALPHA: 'admin' } });
  const session = await store.createSession({ userId: user.userId, provider: 'github' });
  const first = Fastify({ trustProxy: ['127.0.0.2'] });
  const second = Fastify({ trustProxy: ['127.0.0.2'] });
  for (const [app, replica] of [[first, 1], [second, 2]]) {
    t.after(() => app.close());
    registerHttpSecurity(app);
    const options = { store, publicOrigin, requireCanonicalTransport: true };
    await registerAuthGuard(app, options);
    await registerAuthApi(app, { ...options, oauth });
    app.get('/api/dashboard/tasks/:jiraKey/:run', async () => ({ replica }));
    await app.listen({ host: '127.0.0.1', port: 0 });
  }
  let backend = first.server.address().port;
  const edge = createServer({ key, cert }, (incoming, outgoing) => {
    const forward = httpRequest({
      hostname: '127.0.0.1', port: backend, localAddress: '127.0.0.2', method: incoming.method,
      path: incoming.url, headers: { ...incoming.headers, host: 'erwin.example.test',
        'x-forwarded-host': 'erwin.example.test', 'x-forwarded-proto': 'https', 'x-forwarded-for': incoming.socket.remoteAddress },
    }, response => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    forward.on('error', () => outgoing.writeHead(502).end());
    incoming.pipe(forward);
  });
  t.after(() => new Promise(resolve => edge.close(resolve)));
  edge.listen(0, '127.0.0.1');
  await once(edge, 'listening');
  const browser = { cookie: 'erwin_session=' + session.rawToken, 'x-csrf-token': session.session.csrfToken };
  const call = (path, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
    const request = httpsRequest({
      hostname: '127.0.0.1', port: edge.address().port, servername: 'erwin.example.test', ca: cert,
      rejectUnauthorized: true, path, method, headers: { host: 'erwin.example.test', ...headers },
    }, response => {
      let body = '';
      response.setEncoding('utf8').on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
      response.on('error', reject);
    });
    request.on('error', reject).end();
  });
  const detailPath = '/api/dashboard/tasks/ALPHA-1/1';
  const own = await call(detailPath, { headers: { ...browser, 'x-forwarded-proto': 'http', 'x-forwarded-host': 'evil.example.test' } });
  assert.equal(own.status, 200, own.body);
  assert.equal(own.headers['strict-transport-security'], 'max-age=31536000');
  assert.equal(JSON.parse(own.body).replica, 1);
  const forged = await fetch('http://127.0.0.1:' + backend + detailPath, {
    headers: { ...browser, 'x-forwarded-host': 'erwin.example.test', 'x-forwarded-proto': 'https' },
  });
  assert.equal(forged.status, 403);
  backend = second.server.address().port;
  assert.equal(JSON.parse((await call(detailPath, { headers: browser })).body).replica, 2);
  assert.equal((await call('/api/auth/logout', { method: 'POST', headers: { ...browser, origin: 'https://foreign.example.test' } })).status, 403);
  assert.equal((await call('/api/auth/logout', { method: 'POST', headers: { ...browser, origin: publicOrigin } })).status, 200);
  backend = first.server.address().port;
  assert.equal((await call(detailPath, { headers: browser })).status, 401);
});

test('production Slack gate links use the configured Task URL and preserve decision identity', async () => {
  const { createSlackActivities } = await import('../dist/slack-decision.js');
  let captured;
  const sender = async (_url, options) => {
    captured = JSON.parse(options.body);
    return new Response(null, { status: 200 });
  };
  const run = { jiraKey: 'ALPHA-42', run: 2, workflowId: 'lead/ALPHA-42/2', executionId: '978235ca-a12d-4b7f-8822-89a8cc4c105b' };
  const request = { gate: 'plan-approval', revision: 'sha-approval', decisionRound: 3, reason: 'Synthetic', evidenceUrl: 'http://127.0.0.1:3000/runs/ALPHA-42/2/plan', actions: ['approve', 'reject'] };
  const activities = createSlackActivities({ url: 'http://127.0.0.1:5678/synthetic', token: 'not-real', publicOrigin }, sender);
  await activities.notifyHumanDecision({ run, request, supervisor: 'USYNTHETIC', reminder: false });
  const message = captured.message;
  assert.match(message.text, /https:\/\/erwin\.example\.test\/dashboard\/tasks\/ALPHA-42\/2/);
  assert.equal(message.text.includes('127.0.0.1'), false);
  const binding = JSON.parse(message.blocks[2].elements[0].value);
  assert.deepEqual(binding, { jiraKey: 'ALPHA-42', run: 2, executionId: run.executionId, gate: request.gate, revision: request.revision, decisionRound: request.decisionRound });
  assert.equal(message.unfurl_links, false);
  assert.equal(request.evidenceUrl, 'http://127.0.0.1:3000/runs/ALPHA-42/2/plan', 'persisted request stays unchanged');
});

test('unfiltered assignment history cannot expose another Project via the newly published dashboard settings API', async t => {
  const { registerAgentAssignments } = await import('../dist/agent-assignment-api.js');
  const store = createInMemoryAuthStore();
  const user = await store.createUser({ email: 'viewer@example.test', displayName: 'Viewer', projectRoles: { ALPHA: 'viewer' } });
  const session = await store.createSession({ userId: user.userId, provider: 'github' });
  const app = Fastify();
  t.after(() => app.close());
  await registerAuthGuard(app, { store });
  const rows = ['ALPHA', 'BETA', null].map((project_key, i) => ({
    version_id: 'fixture-' + i, project_key, scope_type: project_key ? 'project' : 'global',
    created_by: 'synthetic', created_at: '2026-12-31T10:00:00Z', summary: 'fixture',
    assignments: {}, project_policy: {}, pull_request: {}, approved_at: null, activated_at: null, superseded_at: null,
  }));
  await registerAgentAssignments(app, { approvalVerifier: {}, pool: {
    async query(sql) {
      assert.match(sql, /SELECT \* FROM agent_assignment_versions/);
      return { rows };
    },
  } });
  const headers = { cookie: 'erwin_session=' + session.rawToken };
  const own = await app.inject({ method: 'GET', url: '/agent-assignment-changes', headers });
  assert.equal(own.statusCode, 200);
  assert.deepEqual(own.json().changes.map(change => change.projectKey), ['ALPHA']);
  assert.equal((await app.inject({ method: 'GET', url: '/agent-assignment-changes?projectKey=BETA', headers })).statusCode, 403);
});

test('Run-bound internal memory and retro routes reject foreign body Projects before loading or pinning evidence', async t => {
  const { registerMemoryConsolidationApi } = await import('../dist/memory-consolidation-api.js');
  const { registerRetroMemoryApi } = await import('../dist/retro-memory-api.js');
  const store = createInMemoryAuthStore();
  const user = await store.createUser({ email: 'memory-operator@example.test', displayName: 'Memory Operator', projectRoles: { ALPHA: 'operator' } });
  const session = await store.createSession({ userId: user.userId, provider: 'github' });
  const tokens = parseEnvServiceTokenEntries(JSON.stringify([
    { id: 'memory-alpha', name: 'memory-alpha', token: 'synthetic-memory-token', role: 'operator',
      scopes: ['api:read', 'api:write'], projectKeys: ['ALPHA'] },
  ]));
  const reads = [];
  const memory = {
    async readRunMemoryContextPin() { reads.push('pin-read'); return null; },
    async listActiveEntries({ projectKey }) { reads.push(projectKey); return []; },
    async pinRunMemoryContext(_identity, resolved) { reads.push('pin-write'); return resolved; },
  };
  const retro = { async readRetroRun() { reads.push('retro-read'); throw Error('foreign retro must not be read'); } };
  const app = Fastify({ ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  t.after(() => app.close());
  await registerAuthGuard(app, { store, envServiceTokens: tokens });
  await app.register(registerMemoryConsolidationApi, { store: memory });
  await app.register(registerRetroMemoryApi, { store: retro });
  const service = { authorization: 'Bearer synthetic-memory-token' };
  const browser = { cookie: 'erwin_session=' + session.rawToken, origin: 'http://127.0.0.1:3000', 'x-csrf-token': session.session.csrfToken };
  for (const headers of [service, browser]) {
    for (const action of ['memory-context/pin', 'retro']) {
      for (const query of ['', '?project=ALPHA']) {
        const response = await app.inject({ method: 'POST', url: '/runs/ALPHA-1/1/' + action + query,
          headers, payload: { projectKey: 'BETA' } });
        assert.equal(response.statusCode, 403, action + query);
      }
    }
    assert.equal((await app.inject({ method: 'POST', url: '/runs/BETA-1/1/memory-context/pin',
      headers, payload: { projectKey: 'ALPHA' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/runs/ALPHA-1/1/memory-context/pin?project=BETA',
      headers, payload: { projectKey: 'ALPHA' } })).statusCode, 403);
  }
  assert.deepEqual(reads, [], 'no foreign memory read, write, or retro lookup');
  const valid = await app.inject({ method: 'POST', url: '/runs/ALPHA-1/1/memory-context/pin?project=ALPHA',
    headers: service, payload: { projectKey: 'ALPHA' } });
  assert.equal(valid.statusCode, 200, valid.body);
  assert.deepEqual(reads, ['pin-read', 'ALPHA', 'pin-write']);
  assert.equal(valid.json().projectKey, 'ALPHA');

  // Independently verify the actual handlers derive their Project from the
  // path even when mounted in a smaller service without the common guard.
  reads.length = 0;
  const isolated = Fastify();
  t.after(() => isolated.close());
  await isolated.register(registerMemoryConsolidationApi, { store: memory });
  await isolated.register(registerRetroMemoryApi, { store: retro });
  for (const action of ['memory-context/pin', 'retro']) {
    assert.equal((await isolated.inject({ method: 'POST', url: '/runs/ALPHA-1/1/' + action,
      payload: { projectKey: 'BETA' } })).statusCode, 403);
  }
  assert.deepEqual(reads, []);
});

test('non-path memory invalidation cannot use own durable evidence to target another Project or global scope', async t => {
  const { registerRetroMemoryApi } = await import('../dist/retro-memory-api.js');
  const auth = createInMemoryAuthStore();
  const tokens = parseEnvServiceTokenEntries(JSON.stringify([
    { id: 'alpha', name: 'alpha', token: 'synthetic-alpha', role: 'operator', scopes: ['api:read', 'api:write'], projectKeys: ['ALPHA'] },
    { id: 'global', name: 'global', token: 'synthetic-global', role: 'admin', scopes: ['api:read', 'api:write'] },
  ]));
  const reads = [];
  let proposal;
  const retro = {
    async readRetroRun() { reads.push('retro-read'); return { workflowId: 'fixture', executionId: 'fixture' }; },
    async appendProposals(_identity, proposals) { reads.push('proposal-write'); proposal = proposals[0]; return { insertedCount: 1 }; },
    async readProposalByFingerprint() { return proposal; },
  };
  const pool = { async query() { reads.push('durable-read'); return { rows: [{}] }; } };
  const app = Fastify({ ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  t.after(() => app.close());
  await registerAuthGuard(app, { store: auth, envServiceTokens: tokens });
  await app.register(registerRetroMemoryApi, { store: retro, pool });
  const body = {
    jiraKey: 'ALPHA-1', run: 1, scope: 'project', projectKey: 'ALPHA',
    invalidatesEntryId: 'memory/security.md#fixture', targetPath: 'memory/security.md',
    title: 'Fixture evidence', lesson: 'Synthetic verified regression', sourceKind: 'test-result',
    evidence: [{ source: 'test-result', ref: 'ci:fixture', summary: 'Durable fixture' }],
  };
  await app.register((await import('../dist/memory-consolidation-api.js')).registerMemoryConsolidationApi, { store: {
    async listConsolidationRuns() { reads.push('unscoped-runs'); return []; },
    async readConsolidationRun() { reads.push('unscoped-run'); return null; },
    async listActiveEntries() { reads.push('entries'); return []; },
    async withSerialLock() { reads.push('consolidation-write'); throw Error('unexpected consolidation'); },
  } });
  const service = { authorization: 'Bearer synthetic-alpha' };
  const submit = (payload, query = '', headers = service) => app.inject({
    method: 'POST', url: '/memory/proposals/invalidation' + query, headers, payload,
  });
  for (const [payload, query] of [
    [{ ...body, projectKey: 'BETA' }, ''],
    [{ ...body, projectKey: 'BETA' }, '?project=ALPHA'],
    [body, '?projectKey=BETA'],
    [body, '?jiraKey=ALPHA-2'],
    [{ ...body, scope: 'global', projectKey: null }, ''],
  ]) assert.equal((await submit(payload, query)).statusCode, 403);
  for (const request of [
    { method: 'GET', url: '/memory/consolidation/runs' },
    { method: 'GET', url: '/memory/consolidation/runs/00000000-0000-0000-0000-000000000001?project=ALPHA' },
    { method: 'GET', url: '/memory/entries' },
    { method: 'POST', url: '/memory/consolidation/run?project=ALPHA', payload: { triggerKind: 'weekly' } },
    { method: 'POST', url: '/memory/consolidation/run', payload: { triggerKind: 'task-close', scope: 'project', projectKey: 'ALPHA', triggeredByJiraKey: 'BETA-1' } },
    { method: 'POST', url: '/memory/consolidation/run', payload: { triggerKind: 'task-close', projectKey: 'ALPHA' } },
  ]) assert.equal((await app.inject({ ...request, headers: service })).statusCode, 403, request.url);
  for (const url of ['/memory/consolidation/runs?project=ALPHA', '/memory/entries?project=ALPHA']) {
    assert.equal((await app.inject({ method: 'GET', url, headers: service })).statusCode, 400);
  }
  assert.deepEqual(reads, [], 'deny before any evidence lookup or proposal write');
  const own = await submit(body, '?projectKey=ALPHA&jiraKey=ALPHA-1');
  assert.equal(own.statusCode, 201, own.body);
  assert.equal(own.json().event.projectKey, 'ALPHA');
  const global = await submit({ ...body, scope: 'global', projectKey: null }, '', { authorization: 'Bearer synthetic-global' });
  assert.equal(global.statusCode, 201, global.body);
  assert.equal(global.json().event.projectKey, null);
  const isolated = Fastify();
  t.after(() => isolated.close());
  await isolated.register(registerRetroMemoryApi, { store: retro, pool });
  reads.length = 0;
  assert.equal((await isolated.inject({ method: 'POST', url: '/memory/proposals/invalidation', payload: { ...body, projectKey: 'BETA' } })).statusCode, 403);
  assert.deepEqual(reads, []);
});
