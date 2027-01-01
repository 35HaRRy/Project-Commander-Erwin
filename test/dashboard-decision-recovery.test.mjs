import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

function loadDashboard(fetch) {
  const modules = new Map();
  function load(name) {
    if (modules.has(name)) return modules.get(name);
    const source = readFileSync(new URL(`../dashboard/src/${name}.ts`, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } });
    const exports = {};
    modules.set(name, exports);
    // Execute the actual frontend source against an isolated synthetic fetch,
    // no network access or shared browser/account state.
    new Function('exports', 'require', 'fetch', outputText)(exports, path => {
      assert.equal(path, './auth-api');
      return load('auth-api');
    }, fetch);
    return exports;
  }
  return { auth: load('auth-api'), api: load('api') };
}

const input = { jiraKey: 'ALPHA-1', run: 1, executionId: 'fixture', gate: 'plan-approval', revision: 'r1',
  decisionRound: 1, actor: 'operator@example.test', action: 'reject', reason: 'keep reason' };
const response = (body, status = 200) => new Response(JSON.stringify(body), { status });

function fixture({ secondStale = false, changedIdentity = false, deny = false, network = false } = {}) {
  const attempts = [];
  let probes = 0;
  const client = loadDashboard(async (path, init) => {
    if (path === '/api/auth/session') {
      probes++;
      return response({ kind: 'user', sessionId: changedIdentity && probes > 1 ? 'other' : 'same',
        csrfToken: probes === 1 ? 'old' : 'new', user: { userId: 'user' } });
    }
    assert.equal(path, '/api/dashboard/decisions');
    attempts.push({ body: JSON.parse(init.body), csrf: init.headers['x-csrf-token'] });
    if (network) throw new TypeError('network outcome unknown');
    if (deny) return response({ message: 'Forbidden' }, 403);
    if (attempts.length === 1 || secondStale) return response({ code: 'STALE_CSRF', message: 'stale' }, 403);
    return response({ status: 'duplicate', current: { actor: 'other operator' } });
  });
  return { ...client, attempts, probes: () => probes };
}

test('decision retries one explicit stale-CSRF pre-write failure with exact same payload and session', async () => {
  const f = fixture();
  assert.equal((await f.api.submitDecision(input)).status, 'duplicate');
  assert.deepEqual(f.attempts, [{ body: input, csrf: 'old' }, { body: input, csrf: 'new' }]);
  assert.equal(f.probes(), 2);
});

test('second stale token denial never causes a third attempt', async () => {
  const f = fixture({ secondStale: true });
  await assert.rejects(f.api.submitDecision(input), /stale/);
  assert.equal(f.attempts.length, 2);
  assert.equal(f.probes(), 2);
});

test('changed session, genuine denial or ambiguous network failure never retries', async () => {
  for (const options of [{ changedIdentity: true }, { deny: true }, { network: true }]) {
    const f = fixture(options);
    await assert.rejects(f.api.submitDecision(input));
    assert.equal(f.attempts.length, 1);
    assert.equal(f.probes(), options.changedIdentity ? 2 : 1);
  }
});
