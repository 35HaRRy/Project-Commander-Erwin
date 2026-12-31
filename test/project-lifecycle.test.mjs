import assert from 'node:assert/strict';
import { test } from 'node:test';

const baseSettings = {
  repository: 'example/second',
  jira: { baseUrl: 'https://second.atlassian.net', projectKey: 'SECOND' },
  confidential: true,
  permittedProviders: ['anthropic'],
  budget: { monthlyUsd: 100, perTaskUsd: 10 },
  deploy: { enabled: false, target: null },
  standardsOverrides: { additionalSpecificationSections: ['Rollback'] },
  operations: {
    workspaceRoot: '/var/lib/erwin/workspaces/second',
    credentialNamespace: 'project-second',
  },
};

const otherSettings = {
  ...baseSettings,
  repository: 'example/other',
  jira: { baseUrl: 'https://other.atlassian.net', projectKey: 'OTHER' },
  operations: {
    workspaceRoot: '/var/lib/erwin/workspaces/other',
    credentialNamespace: 'project-other',
  },
};

async function lifecycle() {
  return import('../dist/project-lifecycle.js');
}

function recordFor(settings, overrides = {}) {
  return {
    projectKey: settings.jira.projectKey,
    repository: settings.repository,
    status: 'scaffolding',
    intakeEnabled: false,
    settings,
    workspaceRoot: settings.operations.workspaceRoot,
    credentialNamespace: settings.operations.credentialNamespace,
    onboardingPr: null,
    readiness: null,
    offboarding: null,
    ...overrides,
  };
}

function memoryStore(initial = []) {
  const records = new Map(initial.map((record) => [record.projectKey, structuredClone(record)]));
  const calls = { beginOnboarding: 0, beginOffboarding: 0, completeOffboarding: 0 };
  const store = {
    async beginOnboarding(project) {
      calls.beginOnboarding++;
      const key = project.jira.projectKey;
      const existing = records.get(key);
      if (existing) {
        if (['offboarding', 'retired'].includes(existing.status)) {
          const error = new Error('project is retiring');
          error.code = 'ProjectLifecycleConflict';
          throw error;
        }
        existing.settings = structuredClone(project);
        existing.repository = project.repository;
        existing.workspaceRoot = project.operations.workspaceRoot;
        existing.credentialNamespace = project.operations.credentialNamespace;
        existing.status = 'scaffolding';
        existing.intakeEnabled = false;
        return { record: structuredClone(existing), created: false };
      }
      const record = recordFor(structuredClone(project));
      records.set(key, record);
      return { record: structuredClone(record), created: true };
    },
    async completeOnboarding(projectKey, update) {
      const existing = records.get(projectKey);
      assert.ok(existing, `missing project ${projectKey}`);
      Object.assign(existing, structuredClone(update));
      return structuredClone(existing);
    },
    async beginOffboarding(projectKey, actor, mode) {
      calls.beginOffboarding++;
      const existing = records.get(projectKey);
      assert.ok(existing, `missing project ${projectKey}`);
      if (existing.status === 'retired') return { record: structuredClone(existing), started: false };
      if (existing.status !== 'offboarding') {
        existing.status = 'offboarding';
        existing.intakeEnabled = false;
        existing.offboarding = {
          actor, mode, requestedAt: '2026-12-15T00:00:00.000Z', cancellationRequests: [], activeRuns: [],
        };
      }
      return { record: structuredClone(existing), started: calls.beginOffboarding === 1 };
    },
    async recordOffboarding(projectKey, update) {
      const existing = records.get(projectKey);
      existing.offboarding = { ...existing.offboarding, ...structuredClone(update) };
      return structuredClone(existing);
    },
    async completeOffboarding(projectKey, update) {
      calls.completeOffboarding++;
      const existing = records.get(projectKey);
      existing.status = 'retired';
      existing.intakeEnabled = false;
      existing.offboarding = { ...existing.offboarding, ...structuredClone(update) };
      return structuredClone(existing);
    },
  };
  return { store, records, calls };
}

function scaffoldClient({ baseFiles = {}, branchFiles = {}, pullRequest = null } = {}) {
  const baseBranch = 'pc-erwin/onboard/second';
  const state = {
    baseFiles: { ...baseFiles },
    branchFiles: { ...branchFiles },
    pullRequest,
    pullRequests: {},
    nextPrNumber: 17,
    createBranchCalls: 0,
    upsertCalls: [],
    createPrCalls: 0,
  };
  if (pullRequest) state.pullRequests[baseBranch] = pullRequest;
  const client = {
    async defaultBranch() {
      return { name: 'main', sha: 'a'.repeat(40) };
    },
    async getFile(path, ref) {
      return (ref === 'main' ? state.baseFiles : state.branchFiles)[path] ?? null;
    },
    async createBranch() {
      state.createBranchCalls++;
      return 'created';
    },
    async upsertFile(path, content) {
      state.upsertCalls.push(path);
      state.branchFiles[path] = content;
      return 'created';
    },
    async findPullRequest(branch) {
      return state.pullRequests[branch] ?? null;
    },
    async createPullRequest({ branch, title }) {
      state.createPrCalls++;
      const number = state.nextPrNumber++;
      const created = {
        number, url: `https://github.example/pr/${number}`, state: 'open', merged: false, branch, title,
      };
      state.pullRequests[branch] = created;
      state.pullRequest ??= created;
      return created;
    },
  };
  return { client, state };
}

function readyResult(canAcceptWork = true) {
  return {
    checkedAt: '2026-12-15T00:00:00.000Z', canAcceptWork, branch: 'main', commit: 'a'.repeat(40),
    requiredChecks: [{ context: 'test', appId: 1 }], mergeQueue: { eligibility: 'ineligible', path: 'serialized' }, issues: [],
  };
}

test('validates settings and rejects overlapping project isolation boundaries', async () => {
  const { parseProjectLifecycleSettings, assertProjectIsolation } = await lifecycle();
  const parsed = parseProjectLifecycleSettings(baseSettings);
  assert.equal(parsed.jira.projectKey, 'SECOND');
  assert.equal(parsed.operations.workspaceRoot, '/var/lib/erwin/workspaces/second');
  assert.throws(() => parseProjectLifecycleSettings({
    ...baseSettings,
    operations: { workspaceRoot: 'relative/path', credentialNamespace: 'project-second' },
  }), /workspaceRoot/);
  assert.throws(() => parseProjectLifecycleSettings({
    ...baseSettings,
    operations: { workspaceRoot: '/var/lib/erwin/workspaces/../second', credentialNamespace: 'project-second' },
  }), /workspaceRoot/);
  assert.equal(parseProjectLifecycleSettings({
    ...baseSettings,
    operations: { workspaceRoot: '/var/lib/erwin/workspaces/second/', credentialNamespace: 'project-second' },
  }).operations.workspaceRoot, '/var/lib/erwin/workspaces/second');
  assert.throws(() => parseProjectLifecycleSettings({
    ...baseSettings,
    operations: { workspaceRoot: '/var/lib/erwin/workspaces/second', credentialNamespace: 'shared namespace' },
  }), /credentialNamespace/);
  assert.throws(() => parseProjectLifecycleSettings({
    ...baseSettings,
    budget: { monthlyUsd: '100', perTaskUsd: 10 },
  }), /budget/);

  assert.doesNotThrow(() => assertProjectIsolation([recordFor(parseProjectLifecycleSettings(otherSettings))], parsed));
  let conflict;
  try {
    assertProjectIsolation([
      recordFor(parseProjectLifecycleSettings(otherSettings), {
        workspaceRoot: parsed.operations.workspaceRoot,
        credentialNamespace: parsed.operations.credentialNamespace,
      }),
    ], parsed);
  } catch (error) {
    conflict = error;
  }
  assert.equal(conflict?.code, 'ProjectIsolationConflict');
  assert.deepEqual(conflict.conflictingFields.sort(), ['credentialNamespace', 'workspaceRoot']);
  conflict = undefined;
  try {
    assertProjectIsolation([
      recordFor(parseProjectLifecycleSettings(otherSettings), { workspaceRoot: '/var/lib/erwin/workspaces' }),
    ], parsed);
  } catch (error) {
    conflict = error;
  }
  assert.equal(conflict?.code, 'ProjectIsolationConflict');
  assert.deepEqual(conflict.conflictingFields, ['workspaceRoot']);
});

test('scaffolding contains standards agent instructions memory and specifications without secrets', async () => {
  const { parseProjectLifecycleSettings, requiredScaffoldFiles } = await lifecycle();
  const files = requiredScaffoldFiles(parseProjectLifecycleSettings(baseSettings));
  for (const path of [
    'AGENTS.md', 'CLAUDE.md', 'docs/standards/workflow.md', 'docs/standards/coding.md',
    'docs/standards/security.md', 'docs/standards/REVIEW.md', 'docs/standards/APPROVAL_POLICY.md', 'memory/README.md', 'specs/README.md',
  ]) {
    assert.ok(files[path], `missing ${path}`);
  }
  assert.match(files['AGENTS.md'], /SECOND/);
  assert.match(files['memory/README.md'], /project memory/i);
  assert.match(files['specs/README.md'], /specification/i);
  assert.doesNotMatch(JSON.stringify(files), /credentialNamespace|project-second|token|secret/i);
});

test('onboarding creates one scaffolding PR for missing files and waits with intake disabled', async () => {
  const { onboardProject, parseProjectLifecycleSettings } = await lifecycle();
  const { store, records } = memoryStore();
  const { client, state } = scaffoldClient({
    baseFiles: { 'docs/standards/security.md': '# Project security override\n' },
  });
  const result = await onboardProject(parseProjectLifecycleSettings(baseSettings), {
    store,
    scaffold: client,
    inspect: async () => readyResult(true),
  });
  assert.equal(result.status, 'scaffolding');
  assert.equal(result.intakeEnabled, false);
  assert.equal(state.createPrCalls, 1);
  assert.equal(state.pullRequest.state, 'open');
  assert.ok(!state.upsertCalls.includes('docs/standards/security.md'));
  assert.ok(state.upsertCalls.includes('AGENTS.md'));
  assert.ok(state.upsertCalls.includes('memory/README.md'));
  assert.equal(records.get('SECOND').status, 'scaffolding');
  assert.equal(records.get('SECOND').intakeEnabled, false);
});

test('repeated onboarding reuses the scaffolding PR and enables intake only after merge and readiness', async () => {
  const { onboardProject, parseProjectLifecycleSettings } = await lifecycle();
  const { store, records } = memoryStore();
  const { client, state } = scaffoldClient();
  const project = parseProjectLifecycleSettings(baseSettings);
  let intakeDuringInspect;
  const deps = {
    store,
    scaffold: client,
    inspect: async () => {
      intakeDuringInspect = records.get('SECOND')?.intakeEnabled;
      return readyResult(true);
    },
  };
  const first = await onboardProject(project, deps);
  assert.equal(first.status, 'scaffolding');
  assert.equal(state.createPrCalls, 1);

  const repeatOpen = await onboardProject(project, deps);
  assert.equal(repeatOpen.status, 'scaffolding');
  assert.equal(state.createPrCalls, 1);
  assert.equal(state.upsertCalls.length, Object.keys(state.branchFiles).length);

  state.baseFiles = { ...state.branchFiles,
    'docs/standards/REVIEW.md': '# Existing Project review criteria',
    'docs/standards/APPROVAL_POLICY.md': '# Existing Project approval criteria',
  };
  Object.assign(state.pullRequest, { state: 'closed', merged: true });
  const ready = await onboardProject(project, deps);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.intakeEnabled, true);
  assert.equal(ready.onboardingPr?.number, 17);
  assert.equal(state.createPrCalls, 1);
  assert.equal(records.get('SECOND').status, 'ready');
  assert.equal(records.get('SECOND').intakeEnabled, true);

  const priorWrites = [...state.upsertCalls];
  const priorFiles = { ...state.baseFiles };
  const reverify = await onboardProject(project, deps);
  assert.deepEqual(state.upsertCalls, priorWrites);
  assert.deepEqual(state.baseFiles, priorFiles);
  assert.equal(intakeDuringInspect, false);
  assert.equal(reverify.status, 'ready');
});

test('onboarding never enables intake when CI or protection readiness fails', async () => {
  const { onboardProject, parseProjectLifecycleSettings } = await lifecycle();
  const { store, records } = memoryStore();
  const { client, state } = scaffoldClient({
    baseFiles: Object.fromEntries([
      'AGENTS.md', 'CLAUDE.md', 'docs/standards/workflow.md', 'docs/standards/coding.md',
      'docs/standards/security.md', 'docs/standards/REVIEW.md', 'docs/standards/APPROVAL_POLICY.md', 'memory/README.md', 'specs/README.md',
    ].map((path) => [path, '# existing\n'])),
  });
  const result = await onboardProject(parseProjectLifecycleSettings(baseSettings), {
    store,
    scaffold: client,
    inspect: async () => ({ ...readyResult(false), issues: [{ code: 'required-checks-missing', category: 'configuration', detail: 'missing' }] }),
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.intakeEnabled, false);
  assert.equal(state.createPrCalls, 0);
  assert.equal(records.get('SECOND').intakeEnabled, false);
});

test('drain offboarding stops intake immediately preserves active work and revokes access only after drain', async () => {
  const { offboardProject, parseProjectLifecycleSettings } = await lifecycle();
  const project = parseProjectLifecycleSettings(baseSettings);
  const { store, records, calls } = memoryStore([
    recordFor(project, { status: 'ready', intakeEnabled: true }),
  ]);
  const active = [
    { jiraKey: 'SECOND-1', run: 1, workflowId: 'lead/SECOND-1/1' },
    { jiraKey: 'SECOND-2', run: 3, workflowId: 'lead/SECOND-2/3' },
  ];
  let activeRuns = [...active];
  const cancelled = [];
  const revoked = [];
  const deps = {
    store,
    activeRuns: async () => activeRuns,
    cancelRun: async (run) => { cancelled.push(run); },
    revokeAccess: async () => { revoked.push(project.operations.credentialNamespace); },
  };
  const first = await offboardProject('SECOND', 'drain', 'owner@example.com', deps);
  assert.equal(first.status, 'offboarding');
  assert.equal(first.intakeEnabled, false);
  assert.equal(records.get('SECOND').intakeEnabled, false);
  assert.deepEqual(cancelled, []);
  assert.deepEqual(revoked, []);

  const repeat = await offboardProject('SECOND', 'drain', 'owner@example.com', deps);
  assert.equal(repeat.status, 'offboarding');
  assert.equal(calls.beginOffboarding, 2);
  assert.deepEqual(cancelled, []);
  activeRuns = [];
  const retired = await offboardProject('SECOND', 'drain', 'owner@example.com', deps);
  assert.equal(retired.status, 'retired');
  assert.deepEqual(revoked, ['project-second']);
  const repeatedRetired = await offboardProject('SECOND', 'drain', 'owner@example.com', deps);
  assert.equal(repeatedRetired.status, 'retired');
  assert.equal(calls.completeOffboarding, 1);
  assert.deepEqual(revoked, ['project-second']);
});

test('cancel offboarding requests each active Run once before access revocation', async () => {
  const { offboardProject, parseProjectLifecycleSettings } = await lifecycle();
  const project = parseProjectLifecycleSettings(baseSettings);
  const { store } = memoryStore([
    recordFor(project, { status: 'ready', intakeEnabled: true }),
  ]);
  let activeRuns = [
    { jiraKey: 'SECOND-1', run: 1, workflowId: 'lead/SECOND-1/1' },
    { jiraKey: 'SECOND-2', run: 2, workflowId: 'lead/SECOND-2/2' },
  ];
  const cancelled = [];
  const revoked = [];
  const deps = {
    store,
    activeRuns: async () => activeRuns,
    cancelRun: async (run) => { cancelled.push(run.workflowId); },
    revokeAccess: async () => { revoked.push(true); },
  };
  const first = await offboardProject('SECOND', 'cancel', 'owner@example.com', deps);
  assert.equal(first.status, 'offboarding');
  assert.deepEqual(cancelled.sort(), ['lead/SECOND-1/1', 'lead/SECOND-2/2']);
  assert.deepEqual(revoked, []);

  const repeatSameActive = await offboardProject('SECOND', 'cancel', 'owner@example.com', deps);
  assert.equal(repeatSameActive.status, 'offboarding');
  assert.deepEqual(cancelled.length, 2);

  activeRuns = [];
  const retired = await offboardProject('SECOND', 'cancel', 'owner@example.com', deps);
  assert.equal(retired.status, 'retired');
  assert.equal(revoked.length, 1);
  assert.deepEqual(cancelled.length, 2);
});

test('project admission reader selects the matching ready project and falls back to the legacy pilot', async () => {
  const { createProjectAdmissionReader } = await import('../dist/project-intake.js');
  const queries = [];
  const pool = {
    async query(sql, values) {
      queries.push(values);
      if (values[0] === 'SECOND') {
        return { rows: [{
          settings: { jira: { baseUrl: 'https://second.atlassian.net', projectKey: 'SECOND' } },
          lifecycle_status: 'ready', intake_enabled: true,
          readiness: { canAcceptWork: true, jiraCloudId: '12345678-1234-1234-1234-123456789abc' },
        }] };
      }
      return { rows: [] };
    },
  };
  const legacy = { version: 1, readiness: { canAcceptWork: true }, project: { jira: { baseUrl: 'https://pilot.atlassian.net', projectKey: 'PILOT' } } };
  const read = createProjectAdmissionReader(pool, async () => legacy);
  const second = await read({ jiraKey: 'SECOND-9' });
  assert.equal(second.project.jira.projectKey, 'SECOND');
  assert.equal(second.readiness.canAcceptWork, true);
  assert.equal(second.project.jira.cloudId, '12345678-1234-1234-1234-123456789abc');
  const legacyResult = await read({ jiraKey: 'PILOT-1' });
  assert.equal(legacyResult, legacy);
  assert.deepEqual(queries, [['SECOND'], ['PILOT']]);
});

test('project admission reader does not admit offboarding or intake-disabled projects', async () => {
  const { createProjectAdmissionReader } = await import('../dist/project-intake.js');
  const pool = {
    async query() {
      return { rows: [] };
    },
  };
  const read = createProjectAdmissionReader(pool, async () => null);
  assert.equal(await read({ jiraKey: 'SECOND-9' }), null);
});

test('GitHub scaffolding client uses repository-scoped idempotent API operations without logging credentials', async () => {
  const { createGitHubScaffoldingClient } = await import('../dist/github-scaffolding.js');
  const requests = [];
  const files = new Map();
  const pulls = [];
  const send = async (url, options = {}) => {
    let path = url.pathname + url.search;
    assert.equal(options.headers?.Authorization, 'Bearer fixture-token');
    requests.push({ path, method: options.method ?? 'GET', body: options.body ? JSON.parse(options.body) : undefined });
    assert.equal(path.startsWith('/api/v3/'), true);
    path = path.slice('/api/v3'.length);
    if (path === '/repos/example/second') {
      return Response.json({ default_branch: 'main' });
    }
    if (path === '/repos/example/second/branches/main') {
      return Response.json({ commit: { sha: 'a'.repeat(40) } });
    }
    if (path.startsWith('/repos/example/second/contents/') && options.method === 'PUT') {
      const contentPath = path.slice('/repos/example/second/contents/'.length).split('?')[0];
      const body = JSON.parse(options.body);
      files.set(decodeURIComponent(contentPath) + '@' + body.branch, Buffer.from(body.content, 'base64').toString());
      return Response.json({ content: { sha: 'new-file-sha' } }, { status: 201 });
    }
    if (path.startsWith('/repos/example/second/contents/')) {
      const [contentPath, query] = path.slice('/repos/example/second/contents/'.length).split('?');
      const key = decodeURIComponent(contentPath) + '@' + new URLSearchParams(query).get('ref');
      const content = files.get(key);
      if (!content) return new Response(null, { status: 404 });
      return Response.json({ content: Buffer.from(content).toString('base64'), sha: 'file-sha' });
    }
    if (path === '/repos/example/second/git/refs' && options.method === 'POST') {
      return Response.json({ ref: options.body ? JSON.parse(options.body).ref : undefined }, { status: 201 });
    }
    if (path.startsWith('/repos/example/second/pulls') && options.method === 'GET') {
      return Response.json(pulls);
    }
    if (path === '/repos/example/second/pulls' && options.method === 'POST') {
      pulls.push({ number: 21, html_url: 'https://github.example/pr/21', state: 'open' });
      return Response.json(pulls[0], { status: 201 });
    }
    throw new Error(`unexpected ${options.method ?? 'GET'} ${path}`);
  };
  assert.throws(() => createGitHubScaffoldingClient({
    repository: 'example/second', token: 'fixture-token', apiUrl: 'http://github.enterprise.test/api/v3/', fetchImpl: send,
  }), /HTTPS/);
  const client = createGitHubScaffoldingClient({
    repository: 'example/second', token: 'fixture-token', apiUrl: 'https://github.enterprise.test/api/v3/', fetchImpl: send,
  });
  assert.deepEqual(await client.defaultBranch(), { name: 'main', sha: 'a'.repeat(40) });
  assert.equal(await client.getFile('docs/standards/workflow.md', 'main'), null);
  assert.equal(await client.createBranch('pc-erwin/onboard/second', 'a'.repeat(40)), 'created');
  await client.createPullRequest({ branch: 'pc-erwin/onboard/second', base: 'main', title: 'Onboard', body: 'Body' });
  assert.equal(JSON.stringify(requests).includes('fixture-token'), false);
});

test('onboarding keeps the reviewable PR in the lifecycle record after its files reach the default branch', async () => {
  const { onboardProject, parseProjectLifecycleSettings } = await lifecycle();
  const { store } = memoryStore();
  const { client, state } = scaffoldClient();
  const project = parseProjectLifecycleSettings(baseSettings);
  const deps = { store, scaffold: client, inspect: async () => readyResult(true) };
  await onboardProject(project, deps);
  state.baseFiles = { ...state.branchFiles };
  Object.assign(state.pullRequest, { state: 'closed', merged: true });
  const ready = await onboardProject(project, deps);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.scaffoldState, 'already-present');
  assert.equal(ready.onboardingPr?.number, 17);
});

test('offboarding keeps the originally recorded mode instead of changing it on repeat', async () => {
  const { offboardProject, parseProjectLifecycleSettings } = await lifecycle();
  const project = parseProjectLifecycleSettings(baseSettings);
  const { store } = memoryStore([
    recordFor(project, { status: 'ready', intakeEnabled: true }),
  ]);
  const activeRuns = [{ jiraKey: 'SECOND-1', run: 1, workflowId: 'lead/SECOND-1/1' }];
  const deps = {
    store,
    activeRuns: async () => activeRuns,
    cancelRun: async () => undefined,
    revokeAccess: async () => undefined,
  };
  await offboardProject('SECOND', 'drain', 'owner@example.com', deps);
  await assert.rejects(
    () => offboardProject('SECOND', 'cancel', 'owner@example.com', deps),
    /mode/i,
  );
});


test('a retired managed project does not fall back to the legacy pilot', async () => {
  const { createProjectAdmissionReader } = await import('../dist/project-intake.js');
  const legacy = { version: 1, readiness: { canAcceptWork: true }, project: { jira: { baseUrl: 'https://pilot.atlassian.net', projectKey: 'SECOND' } } };
  const pool = {
    async query() {
      return { rows: [{
        settings: { jira: { baseUrl: 'https://second.atlassian.net', projectKey: 'SECOND' } },
        lifecycle_status: 'retired', intake_enabled: false,
        readiness: { canAcceptWork: true },
      }] };
    },
  };
  const read = createProjectAdmissionReader(pool, async () => legacy);
  assert.equal(await read({ jiraKey: 'SECOND-9' }), null);
});

test('an old merged scaffold PR does not complete onboarding while required files are missing', async () => {
  const { onboardProject, parseProjectLifecycleSettings } = await lifecycle();
  const { store, records } = memoryStore();
  const { client, state } = scaffoldClient();
  const project = parseProjectLifecycleSettings(baseSettings);
  const deps = { store, scaffold: client, inspect: async () => readyResult(true) };
  await onboardProject(project, deps);
  Object.assign(state.pullRequest, { state: 'closed', merged: true });
  const repeat = await onboardProject(project, deps);
  assert.equal(state.createPrCalls, 2);
  assert.equal(state.pullRequests['pc-erwin/onboard/second'].merged, true);
  assert.equal(state.pullRequests['pc-erwin/onboard/second-r17'].state, 'open');
  assert.equal(repeat.status, 'scaffolding');
  assert.equal(repeat.intakeEnabled, false);
  assert.equal(records.get('SECOND').intakeEnabled, false);
});

test('readiness inspection uses the configured GitHub Enterprise API root', async () => {
  const { inspectPilot } = await import('../dist/pilot-readiness.js');
  const originalFetch = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    requested.push(parsed.origin + parsed.pathname);
    if (parsed.origin === 'https://second.atlassian.net') {
      if (parsed.pathname === '/rest/api/3/myself') return Response.json({ accountId: 'fixture' });
      if (parsed.pathname === '/rest/api/3/project/SECOND') return Response.json({ key: 'SECOND' });
      if (parsed.pathname === '/rest/api/3/project/SECOND/statuses') {
        return Response.json([{ name: 'Task', statuses: ['Ready', 'In Progress', 'Awaiting Human', 'Blocked', 'Failed', 'Done', 'Cancelled'].map((name) => ({ name })) }]);
      }
      if (parsed.pathname === '/rest/api/3/search/jql') return Response.json({ issues: [] });
    }
    assert.equal(parsed.origin, 'https://ghe.example.test');
    if (parsed.pathname === '/api/graphql') {
      return Response.json({ data: { repository: { mergeQueue: { id: 'queue' } } } });
    }
    assert.ok(parsed.pathname.startsWith('/api/v3/'));
    const path = parsed.pathname.slice('/api/v3'.length);
    const repo = '/repos/example/second';
    if (path === repo) {
      return Response.json({
        default_branch: 'main', visibility: 'public', owner: { type: 'Organization', login: 'example' }, permissions: { push: true },
      });
    }
    if (path === repo + '/branches/main') return Response.json({ protected: true, commit: { sha: 'a'.repeat(40) } });
    if (path === repo + '/rules/branches/main') return Response.json([]);
    if (path === repo + '/branches/main/protection/required_status_checks') {
      return Response.json({ strict: true, checks: [{ context: 'test', app_id: 1 }] });
    }
    if (path === repo + '/commits/' + 'a'.repeat(40) + '/check-runs') {
      return Response.json({ check_runs: [{ name: 'test', app: { id: 1 }, status: 'completed', conclusion: 'success' }] });
    }
    if (path === repo + '/commits/' + 'a'.repeat(40) + '/statuses') return Response.json([]);
    throw new Error(`unexpected ${path}`);
  };
  try {
    const readiness = await inspectPilot(baseSettings, {
      GH_TOKEN: 'fixture-github', JIRA_EMAIL: 'owner@example.test', JIRA_API_TOKEN: 'fixture-jira',
      GITHUB_API_URL: 'https://ghe.example.test/api/v3/',
    });
    assert.equal(readiness.canAcceptWork, true);
    assert.ok(requested.some((path) => path.startsWith('https://ghe.example.test/api/v3/repos/example/second')));
    assert.ok(!requested.some((path) => path.startsWith('https://api.github.com')));
    assert.ok(requested.includes('https://ghe.example.test/api/graphql'));
    assert.ok(!requested.includes('https://ghe.example.test/api/v3/graphql'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('project admission falls back to the legacy pilot while the lifecycle table is not yet deployed', async () => {
  const { createProjectAdmissionReader } = await import('../dist/project-intake.js');
  const legacy = { version: 1, readiness: { canAcceptWork: true }, project: { jira: { baseUrl: 'https://pilot.atlassian.net', projectKey: 'PILOT' } } };
  const pool = {
    async query() {
      const error = new Error('relation does not exist');
      error.code = '42P01';
      throw error;
    },
  };
  const read = createProjectAdmissionReader(pool, async () => legacy);
  assert.equal(await read({ jiraKey: 'PILOT-1' }), legacy);
});

test('project admission keeps legacy pilot validation semantics outside lifecycle records', async () => {
  const { createProjectAdmissionReader } = await import('../dist/project-intake.js');
  const legacy = { version: 1, readiness: { canAcceptWork: false }, project: { jira: { baseUrl: 'https://pilot.atlassian.net', projectKey: 'PILOT' } } };
  const pool = { async query() { return { rows: [] }; } };
  const read = createProjectAdmissionReader(pool, async () => legacy);
  assert.equal(await read({ jiraKey: 'PILOT-1' }), legacy);
});

test('an invalid lifecycle record does not fall back to the legacy pilot', async () => {
  const { createProjectAdmissionReader, createProjectRoutingReader } = await import('../dist/project-intake.js');
  const legacy = { version: 1, readiness: { canAcceptWork: true }, project: { jira: { baseUrl: 'https://pilot.atlassian.net', projectKey: 'SECOND' } } };
  const pool = {
    async query() {
      return { rows: [{
        settings: { jira: { baseUrl: 'https://second.atlassian.net', projectKey: 'OTHER' } },
        lifecycle_status: 'ready', intake_enabled: true,
        readiness: { canAcceptWork: true },
      }] };
    },
  };
  assert.equal(await createProjectAdmissionReader(pool, async () => legacy)({ jiraKey: 'SECOND-9' }), null);
  assert.equal(await createProjectRoutingReader(pool, async () => legacy)({ jiraKey: 'SECOND-9' }), null);
});

test('Project onboarding preserves an optional Jira trigger label without making it mandatory', async () => {
  const { parseProjectLifecycleSettings } = await lifecycle();
  assert.equal(parseProjectLifecycleSettings(baseSettings).jira.triggerLabel, undefined);
  assert.equal(parseProjectLifecycleSettings({
    ...baseSettings, jira: { ...baseSettings.jira, triggerLabel: 'agent-ready' },
  }).jira.triggerLabel, 'agent-ready');
  assert.throws(() => parseProjectLifecycleSettings({
    ...baseSettings, jira: { ...baseSettings.jira, triggerLabel: 'two labels' },
  }), /whitespace/);
});
