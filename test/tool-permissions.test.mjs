import './fixtures/native-transport-preload.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runClaudeCodePlanner } from '../dist/claude-planner.js';
import { roleContractFailure } from '../dist/agent-execution.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
async function plannerOptions(toolPermissionPolicy) {
  const cwd = await mkdtemp(join(tmpdir(), 'erwin-tool-permission-'));
  await writeFile(join(cwd, 'package.json'), '{"name":"fixture"}');
  return { cwd, command: process.execPath, args: [fixture, 'planner'], jiraKey: 'PILOT-11', prompt: 'Plan',
    env: { ...process.env, FAKE_ACP_PERMISSION_MAIN_ONLY: '1', FAKE_ACP_PLAN_JSON: JSON.stringify({ specification: '# Goal\nPlan only', acceptanceCriteria: ['works'],
      subtasks: [{ id: 'one', files: ['package.json'] }], intendedFiles: ['package.json'] }) }, toolPermissionPolicy };
}

test('a deny rule outranks ask and allow in the actual ACP filesystem entry point', async () => {
  let asked = 0;
  const options = await plannerOptions({ rules: [
    { action: 'Read', target: '**', effect: 'allow' },
    { action: 'Read', target: 'package.json', effect: 'ask' },
    { action: 'Read', target: 'package.json', effect: 'deny' },
  ], ask: async () => { asked++; return true; } });
  await assert.rejects(runClaudeCodePlanner(options), error => {
    assert.equal(roleContractFailure(error)?.nonRetryable, true);
    return error.reason === 'tool-denied';
  });
  assert.equal(asked, 0);
});

test('an eligible ask pauses the exact ACP request and human rejection is non-retryable', async () => {
  let asked = 0;
  const options = await plannerOptions({ rules: [
    { action: 'Read', target: '**', effect: 'allow' },
    { action: 'Read', target: 'package.json', effect: 'ask' },
  ], ask: async (request) => {
    asked++;
    assert.equal(request.action, 'Read');
    assert.equal(request.target, 'package.json');
    assert.match(request.revision, /^[a-f0-9]{64}$/);
    await new Promise(resolve => setTimeout(resolve, 20));
    return false;
  } });
  await assert.rejects(runClaudeCodePlanner(options), error => roleContractFailure(error)?.nonRetryable === true);
  assert.equal(asked, 1);
});

test('one authorized ask resumes only the current mediated operation', async () => {
  const requests = [];
  const options = await plannerOptions({ rules: [{ action: 'Read', target: 'package.json', effect: 'ask' }],
    ask: async request => { requests.push(request); return true; } });
  assert.equal((await runClaudeCodePlanner(options)).output.specification, '# Goal\nPlan only');
  assert.equal(requests.length, 1);
});

test('all four action kinds intersect the immutable ceiling and unknown actions deny', async () => {
  const { getRoleContract } = await import('../dist/role-contract.js');
  const { parseToolPermissionRules, resolveToolPermission, rejectNativePermission } = await import('../dist/tool-permissions.js');
  const rules = parseToolPermissionRules([
    { action: 'Read', target: '**', effect: 'deny' },
    { action: 'Read', target: '**', effect: 'allow', projectKey: 'PILOT' },
    { action: 'Write', target: '**', effect: 'allow' },
    { action: 'Exec', target: '**', effect: 'allow' },
    { action: 'Fetch', target: '**', effect: 'ask' },
  ]);
  const context = { projectKey: 'PILOT', inScope: true, protectedOperation: false };
  const role = getRoleContract('implementer');
  assert.equal(resolveToolPermission(role, 'Read', 'src/file.ts', rules, context), 'deny');
  assert.equal(resolveToolPermission(role, 'Write', 'src/file.ts', rules, context), 'allow');
  assert.equal(resolveToolPermission(role, 'Write', 'src/file.ts', rules, { ...context, protectedOperation: true }), 'deny');
  assert.equal(resolveToolPermission(getRoleContract('reviewer'), 'Write', 'src/file.ts', rules, context), 'deny');
  for (const action of ['Exec', 'Fetch', 'Unknown']) assert.equal(resolveToolPermission(role, action, 'target', rules, context), 'deny');
  assert.throws(() => parseToolPermissionRules([{ action: 'unknown', effect: 'allow', target: '**' }]), /tool-denied/);
  assert.deepEqual(rejectNativePermission({options: [{ optionId: 'dup', kind: 'reject_once' }, { optionId: 'dup', kind: 'allow_once' }]}),
    { outcome: 'cancelled' });
  assert.deepEqual(rejectNativePermission({options: [{ optionId: 'allow', kind: 'allow_always' }]}), { outcome: 'cancelled' });
});

test('a premature ACP prompt result cannot bypass a pending ask', async () => {
  let asked = 0;
  const options = await plannerOptions({ rules: [{ action: 'Read', target: 'package.json', effect: 'ask' }],
    ask: async () => { asked++; await new Promise(resolve => setTimeout(resolve, 100)); return true; } });
  await assert.rejects(runClaudeCodePlanner({ ...options, env: { ...options.env, FAKE_ACP_PERMISSION_EARLY_COMPLETE: '1' } }),
    error => roleContractFailure(error)?.nonRetryable === true);
  assert.ok(asked <= 1);
});

test('eligible scoped writes ask; role and protected paths cannot be widened by a rule', async () => {
  const requests = [];
  const options = await plannerOptions({ rules: [{ action: 'Write', target: 'specs/**', effect: 'ask' }],
    ask: async request => { requests.push(request); return true; } });
  await runClaudeCodePlanner(options);
  assert.equal(requests.length, 4);
  assert.ok(requests.every(request => request.action === 'Write' && request.target.startsWith('specs/PILOT-11/')));
  assert.equal(new Set(requests.map(request => request.revision)).size, 4);
  const { authorizeMediatedTool } = await import('../dist/tool-permissions.js');
  const { getRoleContract } = await import('../dist/role-contract.js');
  for (const target of ['.env', 'src/other.ts']) {
    await assert.rejects(authorizeMediatedTool({ policy: { rules: [{ action:'Write', target:'**', effect:'ask' }],
      ask: async () => assert.fail('protected/outside-scope writes cannot ask') }, role: getRoleContract('planner'),
      method: 'fs/write_text_file', cwd: options.cwd, sessionId:'session', requestId:1,
      params: { sessionId:'session', path:join(options.cwd,target),content:'irrelevant' }, isActive:()=>true,
      writeInScope: relative => relative === '.env' }), /tool-denied/);
  }
});

test('an aliased workspace permits scoped read and new write but does not widen canonical containment', async () => {
  const { mkdir, symlink } = await import('node:fs/promises');
  const { authorizeMediatedTool } = await import('../dist/tool-permissions.js');
  const { getRoleContract } = await import('../dist/role-contract.js');
  const parent = await mkdtemp(join(tmpdir(), 'erwin-tool-alias-'));
  const real = join(parent, 'real');
  const alias = join(parent, 'alias');
  const external = join(parent, 'external');
  await mkdir(real); await mkdir(external); await symlink(real, alias, 'dir');
  await writeFile(join(real, 'safe.txt'), 'safe');
  await writeFile(join(external, 'secret.txt'), 'outside');
  await symlink(external, join(real, 'linked'), 'dir');
  const requests = [];
  const authorize = (method, target) => authorizeMediatedTool({
    policy: { rules: [{ action:'Read', target:'safe.txt', effect:'ask' }, { action:'Write',target:'new.txt',effect:'ask' }],
      ask: async request => { requests.push(request); return true; } },
    role: getRoleContract('implementer'), method, cwd:alias, sessionId:'session', requestId:1,
    params:{sessionId:'session',path:target,content:'value'}, isActive:()=>true, writeInScope:()=>true,
  });
  await authorize('fs/read_text_file', join(alias,'safe.txt'));
  await authorize('fs/read_text_file', join(real,'safe.txt'));
  await authorize('fs/write_text_file', join(alias,'new.txt'));
  assert.deepEqual(requests.map(r=>r.target), ['safe.txt','safe.txt','new.txt']);
  for (const [method,target] of [['fs/read_text_file',join(alias,'linked','secret.txt')],['fs/write_text_file',join(alias,'linked','new.txt')]]) {
    await assert.rejects(authorize(method,target), /tool-denied/);
  }
});

test('subtree deny and ask match hidden files and hidden directory segments', async () => {
  const { mkdir } = await import('node:fs/promises');
  const { authorizeMediatedTool } = await import('../dist/tool-permissions.js');
  const { getRoleContract } = await import('../dist/role-contract.js');
  const cwd = await mkdtemp(join(tmpdir(), 'erwin-tool-dots-'));
  await mkdir(join(cwd,'private','.hidden'), {recursive:true});
  await writeFile(join(cwd,'private','.secret'),'fixture');
  await writeFile(join(cwd,'private','.hidden','secret.txt'),'fixture');
  let asked = 0;
  for (const target of ['private/.secret','private/.hidden/secret.txt']) {
    for (const effect of ['deny','ask']) {
      await assert.rejects(authorizeMediatedTool({
        policy:{rules:[{action:'Read',target:'private/**',effect}],ask:async()=>{asked++;return false;}},
        role:getRoleContract('planner'),method:'fs/read_text_file',cwd,sessionId:'session',requestId:1,
        params:{sessionId:'session',path:join(cwd,target)},isActive:()=>true,
      }), /tool-denied/);
    }
  }
  assert.equal(asked, 2);
});

test('authorization revoked during an ask cannot be ignored by an adapter returning a valid plan', async () => {
  const { ApplicationFailure } = await import('@temporalio/activity');
  let authorizations = 0;
  const options = await plannerOptions({ rules:[{action:'Read',target:'package.json',effect:'ask'}],ask:async()=>true });
  await assert.rejects(runClaudeCodePlanner({
    ...options, env: {...options.env, FAKE_ACP_IGNORE_DENIED_READ:'1'},
    authorize: async () => {
      if (++authorizations > 2) throw ApplicationFailure.nonRetryable('Revoked', 'ModelCallNotAuthorized');
    },
  }), error => error.type === 'ModelCallNotAuthorized' && error.nonRetryable === true);
  assert.equal(authorizations, 3);
});
