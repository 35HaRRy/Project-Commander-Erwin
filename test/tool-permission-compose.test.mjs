import './fixtures/native-transport-preload.mjs';
import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

const base = process.env.SIMULATION_URL ?? 'http://127.0.0.1:3000';
async function api(path, body, headers = {}) {
  const res = await fetch(base + path, { headers: { 'content-type': 'application/json', ...headers },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(8_000) });
  return { status: res.status, body: await res.json() };
}
async function until(read, predicate) {
  for (let i = 0; i < 100; i++) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(200);
  }
  assert.fail('Tool permission fixture did not reach expected state');
}
function worker(script) {
  return new Promise((resolve, reject) => {
    const process = execFile('docker', ['compose', 'exec', '-T', 'worker', 'node', '--input-type=module', '-'],
      { timeout: 120_000, maxBuffer: 1_000_000 }, (error, stdout, stderr) => {
        if (error) reject(new Error(String(error) + '\n' + stderr)); else resolve(stdout);
      });
    process.stdin.end(script);
  });
}

test('real PostgreSQL + Temporal #147 dashboard update pauses a synthetic ACP read, exact approval consumes once, rejection and expired requests stay closed', async () => {
  const jiraKey = 'TOOL-' + randomInt(1, 1_000_000_000);
  const started = await api('/simulated-runs', {
    jiraKey, run: 1, supervisor: 'synthetic-supervisor', task: {
      title: 'Synthetic permission fixture', description: 'Hold a separate simulated Lead for test-only ACP permission routing.',
      acceptanceCriteria: ['A scoped mediated request requires exact human approval.'], labels: ['risk'], workType: 'standard-feature',
    },
  });
  assert.equal(started.status, 202);
  const plan = await until(() => api('/api/dashboard/queue'), r => r.body.items?.some(i => i.jiraKey === jiraKey && i.gate === 'plan-approval'));
  const p = plan.body.items.find(i => i.jiraKey === jiraKey && i.gate === 'plan-approval');
  const run = { jiraKey, run: 1, executionId: p.executionId, workflowId: p.workflowId };
  const fixture = Buffer.from((await readFile(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url), 'utf8')).replaceAll('PILOT-11', jiraKey)).toString('base64');
  const launch = mode => worker(`
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    import { mkdtemp, writeFile } from 'node:fs/promises';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { randomBytes } from 'node:crypto';
    const require = createRequire(import.meta.url);
    const { Pool } = require('pg');
    const { createRunToolPermissionPolicy, toolPermissionStore } = require('./dist/tool-permission-store.js');
    const { runClaudeCodePlanner } = require('./dist/claude-planner.js');
    const { roleContractFailure } = require('./dist/agent-execution.js');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const run = ${JSON.stringify(run)}, mode = ${JSON.stringify(mode)};
    const cwd = await mkdtemp(join(tmpdir(), 'tool-permission-fixture-'));
    const fixturePath = join(cwd, 'fake-acp.mjs');
    await writeFile(fixturePath, Buffer.from(${JSON.stringify(fixture)}, 'base64'));
    await writeFile(join(cwd, 'package.json'), '{"name":"fixture"}');
    try {
      const policy = createRunToolPermissionPolicy(pool, run, 4, JSON.stringify([{ action:'Read', target:'package.json', effect:'ask' }]));
      const work = runClaudeCodePlanner({ cwd, command: process.execPath, args: [fixturePath, 'planner'],
        env: { FAKE_ACP_PERMISSION_MAIN_ONLY: '1', FAKE_ACP_PLAN_JSON: JSON.stringify({ specification:'# Plan',
          acceptanceCriteria:['works'], subtasks:[{id:'one',files:['package.json']}], intendedFiles:['package.json'] }) },
        jiraKey: run.jiraKey, prompt:'Synthetic fixture only', toolPermissionPolicy:policy });
      if (mode === 'approve') {
        const result = await work;
        assert.equal(result.output.specification, '# Plan');
      } else {
        await assert.rejects(work, error => roleContractFailure(error)?.nonRetryable === true);
      }
      const store = toolPermissionStore(pool);
      const { rows: [last] } = await pool.query('SELECT revision, status FROM tool_permission_requests WHERE jira_key = $1 AND execution_id = $2 ORDER BY expires_at DESC LIMIT 1', [run.jiraKey, run.executionId]);
      assert.equal(last.status, mode === 'approve' ? 'consumed' : 'rejected');
      assert.equal(await store.consume(run, last.revision), 'closed');
      const stale = randomBytes(32).toString('hex');
      await store.open(run, 4, { role:'planner', action:'Read', target:'package.json', revision:stale, isActive:()=>true }, 1);
      await new Promise(resolve=>setTimeout(resolve, 25));
      assert.equal(await store.consume(run, stale), 'closed');
      assert.equal((await store.submit(run, { ...run, gate:'tool-permission', revision:stale, actor:'fixture', channel:'dashboard', verifiedByServer:true, action:'approve' })).status, 'stale');
      await store.close(run, stale);
      console.log('tool-permission-fixture: PASS');
    } finally { await pool.end(); }
  `);
  let previous;
  try {
    for (const action of ['approve', 'reject']) {
      const work = launch(action);
      // Don't let an early child failure wait silently until the API poll times out.
      const pending = await Promise.race([
        until(() => api('/api/dashboard/queue'), r => r.body.items?.some(i => i.jiraKey === jiraKey && i.gate === 'tool-permission' && i.revision !== previous)),
        work.then(() => assert.fail('ACP completed before the required ask')),
      ]);
      const item = pending.body.items.find(i => i.jiraKey === jiraKey && i.gate === 'tool-permission' && i.revision !== previous);
      const body = { jiraKey, run: 1, executionId: run.executionId, gate: item.gate, revision: item.revision,
        decisionRound: item.decisionRound, actor: 'untrusted-actor', action, ...(action === 'reject' ? { reason:'Synthetic denial' } : {}) };
      assert.equal((await api('/api/dashboard/decisions', body, {'x-erwin-no-auth':'1'})).status, 401);
      assert.equal((await api('/api/dashboard/decisions', {...body, revision: '0'.repeat(64)})).body.status, 'stale');
      if (previous) assert.equal((await api('/api/dashboard/decisions', {...body, revision: previous})).body.status, 'duplicate');
      const race = await Promise.all([api('/api/dashboard/decisions', body), api('/api/dashboard/decisions', body)]);
      assert.deepEqual(race.map(r => r.body.status).sort(), ['accepted', 'duplicate']);
      const result = race.find(r => r.body.status === 'accepted');
      assert.equal(result.body.current.actor, 'service:local-dev-cli');
      assert.equal(result.body.current.action, action);
      const duplicate = await api('/api/dashboard/decisions', {...body, action: action === 'approve' ? 'reject' : 'approve', reason: 'Second answer'});
      assert.equal(duplicate.body.status, 'duplicate');
      assert.equal(duplicate.body.current.action, action);
      assert.match(await work, /tool-permission-fixture: PASS/);
      previous = item.revision;
    }
  } finally {
    await api('/api/dashboard/decisions', { jiraKey, run:1, executionId:run.executionId, gate:p.gate, revision:p.revision,
      decisionRound:p.decisionRound, action:'reject', reason:'Finish synthetic fixture' });
  }
});
