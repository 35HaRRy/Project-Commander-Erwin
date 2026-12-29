import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const verificationAdapterDir = mkdtempSync(join(tmpdir(), 'erwin-verify-adapter-'));
writeFileSync(join(verificationAdapterDir, 'claude-agent-acp'), '#!/bin/sh\nexit 0\n');
chmodSync(join(verificationAdapterDir, 'claude-agent-acp'), 0o755);
const verificationAdapterEnv = { PC_ERWIN_ALLOWED_ADAPTER_DIRS: verificationAdapterDir };

const requiredChecks = [
  { name: 'test', kind: 'tests' },
  { name: 'lint', kind: 'lint' },
  { name: 'security', kind: 'security' },
];

function passingChecks(headSha) {
  return requiredChecks.map((check, index) => ({
    name: check.name,
    headSha,
    status: 'completed',
    conclusion: 'success',
    detail: `${check.name} passed`,
    url: `https://ci.example.test/${headSha}/${check.name}`,
    observedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  }));
}

function failingCheck(headSha, name = 'test', detail = '1 test failed') {
  return {
    name,
    headSha,
    status: 'completed',
    conclusion: 'failure',
    detail,
    url: `https://ci.example.test/${headSha}/${name}`,
    observedAt: new Date(Date.UTC(2026, 0, 1, 0, 5, 0)).toISOString(),
  };
}

function target() {
  return {
    number: 42,
    url: 'https://github.example.test/example/project/pull/42',
    title: 'Implement the pilot change',
    branch: 'pc-erwin/pilot-14/run-1',
  };
}

test('stale CI failures are ignored when the current PR head passes', async () => {
  const { assessCiChecks } = await import('../dist/verification.js');
  const staleFailure = failingCheck('sha-old', 'test', 'old failure must not decide the current PR');
  const assessment = assessCiChecks({
    headSha: 'sha-current',
    requiredChecks,
    observations: [staleFailure, ...passingChecks('sha-current')],
  });

  assert.equal(assessment.status, 'passed');
  assert.equal(assessment.staleIgnored, 1);
  assert.deepEqual(assessment.failures, []);
  assert.equal(assessment.checks.find((check) => check.name === 'test').staleIgnored, 1);
});

test('transient CI failures retry with backoff before using the successful current result', async () => {
  const { collectCiAssessment } = await import('../dist/verification.js');
  const sleeps = [];
  let calls = 0;
  const assessment = await collectCiAssessment({
    provider: {
      async getCurrentHeadSha() { return 'sha-current'; },
      async listChecks(headSha) {
        calls += 1;
        assert.equal(headSha, 'sha-current');
        if (calls === 1) {
          return passingChecks(headSha).map((check) => check.name === 'test'
            ? { ...check, status: 'completed', conclusion: 'timed_out', detail: 'CI runner timed out' }
            : check);
        }
        return passingChecks(headSha);
      },
    },
    requiredChecks,
    maxAttempts: 3,
    sleep: async (ms) => { sleeps.push(ms); },
  });

  assert.equal(assessment.status, 'passed');
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [5_000]);
  assert.deepEqual(assessment.failures, []);
});

test('missing current-head results are not mistaken for stale failures after retries are exhausted', async () => {
  const { collectCiAssessment } = await import('../dist/verification.js');
  const sleeps = [];
  const staleFailure = failingCheck('sha-old', 'test', 'old failure');
  const assessment = await collectCiAssessment({
    provider: {
      async getCurrentHeadSha() { return 'sha-current'; },
      async listChecks() {
        return [staleFailure, ...passingChecks('sha-current').filter((check) => check.name !== 'test')];
      },
    },
    requiredChecks,
    maxAttempts: 2,
    sleep: async (ms) => { sleeps.push(ms); },
  });

  assert.equal(assessment.status, 'failed');
  assert.deepEqual(sleeps, [5_000]);
  assert.equal(assessment.staleIgnored, 1);
  const missing = assessment.failures.find((failure) => failure.name === 'test');
  assert.ok(missing);
  assert.match(missing.detail, /did not report a current result/i);
  assert.doesNotMatch(missing.detail, /old failure must not decide/i);
});

test('a corrected PR re-enters verification at higher effort with an actionable handoff and passes', async () => {
  const { runVerificationLoop } = await import('../dist/verification.js');
  let headSha = 'sha-round-1';
  let firstPoll = true;
  const corrections = [];
  const escalations = [];
  const persisted = [];
  const result = await runVerificationLoop({
    target: target(),
    baseEffort: 'medium',
    requiredChecks,
    provider: {
      async getCurrentHeadSha() { return headSha; },
      async listChecks(current) {
        if (current === 'sha-round-1') {
          if (firstPoll) {
            firstPoll = false;
            return passingChecks(current).map((check) => check.name === 'test'
              ? { ...check, conclusion: 'timed_out', detail: 'runner timeout' }
              : check);
          }
          return passingChecks(current).map((check) => check.name === 'test'
            ? failingCheck(current, 'test', 'feature test failed: expected true, got false')
            : check);
        }
        return [failingCheck('sha-stale', 'security', 'stale security failure'), ...passingChecks(current)];
      },
    },
    corrector: async (request) => {
      corrections.push(request);
      headSha = 'sha-round-2';
      return { status: 'corrected', headSha, summary: 'fixed the failing feature test' };
    },
    supervisor: {
      async surface(escalation) { escalations.push(escalation); },
    },
    persist: async (record) => { persisted.push(structuredClone(record)); },
    sleep: async () => {},
  });

  assert.equal(result.status, 'verified');
  assert.equal(corrections.length, 1);
  assert.equal(corrections[0].round, 1);
  assert.equal(corrections[0].effort, 'high');
  assert.match(corrections[0].handoff, /PR #42/);
  assert.match(corrections[0].handoff, /same branch\/PR/i);
  assert.match(corrections[0].handoff, /feature test failed: expected true, got false/);
  assert.equal(escalations.length, 0);
  assert.equal(result.rounds.length, 2);
  assert.equal(result.rounds[0].assessment.status, 'failed');
  assert.equal(result.rounds[0].correction.status, 'corrected');
  assert.equal(result.rounds[1].assessment.status, 'passed');
  assert.equal(result.rounds[1].assessment.staleIgnored, 1);
  assert.ok(persisted.some((record) => record.status === 'verified'));
});

test('a persistently failing PR reaches Blocked at the three-round limit and surfaces the failure', async () => {
  const { runVerificationLoop } = await import('../dist/verification.js');
  let headSha = 'sha-round-1';
  const corrections = [];
  const escalations = [];
  const result = await runVerificationLoop({
    target: target(),
    baseEffort: 'low',
    requiredChecks,
    provider: {
      async getCurrentHeadSha() { return headSha; },
      async listChecks(current) {
        return passingChecks(current).map((check) => check.name === 'lint'
          ? failingCheck(current, 'lint', `lint still fails on ${current}`)
          : check);
      },
    },
    corrector: async (request) => {
      corrections.push(request);
      headSha = `sha-round-${request.round + 1}`;
      return { status: 'corrected', headSha, summary: 'attempted correction' };
    },
    supervisor: {
      async surface(escalation) { escalations.push(escalation); },
    },
    sleep: async () => {},
  });

  assert.equal(result.status, 'blocked');
  assert.equal(result.rounds.length, 3);
  assert.deepEqual(corrections.map((correction) => [correction.round, correction.effort]), [
    [1, 'medium'],
    [2, 'high'],
  ]);
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0].status, 'blocked');
  assert.equal(escalations[0].round, 3);
  assert.match(escalations[0].handoff, /lint still fails on sha-round-3/);
  assert.match(escalations[0].handoff, /three-round limit/i);
});

test('GitHub verification provider reads the PR head and normalizes check runs and commit statuses', async () => {
  const { githubCiVerificationProvider } = await import('../dist/github-verification.js');
  const requests = [];
  const provider = githubCiVerificationProvider({
    repository: 'example/project',
    baseBranch: 'main',
    token: 'token',
    apiUrl: 'https://github.example.test/api',
  }, {
    perPage: 1,
    fetchFn: async (url) => {
      requests.push(String(url));
      if (String(url).endsWith('/pulls/42')) {
        return Response.json({ head: { sha: 'sha-current' } });
      }
      if (String(url).includes('/check-runs?') && String(url).includes('&page=1')) {
        return Response.json({ check_runs: [{
          name: 'test', head_sha: 'sha-current', status: 'completed', conclusion: 'success',
          html_url: 'https://ci.example.test/test', completed_at: '2026-01-01T00:00:00.000Z',
          app: { id: 7 }, output: { title: 'tests passed', summary: '5 passed' },
        }] });
      }
      if (String(url).includes('/check-runs?')) return Response.json({ check_runs: [] });
      if (String(url).includes('/statuses?') && String(url).includes('&page=1')) {
        return Response.json([{
          context: 'lint', sha: 'sha-current', state: 'failure', description: 'lint failed',
          target_url: 'https://ci.example.test/lint', updated_at: '2026-01-01T00:01:00.000Z',
        }]);
      }
      if (String(url).includes('/statuses?')) return Response.json([]);
      throw new Error(`unexpected URL ${url}`);
    },
  });

  const prTarget = { ...target(), number: 42 };
  assert.equal(await provider.getCurrentHeadSha(prTarget), 'sha-current');
  const checks = await provider.listChecks('sha-current', prTarget);
  assert.equal(checks.length, 2);
  assert.deepEqual(checks.find((check) => check.name === 'test'), {
    name: 'test', appId: 7, headSha: 'sha-current', status: 'completed', conclusion: 'success', state: null,
    detail: 'tests passed — 5 passed', url: 'https://ci.example.test/test', observedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.deepEqual(checks.find((check) => check.name === 'lint'), {
    name: 'lint', headSha: 'sha-current', status: null, conclusion: null, state: 'failure',
    detail: 'lint failed', url: 'https://ci.example.test/lint', observedAt: '2026-01-01T00:01:00.000Z',
  });
  assert.ok(requests.some((url) => url.includes('&page=1')));
  assert.ok(requests.some((url) => url.includes('page=2')));
});

test('GitHub verification provider classifies rate limits and server errors as transient', async () => {
  const { githubCiVerificationProvider, TransientVerificationError } = await import('../dist/github-verification.js');
  for (const status of [429, 503]) {
    const provider = githubCiVerificationProvider({
      repository: 'example/project', baseBranch: 'main', token: 'token', apiUrl: 'https://github.example.test/api',
    }, {
      fetchFn: async () => new Response('try later', { status }),
    });
    await assert.rejects(() => provider.getCurrentHeadSha(target()), (error) => error instanceof TransientVerificationError);
  }
});

test('verification store persists round state and supervisor escalation by Run identity', async () => {
  const { inMemoryVerificationStore } = await import('../dist/verification-store.js');
  const store = inMemoryVerificationStore();
  const run = {
    jiraKey: 'PILOT-14', run: 1, workflowId: 'lead/PILOT-14/1', executionId: crypto.randomUUID(),
  };
  const base = {
    mode: 'simulated',
    status: 'in-progress',
    currentRound: 1,
    baseEffort: 'medium',
    target: target(),
    requiredChecks,
    rounds: [],
    detail: 'verification started',
    supervisorEscalation: null,
  };
  const created = await store.save(run, base);
  assert.equal(created.jiraKey, 'PILOT-14');
  assert.equal(created.mode, 'simulated');
  assert.equal((await store.read(run)).status, 'in-progress');

  const escalation = {
    status: 'blocked', round: 3, target: target(), failures: [], handoff: 'final failure', surfacedAt: new Date().toISOString(),
  };
  await store.save(run, {
    ...base,
    status: 'blocked',
    currentRound: 3,
    detail: 'blocked at the loop limit',
    supervisorEscalation: escalation,
  });
  const stored = await store.read(run);
  assert.equal(stored.status, 'blocked');
  assert.equal(stored.supervisorEscalation.handoff, 'final failure');
  assert.equal(stored.createdAt, created.createdAt);
  assert.equal((await store.read({ jiraKey: 'PILOT-14', run: 2 })), null);
});

test('verification retries resume completed correction rounds and discard incomplete round state', async () => {
  const { runVerificationLoop } = await import('../dist/verification.js');
  const failedAssessment = {
    headSha: 'sha-round-1',
    status: 'failed',
    checks: [],
    failures: [{ name: 'test', kind: 'tests', cause: 'check-failed', detail: 'feature test failed', url: null, staleIgnored: 0 }],
    retryReasons: [],
    staleIgnored: 0,
  };
  const completedRound = {
    round: 1,
    effort: 'high',
    assessment: failedAssessment,
    handoff: 'correct the same branch/PR',
    correction: { status: 'corrected', headSha: 'sha-round-2', summary: 'fixed' },
  };
  const incompleteRound = {
    round: 2,
    effort: 'high',
    assessment: { ...failedAssessment, headSha: 'sha-round-2' },
    handoff: 'interrupted before correction completed',
    correction: null,
  };
  let corrections = 0;
  const result = await runVerificationLoop({
    target: target(),
    baseEffort: 'medium',
    requiredChecks,
    provider: {
      async getCurrentHeadSha() { return 'sha-round-2'; },
      async listChecks(headSha) { return passingChecks(headSha); },
    },
    corrector: async () => {
      corrections += 1;
      return { status: 'not-corrected', headSha: null, summary: 'must not be called' };
    },
    supervisor: { async surface() {} },
    sleep: async () => {},
    resume: {
      status: 'in-progress',
      currentRound: 2,
      target: target(),
      baseEffort: 'medium',
      requiredChecks,
      rounds: [completedRound, incompleteRound],
      detail: 'interrupted',
      supervisorEscalation: null,
    },
  });

  assert.equal(result.status, 'verified');
  assert.equal(corrections, 0);
  assert.equal(result.rounds.length, 2);
  assert.deepEqual(result.rounds[0], completedRound);
  assert.equal(result.rounds[1].round, 2);
  assert.equal(result.rounds[1].assessment.status, 'passed');
});

test('CI polling follows a newer PR head instead of accepting results for the replaced head', async () => {
  const { collectCiAssessment } = await import('../dist/verification.js');
  let currentHead = 'sha-old';
  const listedHeads = [];
  const assessment = await collectCiAssessment({
    provider: {
      async getCurrentHeadSha() { return currentHead; },
      async listChecks(headSha) {
        listedHeads.push(headSha);
        if (headSha === 'sha-old') {
          currentHead = 'sha-new';
          return passingChecks(headSha);
        }
        return passingChecks(headSha);
      },
    },
    requiredChecks,
    maxAttempts: 3,
    sleep: async () => {},
  });

  assert.equal(assessment.status, 'passed');
  assert.equal(assessment.headSha, 'sha-new');
  assert.deepEqual(listedHeads, ['sha-old', 'sha-new']);
});

function verificationRow(overrides = {}) {
  const now = new Date('2026-01-01T00:00:00.000Z');
  return {
    workflow_id: 'lead/PILOT-14/1',
    execution_id: crypto.randomUUID(),
    mode: 'simulated',
    status: 'verified',
    current_round: 2,
    base_effort: 'medium',
    pull_request: target(),
    required_checks: requiredChecks,
    rounds: [],
    detail: 'verified in round 2',
    supervisor_escalation: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function runIdentity() {
  return {
    jiraKey: 'PILOT-14',
    run: 1,
    workflowId: 'lead/PILOT-14/1',
    executionId: crypto.randomUUID(),
  };
}

function implementerPinRow() {
  return {
    role: 'implementer',
    agent: 'claude-code',
    model: 'Sonnet',
    account_alias: 'implementer@example.test',
    model_provider: 'anthropic',
    account_id: crypto.randomUUID(),
    provider: 'claude-code',
    connection_state: 'available',
    validation_status: 'available',
    billing: { choice: 'subscription' },
    connection_config: {},
    capabilities: {
      authentication: { status: 'verified' },
      acp: {
        protocolVersion: 1,
        modelSelection: 'verified',
        availableModels: [{ value: 'Opus', name: 'Opus' }, { value: 'Sonnet', name: 'Sonnet' }],
      },
    },
    validation_sample: { sessionCreated: true, modelSelectionVerified: true },
    decision_key: 'implementer-claude-sonnet',
    tier: 'mid',
    execution: { protocol: 'acp', modelConfigId: 'model' },
  };
}

test('a resumed terminal simulated verification still completes its timeline outcome idempotently', async () => {
  const { createVerificationActivities } = await import('../dist/verification-activities.js');
  const run = runIdentity();
  const row = verificationRow({ workflow_id: run.workflowId, execution_id: run.executionId });
  const queries = [];
  const pool = {
    async query(sql, values = []) {
      queries.push({ sql: String(sql), values });
      if (String(sql).includes('FROM verification_runs')) return { rows: [row], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
  };
  const activities = createVerificationActivities(pool);

  const result = await activities.runSimulatedVerification(run, 5, { scenario: 'corrected' });

  assert.equal(result.status, 'verified');
  const outcomes = queries.filter((query) => query.sql.includes('SELECT jira_key, run, workflow_id') && query.values[4] === 'succeeded');
  assert.equal(outcomes.length, 1);
});

test('a transient native CI error is retried without first writing a terminal timeline failure', async () => {
  const { createVerificationActivities } = await import('../dist/verification-activities.js');
  const { TransientVerificationError } = await import('../dist/verification.js');
  const run = runIdentity();
  const implementationRow = {
    workflow_id: run.workflowId,
    execution_id: run.executionId,
    status: 'succeeded',
    plan_sha256: 'plan-sha',
    base_ref: 'base-sha',
    branch: 'pc-erwin/pilot-14/run-1',
    detail: 'implementation complete',
    checkpoints: {},
    dependency: {},
    model_usage: {},
    pull_request: { number: 42, url: target().url, title: target().title },
    created_at: new Date(),
    updated_at: new Date(),
  };
  const queries = [];
  let verificationStoredRow = null;
  const pool = {
    async query(sql, values = []) {
      const text = String(sql);
      queries.push({ sql: text, values });
      if (text.includes('FROM implementation_runs')) return { rows: [implementationRow], rowCount: 1 };
      if (text.includes('FROM run_agent_assignment_pins')) {
        return { rows: [implementerPinRow()], rowCount: 1 };
      }
      if (text.includes('INSERT INTO verification_runs')) {
        verificationStoredRow = {
          workflow_id: values[2],
          execution_id: values[3],
          mode: values[4],
          status: values[5],
          current_round: values[6],
          base_effort: values[7],
          pull_request: JSON.parse(values[8]),
          required_checks: JSON.parse(values[9]),
          rounds: JSON.parse(values[10]),
          detail: values[11],
          supervisor_escalation: JSON.parse(values[12]),
          created_at: new Date(),
          updated_at: new Date(),
        };
        return { rows: [], rowCount: 1 };
      }
      if (text.includes('FROM verification_runs')) {
        return { rows: verificationStoredRow ? [verificationStoredRow] : [], rowCount: verificationStoredRow ? 1 : 0 };
      }
      return { rows: [], rowCount: 1 };
    },
  };
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.fetch = async () => new Response('try later', { status: 503 });
  globalThis.setTimeout = (callback) => { callback(); return 0; };
  try {
    const activities = createVerificationActivities(pool, {
      command: 'claude-agent-acp',
      env: verificationAdapterEnv,
      repositoryPath: '/repo',
      workspaceRoot: '/workspace',
      github: { repository: 'example/project', baseBranch: 'main', token: 'token', apiUrl: 'https://github.example.test/api' },
    });
    await assert.rejects(
      () => activities.verifyNativeChange(run, 5, undefined, { record: { planSha256: 'plan-sha', plan: { subtasks: [] } } }, 'medium'),
      (error) => error instanceof TransientVerificationError,
    );
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
  }

  const terminalFailures = queries.filter((query) => query.sql.includes('SELECT jira_key, run, workflow_id') && query.values[4] === 'failed');
  assert.equal(terminalFailures.length, 0);
});

test('correction ACP environment overrides Claude Code effort while preserving configured values', async () => {
  const { correctionAcpEnv } = await import('../dist/verification-activities.js');
  assert.deepEqual(correctionAcpEnv({ EXISTING: '1', CLAUDE_CODE_EFFORT_LEVEL: 'low' }, 'high'), {
    EXISTING: '1',
    CLAUDE_CODE_EFFORT_LEVEL: 'high',
  });
});

test('terminal native verification is reused only while the PR head is unchanged', async () => {
  const { createVerificationActivities } = await import('../dist/verification-activities.js');
  const oldHead = '0123456789abcdef0123456789abcdef01234567';
  const newHead = '89abcdef0123456789abcdef0123456789abcdef';
  const run = runIdentity();

  async function exercise(currentHead) {
    const implementationRow = {
      workflow_id: run.workflowId,
      execution_id: run.executionId,
      status: 'succeeded',
      plan_sha256: 'plan-sha',
      base_ref: 'base-sha',
      branch: target().branch,
      detail: 'implementation complete',
      checkpoints: {},
      dependency: {},
      model_usage: {},
      pull_request: { number: 42, url: target().url, title: target().title },
      created_at: new Date(),
      updated_at: new Date(),
    };
    const verificationRow = {
      workflow_id: run.workflowId,
      execution_id: run.executionId,
      mode: 'native',
      status: 'verified',
      current_round: 1,
      base_effort: 'medium',
      pull_request: target(),
      required_checks: requiredChecks,
      rounds: [{ round: 1, effort: 'medium', assessment: { headSha: oldHead, status: 'passed', checks: [], failures: [], retryReasons: [], staleIgnored: 0 } }],
      detail: 'CI passed',
      supervisor_escalation: null,
      created_at: new Date(),
      updated_at: new Date(),
    };
    let verificationStoredRow = verificationRow;
    let saves = 0;
    const pool = {
      async query(sql, values = []) {
        const text = String(sql);
        if (text.includes('FROM implementation_runs')) return { rows: [implementationRow], rowCount: 1 };
        if (text.includes('FROM run_agent_assignment_pins')) return { rows: [implementerPinRow()], rowCount: 1 };
        if (text.includes('INSERT INTO verification_runs')) {
          saves += 1;
          verificationStoredRow = {
            ...verificationStoredRow,
            status: values[5],
            current_round: values[6],
            base_effort: values[7],
            pull_request: JSON.parse(values[8]),
            required_checks: JSON.parse(values[9]),
            rounds: JSON.parse(values[10]),
            detail: values[11],
            supervisor_escalation: JSON.parse(values[12]),
          };
          return { rows: [], rowCount: 1 };
        }
        if (text.includes('FROM verification_runs')) return { rows: [verificationStoredRow], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      },
    };
    const originalFetch = globalThis.fetch;
    const requested = [];
    globalThis.fetch = async (url) => {
      requested.push(String(url));
      if (String(url).includes('/pulls/42')) return Response.json({ head: { sha: currentHead } });
      if (String(url).includes('/check-runs')) {
        return Response.json({
          check_runs: requiredChecks.map((check) => ({
            name: check.name,
            head_sha: currentHead,
            status: 'completed',
            conclusion: 'success',
            output: { title: `${check.name} passed` },
            completed_at: '2026-01-01T00:00:00.000Z',
          })),
        });
      }
      if (String(url).includes('/statuses')) return Response.json([]);
      return new Response('not found', { status: 404 });
    };
    try {
      const activities = createVerificationActivities(pool, {
        command: 'claude-agent-acp',
        env: verificationAdapterEnv,
        repositoryPath: '/repo',
        workspaceRoot: '/workspace',
        github: { repository: 'example/project', baseBranch: 'main', token: 'token', apiUrl: 'https://github.example.test/api' },
      });
      const result = await activities.verifyNativeChange(run, 6, undefined, { record: { planSha256: 'plan-sha', plan: { subtasks: [] } } }, 'medium');
      return { result, saves, requested, stored: verificationStoredRow };
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  const unchanged = await exercise(oldHead);
  assert.equal(unchanged.result.status, 'verified');
  assert.equal(unchanged.result.rounds[0].assessment.headSha, oldHead);
  assert.equal(unchanged.saves, 0);
  assert.equal(unchanged.requested.filter((url) => url.includes('/pulls/42')).length, 1);

  const changed = await exercise(newHead);
  assert.equal(changed.result.status, 'verified');
  assert.equal(changed.result.rounds.length, 2);
  assert.equal(changed.result.rounds[0].assessment.headSha, oldHead);
  assert.equal(changed.result.rounds.at(-1).assessment.headSha, newHead);
  assert.equal(changed.saves > 0, true);
  assert.equal(changed.stored.rounds.at(-1).assessment.headSha, newHead);
});


test('an in-progress native verification retry preserves completed correction rounds after its head advances', async () => {
  const { createVerificationActivities } = await import('../dist/verification-activities.js');
  const firstHead = '0123456789abcdef0123456789abcdef01234567';
  const interruptedHead = '1111111111111111111111111111111111111111';
  const correctedHead = '89abcdef0123456789abcdef0123456789abcdef';
  const run = runIdentity();
  const implementationRow = {
    workflow_id: run.workflowId,
    execution_id: run.executionId,
    status: 'succeeded',
    plan_sha256: 'plan-sha',
    base_ref: 'base-sha',
    branch: target().branch,
    detail: 'implementation complete',
    checkpoints: {},
    dependency: {},
    model_usage: {},
    pull_request: { number: 42, url: target().url, title: target().title },
    created_at: new Date(),
    updated_at: new Date(),
  };
  const completedRound = {
    round: 1,
    effort: 'high',
    assessment: { headSha: firstHead, status: 'failed', checks: [], failures: [], retryReasons: [], staleIgnored: 0 },
    handoff: 'correct',
    correction: { status: 'corrected', headSha: interruptedHead, summary: 'fixed round one' },
  };
  const incompleteRound = {
    round: 2,
    effort: 'high',
    assessment: { headSha: interruptedHead, status: 'failed', checks: [], failures: [], retryReasons: [], staleIgnored: 0 },
    handoff: 'interrupted',
    correction: null,
  };
  let verificationStoredRow = {
    workflow_id: run.workflowId,
    execution_id: run.executionId,
    mode: 'native',
    status: 'in-progress',
    current_round: 2,
    base_effort: 'medium',
    pull_request: target(),
    required_checks: requiredChecks,
    rounds: [completedRound, incompleteRound],
    detail: 'interrupted during correction',
    supervisor_escalation: null,
    created_at: new Date(),
    updated_at: new Date(),
  };
  const pool = {
    async query(sql, values = []) {
      const text = String(sql);
      if (text.includes('FROM implementation_runs')) return { rows: [implementationRow], rowCount: 1 };
      if (text.includes('FROM run_agent_assignment_pins')) return { rows: [implementerPinRow()], rowCount: 1 };
      if (text.includes('INSERT INTO verification_runs')) {
        verificationStoredRow = {
          ...verificationStoredRow,
          status: values[5],
          current_round: values[6],
          rounds: JSON.parse(values[10]),
          detail: values[11],
        };
        return { rows: [], rowCount: 1 };
      }
      if (text.includes('FROM verification_runs')) return { rows: [verificationStoredRow], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/pulls/42')) return Response.json({ head: { sha: correctedHead } });
    if (String(url).includes('/check-runs')) {
      return Response.json({
        check_runs: requiredChecks.map((check) => ({
          name: check.name,
          head_sha: correctedHead,
          status: 'completed',
          conclusion: 'success',
          output: { title: `${check.name} passed` },
          completed_at: '2026-01-01T00:00:00.000Z',
        })),
      });
    }
    if (String(url).includes('/statuses')) return Response.json([]);
    return new Response('not found', { status: 404 });
  };
  try {
    const activities = createVerificationActivities(pool, {
      command: 'claude-agent-acp',
      env: verificationAdapterEnv,
      repositoryPath: '/repo',
      workspaceRoot: '/workspace',
      github: { repository: 'example/project', baseBranch: 'main', token: 'token', apiUrl: 'https://github.example.test/api' },
    });
    const result = await activities.verifyNativeChange(run, 6, undefined, { record: { planSha256: 'plan-sha', plan: { subtasks: [] } } }, 'medium');
    assert.equal(result.status, 'verified');
    assert.equal(result.rounds.length, 2);
    assert.deepEqual(result.rounds[0], completedRound);
    assert.equal(result.rounds[1].assessment.headSha, correctedHead);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('preserved verification rounds survive a later activity retry', async () => {
  const { runVerificationLoop } = await import('../dist/verification.js');
  const oldRound = {
    round: 1,
    effort: 'medium',
    assessment: { headSha: 'sha-old', status: 'passed', checks: [], failures: [], retryReasons: [], staleIgnored: 0 },
    handoff: null,
    correction: null,
  };
  const input = (resume = null) => ({
    target: target(),
    baseEffort: 'medium',
    requiredChecks,
    provider: {
      async getCurrentHeadSha() { return 'sha-current'; },
      async listChecks() { return passingChecks('sha-current'); },
    },
    corrector: async () => ({ status: 'not-corrected', headSha: null, summary: 'not needed' }),
    supervisor: { async surface() {} },
    maxCiAttempts: 1,
    preservedRounds: resume ? [] : [oldRound],
    resume,
  });
  const first = await runVerificationLoop(input());
  assert.equal(first.rounds[0].superseded, true);
  const retried = await runVerificationLoop(input({ ...first, status: 'in-progress' }));
  assert.equal(retried.rounds.length >= 2, true);
  assert.equal(retried.rounds[0].assessment.headSha, 'sha-old');
  assert.equal(retried.rounds[0].superseded, true);
});
