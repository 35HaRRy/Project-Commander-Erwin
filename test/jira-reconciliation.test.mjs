import assert from 'node:assert/strict';
import { test } from 'node:test';

test('deriveAuthoritativeJiraStatus maps Temporal workflow states and DB signals to canonical Jira statuses', async () => {
  const { deriveAuthoritativeJiraStatus } = await import('../dist/jira-reconciliation.js');

  assert.equal(deriveAuthoritativeJiraStatus({
    exists: true,
    workflowId: 'jira-lead/PILOT-1/1',
    executionId: 'exec-1',
    workflowStatus: 'RUNNING',
    currentStep: 'implement',
    cancelledInDb: false,
    openRecoveryCheckpointKind: null,
    awaitingHuman: false,
    closedMerged: false,
    intakeOnly: false,
  }), 'In Progress');

  assert.equal(deriveAuthoritativeJiraStatus({
    exists: true,
    workflowId: 'jira-lead/PILOT-1/1',
    executionId: 'exec-1',
    workflowStatus: 'RUNNING',
    currentStep: 'human-approval',
    cancelledInDb: false,
    openRecoveryCheckpointKind: null,
    awaitingHuman: true,
    closedMerged: false,
    intakeOnly: false,
  }), 'Awaiting Human');

  assert.equal(deriveAuthoritativeJiraStatus({
    exists: true,
    workflowId: 'jira-lead/PILOT-1/1',
    executionId: 'exec-1',
    workflowStatus: 'RUNNING',
    currentStep: 'implement',
    cancelledInDb: false,
    openRecoveryCheckpointKind: 'budget-block',
    awaitingHuman: false,
    closedMerged: false,
    intakeOnly: false,
  }), 'Blocked');

  assert.equal(deriveAuthoritativeJiraStatus({
    exists: true,
    workflowId: 'jira-lead/PILOT-1/1',
    executionId: 'exec-1',
    workflowStatus: 'COMPLETED',
    currentStep: 'close',
    cancelledInDb: false,
    openRecoveryCheckpointKind: null,
    awaitingHuman: false,
    closedMerged: true,
    intakeOnly: false,
  }), 'Done');

  assert.equal(deriveAuthoritativeJiraStatus({
    exists: true,
    workflowId: 'jira-lead/PILOT-1/1',
    executionId: 'exec-1',
    workflowStatus: 'COMPLETED',
    currentStep: 'intake',
    cancelledInDb: false,
    openRecoveryCheckpointKind: null,
    awaitingHuman: false,
    closedMerged: false,
    intakeOnly: true,
  }), 'In Progress');

  assert.equal(deriveAuthoritativeJiraStatus({
    exists: true,
    workflowId: 'jira-lead/PILOT-1/1',
    executionId: 'exec-1',
    workflowStatus: 'CANCELLED',
    currentStep: 'plan',
    cancelledInDb: true,
    openRecoveryCheckpointKind: null,
    awaitingHuman: false,
    closedMerged: false,
    intakeOnly: false,
  }), 'Cancelled');

  assert.equal(deriveAuthoritativeJiraStatus({
    exists: true,
    workflowId: 'jira-lead/PILOT-1/1',
    executionId: 'exec-1',
    workflowStatus: 'FAILED',
    currentStep: 'verify',
    cancelledInDb: false,
    openRecoveryCheckpointKind: null,
    awaitingHuman: false,
    closedMerged: false,
    intakeOnly: false,
  }), 'Failed');

  assert.equal(deriveAuthoritativeJiraStatus({
    exists: true,
    workflowId: 'jira-lead/PILOT-1/1',
    executionId: 'exec-1',
    workflowStatus: 'FAILED',
    currentStep: 'verify',
    cancelledInDb: true,
    openRecoveryCheckpointKind: null,
    awaitingHuman: false,
    closedMerged: false,
    intakeOnly: false,
  }), 'Cancelled');
});

test('planIssueReconciliation starts missed intake for Ready Task without workflow when project is ready', async () => {
  const { planIssueReconciliation } = await import('../dist/jira-reconciliation.js');
  const planned = planIssueReconciliation({
    projectReady: true,
    issue: {
      jiraKey: 'PILOT-10',
      projectKey: 'PILOT',
      statusName: 'Ready',
      labels: [],
      run: 1,
      step: null,
      description: 'Add health check endpoint',
    },
    temporalState: null,
    cancelledInDb: false,
    killSwitchActive: false,
    admittedExecutionId: null,
    lastKnownDescriptionSha256: null,
  });
  assert.deepEqual(planned, {
    action: 'intake-started',
    jiraKey: 'PILOT-10',
    run: 1,
  });
});

test('planIssueReconciliation respects project readiness, disengaged, cancellations, kill-switch, and agent-proposed', async () => {
  const { planIssueReconciliation } = await import('../dist/jira-reconciliation.js');
  const baseIssue = {
    jiraKey: 'PILOT-11',
    projectKey: 'PILOT',
    statusName: 'Ready',
    labels: [],
    run: 1,
    step: null,
    description: 'Task description',
  };

  const notReady = planIssueReconciliation({
    projectReady: false,
    issue: baseIssue,
    temporalState: null,
    cancelledInDb: false,
    killSwitchActive: false,
    admittedExecutionId: null,
    lastKnownDescriptionSha256: null,
  });
  assert.equal(notReady.action, 'skipped-project-not-ready');

  const disengaged = planIssueReconciliation({
    projectReady: true,
    issue: { ...baseIssue, labels: ['disengaged'] },
    temporalState: null,
    cancelledInDb: false,
    killSwitchActive: false,
    admittedExecutionId: null,
    lastKnownDescriptionSha256: null,
  });
  assert.equal(disengaged.action, 'skipped-disengaged');

  const cancelled = planIssueReconciliation({
    projectReady: true,
    issue: baseIssue,
    temporalState: null,
    cancelledInDb: true,
    killSwitchActive: false,
    admittedExecutionId: null,
    lastKnownDescriptionSha256: null,
  });
  assert.equal(cancelled.action, 'skipped-ineligible');

  const killSwitched = planIssueReconciliation({
    projectReady: true,
    issue: baseIssue,
    temporalState: null,
    cancelledInDb: false,
    killSwitchActive: true,
    admittedExecutionId: null,
    lastKnownDescriptionSha256: null,
  });
  assert.equal(killSwitched.action, 'skipped-cancelled');

  const backlogTask = planIssueReconciliation({
    projectReady: true,
    issue: { ...baseIssue, statusName: 'Backlog' },
    temporalState: null,
    cancelledInDb: false,
    killSwitchActive: false,
    admittedExecutionId: null,
    lastKnownDescriptionSha256: null,
  });
  assert.equal(backlogTask.action, 'skipped-ineligible');
});

test('planIssueReconciliation syncs Jira cancellation and description edits on active Runs', async () => {
  const { planIssueReconciliation, descriptionSha256 } = await import('../dist/jira-reconciliation.js');
  const runningState = {
    exists: true,
    workflowId: 'jira-lead/PILOT-12/1',
    executionId: 'exec-12',
    workflowStatus: 'RUNNING',
    currentStep: 'implement',
    cancelledInDb: false,
    openRecoveryCheckpointKind: null,
    awaitingHuman: false,
    closedMerged: false,
    intakeOnly: false,
  };

  const jiraCancelled = planIssueReconciliation({
    projectReady: true,
    issue: {
      jiraKey: 'PILOT-12',
      projectKey: 'PILOT',
      statusName: 'Cancelled',
      labels: [],
      run: 1,
      step: 'implement',
      description: 'Original',
    },
    temporalState: runningState,
    cancelledInDb: false,
    killSwitchActive: false,
    admittedExecutionId: 'exec-12',
    lastKnownDescriptionSha256: descriptionSha256('Original'),
  });
  assert.equal(jiraCancelled.action, 'jira-cancel-synced');
  assert.equal(jiraCancelled.jiraKey, 'PILOT-12');
  assert.equal(jiraCancelled.run, 1);

  // erwin:cancel label without supervisor webhook verification must NOT bypass approval.
  const labelOnly = planIssueReconciliation({
    projectReady: true,
    issue: {
      jiraKey: 'PILOT-12',
      projectKey: 'PILOT',
      statusName: 'In Progress',
      labels: ['erwin:cancel'],
      run: 1,
      step: 'implement',
      description: 'Original',
    },
    temporalState: runningState,
    cancelledInDb: false,
    killSwitchActive: false,
    admittedExecutionId: 'exec-12',
    lastKnownDescriptionSha256: descriptionSha256('Original'),
  });
  assert.equal(labelOnly.action, 'already-in-sync');

  // Pending Jira cancellation is retried while Temporal workflow is still RUNNING.
  const pendingCancelRetry = planIssueReconciliation({
    projectReady: true,
    issue: {
      jiraKey: 'PILOT-12',
      projectKey: 'PILOT',
      statusName: 'Cancelled',
      labels: [],
      run: 1,
      step: 'implement',
      description: 'Original',
    },
    temporalState: { ...runningState, cancelledInDb: true },
    cancelledInDb: true,
    killSwitchActive: false,
    admittedExecutionId: 'exec-12',
    lastKnownDescriptionSha256: descriptionSha256('Original'),
  });
  assert.equal(pendingCancelRetry.action, 'jira-cancel-synced');

  // Failed pre-admission execution (e.g., Backlog admission rejection) retries intake once Ready.
  const failedPreAdmission = planIssueReconciliation({
    projectReady: true,
    issue: {
      jiraKey: 'PILOT-13',
      projectKey: 'PILOT',
      statusName: 'Ready',
      labels: [],
      run: 1,
      step: null,
      description: 'Now Ready',
    },
    temporalState: {
      ...runningState,
      workflowId: 'jira-lead/PILOT-13/1',
      workflowStatus: 'FAILED',
      admittedInDb: false,
    },
    cancelledInDb: false,
    killSwitchActive: false,
    admittedExecutionId: null,
    lastKnownDescriptionSha256: null,
  });
  assert.equal(failedPreAdmission.action, 'intake-started');

  // Supervisor-rejected Run completes normally in Temporal but maps to Failed, not Done.
  const { deriveAuthoritativeJiraStatus } = await import('../dist/jira-reconciliation.js');
  assert.equal(
    deriveAuthoritativeJiraStatus({
      ...runningState,
      workflowStatus: 'COMPLETED',
      rejectedInDb: true,
      closedMerged: false,
      intakeOnly: false,
    }),
    'Failed',
  );

  const descEdited = planIssueReconciliation({
    projectReady: true,
    issue: {
      jiraKey: 'PILOT-12',
      projectKey: 'PILOT',
      statusName: 'In Progress',
      labels: [],
      run: 1,
      step: 'implement',
      description: 'Updated requirements after missed webhook',
    },
    temporalState: runningState,
    cancelledInDb: false,
    killSwitchActive: false,
    admittedExecutionId: 'exec-12',
    lastKnownDescriptionSha256: descriptionSha256('Original'),
  });
  assert.equal(descEdited.action, 'description-edit-synced');
  assert.equal(descEdited.descriptionSha256, descriptionSha256('Updated requirements after missed webhook'));
  assert.match(descEdited.eventId, /^reconcile-desc:PILOT-12:1:/);
});

test('planIssueReconciliation corrects Jira status drift from Temporal even for draining projects', async () => {
  const { planIssueReconciliation } = await import('../dist/jira-reconciliation.js');
  const planned = planIssueReconciliation({
    projectReady: false,
    issue: {
      jiraKey: 'PILOT-13',
      projectKey: 'PILOT',
      statusName: 'Ready',
      labels: [],
      run: 1,
      step: 'intake',
      description: 'Active run in draining project',
    },
    temporalState: {
      exists: true,
      workflowId: 'jira-lead/PILOT-13/1',
      executionId: 'exec-13',
      workflowStatus: 'COMPLETED',
      currentStep: 'close',
      cancelledInDb: false,
      openRecoveryCheckpointKind: null,
      awaitingHuman: false,
      closedMerged: true,
      intakeOnly: false,
    },
    cancelledInDb: false,
    killSwitchActive: false,
    admittedExecutionId: 'exec-13',
    lastKnownDescriptionSha256: null,
  });
  assert.equal(planned.action, 'status-corrected');
  assert.equal(planned.fromStatus, 'Ready');
  assert.equal(planned.toStatus, 'Done');
  assert.equal(planned.targetStep, 'close');
});

async function reconciliationHarness({ allocation, schedulerStore, trackerProgress } = {}) {
  const { createJiraReconciliationActivities } = await import('../dist/jira-reconciliation-activities.js');
  const { descriptionSha256 } = await import('../dist/jira-reconciliation.js');
  const jiraBase = 'https://pilot.atlassian.net';

  const state = {
    projects: [
      {
        projectKey: 'PILOT',
        baseUrl: jiraBase,
        cloudId: null,
        ready: true,
      },
      {
        projectKey: 'DRAIN',
        baseUrl: jiraBase,
        cloudId: null,
        ready: false,
      },
    ],
    issuesByProject: new Map([
      ['PILOT', []],
      ['DRAIN', []],
    ]),
    workflows: new Map(), // workflowId -> { workflowId, executionId, status, signals: [], cancelled: boolean }
    admittedRuns: new Map(), // `${jiraKey}:${run}` -> executionId
    cancellations: new Map(), // `${jiraKey}:${run}` -> { actor, reason }
    killSwitches: new Set(),
    commentsByIssue: new Map(), // jiraKey -> [{ id, body, properties }]
    commentReservations: new Set(), // workflowId
    lastDescHash: new Map(), // `${jiraKey}:${run}` -> sha256
    recordedRuns: [],
    recordedActions: [],
    outageQueue: [], // array of '503' | '429' | 'econnrefused'
    signalWithStartCalls: 0, runWrites: [], changelogs: new Map(), changelogErrors: new Map(),
    commentPosts: 0,
    commentPuts: 0,
    transitions: [],
  };

  const store = {
    ...(trackerProgress ? {trackerProgress} : {}),
    async listManagedProjects() {
      return state.projects;
    },
    async startRun(input) {
      const id = `rec-${state.recordedRuns.length + 1}`;
      state.recordedRuns.push({ id, ...input, status: 'running' });
      return id;
    },
    async finishRun(id, status, summary, errorMessage) {
      const found = state.recordedRuns.find((r) => r.id === id);
      if (found) Object.assign(found, { status, summary, errorMessage: errorMessage ?? null });
    },
    async recordAction(reconciliationId, action) {
      state.recordedActions.push({ reconciliationId, ...action });
    },
    async readRunDbState(jiraKey, run) {
      const key = `${jiraKey}:${run}`;
      return {
        admittedExecutionId: state.admittedRuns.get(key) ?? null,
        cancelledInDb: state.cancellations.has(key),
        killSwitchActive: state.killSwitches.has(jiraKey),
        currentStep: 'implement',
        openRecoveryCheckpointKind: null,
        awaitingHuman: false,
        closedMerged: false,
        intakeOnly: false,
        lastKnownDescriptionSha256: state.lastDescHash.get(key) ?? null,
      };
    },
    async recordCancellation({ jiraKey, run, actor, reason }) {
      state.cancellations.set(`${jiraKey}:${run}`, { actor, reason });
    },
    async recordDescriptionEditSignaled({ jiraKey, run, descriptionSha256: sha }) {
      state.lastDescHash.set(`${jiraKey}:${run}`, sha);
    },
    async registerLeadDispatch() {},
    async reserveComment(run) {
      if (state.commentReservations.has(run.workflowId)) return false;
      state.commentReservations.add(run.workflowId);
      return true;
    },
    async recordCorrection() {},
    async releaseComment(run) {
      state.commentReservations.delete(run.workflowId);
    },
  };

  const temporal = {
    workflow: {
      getHandle(workflowId) {
        return {
          async describe() {
            const wf = state.workflows.get(workflowId);
            if (!wf) {
              const err = new Error('workflow not found');
              err.name = 'WorkflowNotFoundError';
              throw err;
            }
            return {
              workflowId: wf.workflowId,
              runId: wf.executionId,
              status: { name: wf.status },
              closeTime: wf.closeTime,
            };
          },
          async cancel() {
            const wf = state.workflows.get(workflowId);
            if (wf) {
              wf.cancelled = true;
              wf.status = 'CANCELLED';
            }
          },
          async signal(name, payload) {
            const wf = state.workflows.get(workflowId);
            if (wf) wf.signals.push({ name, payload });
          },
        };
      },
      async signalWithStart(_workflowType, options) {
        state.signalWithStartCalls += 1;
        const existing = state.workflows.get(options.workflowId);
        if (!existing) {
          state.workflows.set(options.workflowId, {
            workflowId: options.workflowId,
            executionId: `exec-${state.workflows.size + 1}`,
            status: 'RUNNING',
            signals: [{ name: options.signal, payload: options.signalArgs ?? [] }],
            cancelled: false,
          });
        } else {
          existing.signals.push({ name: options.signal, payload: options.signalArgs ?? [] });
        }
      },
    },
  };

  const send = async (url, options = {}) => {
    const nextOutage = state.outageQueue.shift();
    if (nextOutage === '503') return new Response('Service Unavailable', { status: 503 });
    if (nextOutage === '429') return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '7' } });
    if (nextOutage === 'econnrefused') {
      throw new TypeError('Connection refused', { cause: { code: 'ECONNREFUSED' } });
    }

    const method = options.method ?? 'GET';
    const body = options.body ? JSON.parse(options.body) : undefined;

    if (url.pathname === '/rest/api/3/search/jql' && method === 'GET') {
      const jql = url.searchParams.get('jql') ?? '';
      const match = /project\s*=\s*"?([A-Z0-9_]+)"?/i.exec(jql);
      const projectKey = match?.[1] ?? 'PILOT';
      const issues = state.issuesByProject.get(projectKey) ?? [];
      return Response.json({ issues, isLast: true });
    }

    const issueMatch = /\/rest\/api\/3\/issue\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (issueMatch) {
      const key = decodeURIComponent(issueMatch[1]);
      const subpath = issueMatch[2] ?? '';
      const allIssues = [...state.issuesByProject.values()].flat();
      const issue = allIssues.find((item) => item.key === key);
      if (!issue) return new Response(null, { status: 404 });

      if (!subpath && method === 'GET') {
        if (state.progressReadUnavailable) return new Response(null,{status:503});
        return Response.json(issue);
      }
      if (subpath === '/changelog' && method === 'GET') {
        const error = state.changelogErrors.get(key);
        if (error) return new Response(null, { status: error });
        const values = state.changelogs.get(key) ?? [];
        return Response.json({ values, total: values.length, startAt: 0, isLast: true });
      }
      if (!subpath && method === 'PUT') {
        if (Object.hasOwn(body.fields, 'customfield_10001')) state.runWrites.push([key, body.fields.customfield_10001]);
        Object.assign(issue.fields, body.fields);
        return new Response(null, { status: 204 });
      }
      if (subpath === '/transitions' && method === 'GET') {
        return Response.json({
          transitions: [
            { id: '11', to: { name: 'In Progress' } },
            { id: '12', to: { name: 'Awaiting Human' } },
            { id: '13', to: { name: 'Blocked' } },
            { id: '14', to: { name: 'Done' } },
            { id: '15', to: { name: 'Failed' } },
            { id: '16', to: { name: 'Cancelled' } },
          ],
        });
      }
      if (subpath === '/transitions' && method === 'POST') {
        const names = { '11': 'In Progress', '12': 'Awaiting Human', '13': 'Blocked', '14': 'Done', '15': 'Failed', '16': 'Cancelled' };
        const to = names[body.transition.id];
        state.transitions.push({ jiraKey: key, from: issue.fields.status.name, to });
        issue.fields.status.name = to;
        return new Response(null, { status: 204 });
      }
      if (subpath === '/comment' && method === 'GET') {
        const comments = state.commentsByIssue.get(key) ?? [];
        return Response.json({ total: comments.length, comments });
      }
      if (subpath === '/comment' && method === 'POST') {
        if(state.commentUnavailable) return new Response(null,{status:503});
        state.commentPosts += 1;
        const comments = state.commentsByIssue.get(key) ?? [];
        comments.push({ id: String(comments.length + 1), ...body });
        state.commentsByIssue.set(key, comments);
        return Response.json({ id: String(comments.length) }, { status: 201 });
      }
      if (subpath.startsWith('/comment/') && method === 'PUT') {
        state.commentPuts += 1;
        const id = subpath.slice('/comment/'.length);
        const comments = state.commentsByIssue.get(key) ?? [];
        const existing = comments.find((c) => c.id === id);
        if (existing) Object.assign(existing, body);
        return Response.json({ id }, { status: 200 });
      }
    }

    throw new Error(`Unexpected Jira fixture request: ${method} ${url.toString()}`);
  };

  const activities = createJiraReconciliationActivities({
    config: {
      runField: 'customfield_10001',
      stepField: 'customfield_10002',
      temporalUi: 'http://127.0.0.1:8233',
      authorization: 'Basic synthetic',
    },
    store: allocation ? { ...store, withAllocationLock: allocation,
      withCorrectionLock: (jiraKey, work) => allocation(jiraKey, undefined, evidence => work(evidence.pendingReopen?.allocatedRun ?? null, store)),
    } : store,
    temporal,
    send,
    schedulerStore,
  });

  return { state, activities, temporal, descriptionSha256 };
}

test('reconcileJiraWithTemporal retries across Jira outages (503, 429 Retry-After, ECONNREFUSED) and recovers cleanly', async () => {
  const { state, activities } = await reconciliationHarness();
  state.issuesByProject.set('PILOT', [
    {
      key: 'PILOT-20',
      fields: {
        project: { key: 'PILOT' },
        status: { name: 'Ready' },
        labels: [],
        description: 'Recover after outage',
        customfield_10001: 1,
        customfield_10002: null,
      },
    },
  ]);

  state.outageQueue.push('503', '429', 'econnrefused');

  await assert.rejects(() => activities.reconcileJiraWithTemporal({ trigger: 'scheduled-15m' }), /503/);
  await assert.rejects(
    () => activities.reconcileJiraWithTemporal({ trigger: 'scheduled-15m' }),
    (err) => err.nextRetryDelay === 7000,
  );
  await assert.rejects(() => activities.reconcileJiraWithTemporal({ trigger: 'scheduled-15m' }), /before connecting/);

  // Outage ends: reconciliation succeeds and creates exactly one workflow.
  const result = await activities.reconcileJiraWithTemporal({ trigger: 'scheduled-15m' });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.summary.intakeStarted, 1);
  assert.equal(state.workflows.size, 1);
  assert.ok(state.workflows.has('jira-lead/PILOT-20/1'));
});

test('concurrent webhook delivery and repeated reconciliation create no duplicate workflows or comments', async () => {
  const { state, activities, temporal } = await reconciliationHarness();
  state.issuesByProject.set('PILOT', [
    {
      key: 'PILOT-20',
      fields: {
        project: { key: 'PILOT' },
        status: { name: 'Ready' },
        labels: [],
        description: 'Concurrent intake',
        customfield_10001: 1,
        customfield_10002: null,
      },
    },
    {
      key: 'PILOT-21',
      fields: {
        project: { key: 'PILOT' },
        status: { name: 'Ready' },
        labels: [],
        description: 'Status drifted back to Ready',
        customfield_10001: 1,
        customfield_10002: 'intake',
      },
    },
  ]);
  state.workflows.set('jira-lead/PILOT-21/1', {
    workflowId: 'jira-lead/PILOT-21/1',
    executionId: 'exec-21',
    status: 'RUNNING',
    signals: [],
    cancelled: false,
  });
  state.admittedRuns.set('PILOT-21:1', 'exec-21');

  // Simulate concurrent webhook delivery + two reconciliation runs simultaneously.
  await Promise.all([
    temporal.workflow.signalWithStart('jiraLead', {
      workflowId: 'jira-lead/PILOT-20/1',
      signal: 'jiraDelivery',
    }),
    activities.reconcileJiraWithTemporal({ trigger: 'scheduled-15m' }),
    activities.reconcileJiraWithTemporal({ trigger: 'scheduled-15m' }),
  ]);

  // Run one more repeated reconciliation after drift was corrected.
  await activities.reconcileJiraWithTemporal({ trigger: 'scheduled-15m' });

  // No duplicate workflows for PILOT-20.
  assert.equal(
    [...state.workflows.keys()].filter((id) => id.includes('PILOT-20')).length,
    1,
  );
  // PILOT-21 drifted status was corrected to In Progress and received exactly 1 comment (no duplicate POST).
  const issue21 = state.issuesByProject.get('PILOT').find((i) => i.key === 'PILOT-21');
  assert.equal(issue21.fields.status.name, 'In Progress');
  assert.equal(issue21.fields.customfield_10002, 'implement');
  assert.equal((state.commentsByIssue.get('PILOT-21') ?? []).length, 1);
  assert.ok((state.commentsByIssue.get('PILOT-20') ?? []).length <= 1);
  assert.equal(
    state.commentPosts,
    (state.commentsByIssue.get('PILOT-20') ?? []).length + (state.commentsByIssue.get('PILOT-21') ?? []).length,
  );
});

test('reconcileJiraWithTemporal respects project readiness, disengaged, Jira cancellations, and description edits', async () => {
  const { state, activities, descriptionSha256 } = await reconciliationHarness();
  state.issuesByProject.set('DRAIN', [
    {
      key: 'DRAIN-1',
      fields: {
        project: { key: 'DRAIN' },
        status: { name: 'Ready' },
        labels: [],
        description: 'Should not start in unready project',
        customfield_10001: 1,
        customfield_10002: null,
      },
    },
  ]);
  state.issuesByProject.set('PILOT', [
    {
      key: 'PILOT-22',
      fields: {
        project: { key: 'PILOT' },
        status: { name: 'Ready' },
        labels: ['disengaged'],
        description: 'Disengaged task',
        customfield_10001: 1,
        customfield_10002: null,
      },
    },
    {
      key: 'PILOT-23',
      fields: {
        project: { key: 'PILOT' },
        status: { name: 'Cancelled' },
        labels: [],
        description: 'Cancelled in Jira while webhook missed',
        customfield_10001: 1,
        customfield_10002: 'implement',
      },
    },
    {
      key: 'PILOT-24',
      fields: {
        project: { key: 'PILOT' },
        status: { name: 'In Progress' },
        labels: [],
        description: 'Updated description after missed webhook',
        customfield_10001: 1,
        customfield_10002: 'implement',
      },
    },
  ]);
  state.workflows.set('jira-lead/PILOT-23/1', {
    workflowId: 'jira-lead/PILOT-23/1',
    executionId: 'exec-23',
    status: 'RUNNING',
    signals: [],
    cancelled: false,
  });
  state.workflows.set('jira-lead/PILOT-24/1', {
    workflowId: 'jira-lead/PILOT-24/1',
    executionId: 'exec-24',
    status: 'RUNNING',
    signals: [],
    cancelled: false,
  });
  state.lastDescHash.set('PILOT-24:1', descriptionSha256('Original description'));

  const first = await activities.reconcileJiraWithTemporal({ trigger: 'scheduled-15m' });
  assert.equal(first.status, 'succeeded');
  assert.equal(state.workflows.has('jira-lead/DRAIN-1/1'), false);
  assert.equal(state.workflows.has('jira-lead/PILOT-22/1'), false);
  assert.equal(state.workflows.get('jira-lead/PILOT-23/1').cancelled, true);
  assert.equal(state.cancellations.has('PILOT-23:1'), true);
  assert.equal(state.workflows.get('jira-lead/PILOT-24/1').signals.length, 1);
  assert.equal(state.workflows.get('jira-lead/PILOT-24/1').signals[0].name, 'jiraEdit');

  // Repeating reconciliation does NOT send duplicate description-edit signals.
  await activities.reconcileJiraWithTemporal({ trigger: 'scheduled-15m' });
  assert.equal(state.workflows.get('jira-lead/PILOT-24/1').signals.length, 1);
});

test('webhook-triggered and scheduled reconciliation races allocate only one Jira Run and queue one dispatch', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const schedulerStore = inMemoryTaskSchedulerStore();
  const pending = new Map([['PILOT-102', { previousRun: 1, allocatedRun: 2 }]]);
  let lock = Promise.resolve();
  const allocation = async (jiraKey, run, work) => {
    const previous = lock;
    let unlock;
    lock = new Promise(resolve => { unlock = resolve; });
    await previous;
    try {
      return await work({
        latestRun: pending.has(jiraKey) ? 1 : 0,
        pendingReopen: pending.get(jiraKey) ?? null,
        connectedAt: '2026-12-20T00:00:00Z', readyTransitionAt: null,
        triggerLabel: jiraKey === 'PILOT-104' ? 'agent' : null,
        projectReady: true,
        existingNumberedWork: run !== null && run !== undefined && Boolean(await schedulerStore.readTask({ jiraKey, run })),
      });
    } finally { unlock(); }
  };
  const { state, activities } = await reconciliationHarness({ allocation, schedulerStore });
  const task = (number, run, fields = {}) => ({
    key: `PILOT-${number}`,
    fields: { project: { key: 'PILOT' }, status: { name: 'Ready' }, labels: [],
      created: '2026-12-21T00:00:00Z', description: 'Task', customfield_10001: run, ...fields },
  });
  state.issuesByProject.set('PILOT', [
    task(101, null), task(102, 1), task(103, 'invalid'), task(104, null),
    task(105, null, { created: '2026-12-19T00:00:00Z' }),
    task(106, null, { labels: ['disengaged'] }),
  ]);
  await Promise.all([
    activities.reconcileJiraWithTemporal({ trigger: 'jira-webhook', jiraKey: 'PILOT-101' }),
    activities.reconcileJiraWithTemporal({ trigger: 'scheduled' }),
  ]);
  await activities.reconcileJiraWithTemporal({ trigger: 'scheduled' });
  assert.deepEqual(state.runWrites.sort(), [['PILOT-101', 1], ['PILOT-102', 2]]);
  assert.deepEqual((await schedulerStore.listTasks()).map(({ jiraKey, run }) => [jiraKey, run]).sort(),
    [['PILOT-101', 1], ['PILOT-102', 2]]);
  assert.equal(state.signalWithStartCalls, 0, 'allocation must use the scheduler rather than dispatch directly');
});

test('pending reopen blocks a stale status correction of the previous Run until it returns Ready', async () => {
  const { state, activities } = await reconciliationHarness({
    allocation: async (_jiraKey, _run, work) => work({
      latestRun: 1, pendingReopen: { previousRun: 1, allocatedRun: 2 },
      connectedAt: '2026-12-20T00:00:00Z', readyTransitionAt: null,
      triggerLabel: null, projectReady: true, existingNumberedWork: true,
    }),
  });
  const jiraKey = 'PILOT-107';
  state.issuesByProject.set('PILOT', [{ key: jiraKey, fields: {
    project: { key: 'PILOT' }, status: { name: 'Waiting' }, labels: [],
    customfield_10001: 1, created: '2026-12-21T00:00:00Z',
  } }]);
  state.workflows.set(`jira-lead/${jiraKey}/1`, {
    workflowId: `jira-lead/${jiraKey}/1`, executionId: 'done-exec', status: 'FAILED', signals: [],
  });
  await activities.reconcileJiraWithTemporal({ trigger: 'scheduled' });
  assert.equal(state.issuesByProject.get('PILOT')[0].fields.status.name, 'Waiting');
  assert.equal(state.transitions.length, 0);
  assert.equal(state.runWrites.length, 0);
});
test('terminal numbered Ready task is not rolled back without verified reopen evidence', async () => {
  const { planIssueReconciliation } = await import('../dist/jira-reconciliation.js');
  const input = {
    projectReady: true,
    issue: { jiraKey: 'PILOT-500', projectKey: 'PILOT', statusName: 'Ready', labels: [], run: 1, step: null },
    temporalState: null, cancelledInDb: true, killSwitchActive: false,
    admittedExecutionId: 'old-exec', lastKnownDescriptionSha256: null,
  };
  assert.equal(planIssueReconciliation(input).action, 'skipped-ineligible');
  assert.equal(planIssueReconciliation({
    ...input, cancelledInDb: false,
    temporalState: { exists: true, workflowId: 'lead/old', executionId: 'old-exec',
      workflowStatus: 'COMPLETED', closedMerged: true, currentStep: null },
  }).action, 'skipped-ineligible');
});
test('legacy pilot with a pending reopen admits only the manually numbered reserved Run', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const schedulerStore = inMemoryTaskSchedulerStore();
  const { state, activities } = await reconciliationHarness({ schedulerStore,
    allocation: async (_jiraKey, _run, work) => work({
      latestRun: 1, pendingReopen: { previousRun: 1, allocatedRun: 2 },
      connectedAt: null, readyTransitionAt: null, triggerLabel: null,
      projectReady: false, existingNumberedWork: false,
    }),
  });
  state.projects[0].legacy = true;
  const task = (number, run) => ({ key: `PILOT-${number}`, fields: {
    project: { key: 'PILOT' }, status: { name: 'Ready' }, labels: [], customfield_10001: run,
  } });
  state.issuesByProject.set('PILOT', [task(201, 1), task(202, 2), task(203, null), task(204, 3)]);
  await Promise.all([activities.reconcileJiraWithTemporal({ trigger: 'scheduled' }),
    activities.reconcileJiraWithTemporal({ trigger: 'jira-webhook', jiraKey: 'PILOT-202' })]);
  assert.deepEqual(state.runWrites, []);
  assert.deepEqual((await schedulerStore.listTasks()).map(({ jiraKey, run }) => [jiraKey, run]), [['PILOT-202', 2]]);
});
test('a lost reopen webhook is reconstructed once before dispatch; incomplete history remains untouched', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const schedulerStore = inMemoryTaskSchedulerStore();
  const pending = new Map();
  const recovered = [];
  let lock = Promise.resolve();
  const allocation = async (jiraKey, run, work) => {
    const previous = lock;
    let unlock;
    lock = new Promise(resolve => { unlock = resolve; });
    await previous;
    try {
      return await work({
        latestRun: 1, pendingReopen: pending.get(jiraKey) ?? null,
        connectedAt: '2026-12-20T00:00:00Z', readyTransitionAt: null,
        triggerLabel: null, projectReady: true, existingNumberedWork: true,
      }, async event => {
        if (pending.has(jiraKey)) return false;
        recovered.push([jiraKey, event.eventId]);
        pending.set(jiraKey, { previousRun: 1, allocatedRun: 2 });
        return true;
      });
    } finally { unlock(); }
  };
  const { state, activities } = await reconciliationHarness({ allocation, schedulerStore });
  for (const jiraKey of ['PILOT-301', 'PILOT-302']) {
    state.issuesByProject.get('PILOT').push({ key: jiraKey, fields: {
      project: { key: 'PILOT' }, status: { name: 'Ready' }, labels: [],
      customfield_10001: 1, updated: '2026-12-22T00:02:00Z',
    } });
    state.admittedRuns.set(`${jiraKey}:1`, 'old-exec');
    state.workflows.set(`jira-lead/${jiraKey}/1`, {
      workflowId: `jira-lead/${jiraKey}/1`, executionId: 'old-exec', status: 'FAILED',
      closeTime: new Date('2026-12-22T00:00:00Z'), signals: [],
    });
  }
  state.changelogs.set('PILOT-301', [{ id: '1000', created: '2026-12-22T00:01:00Z',
    author: { accountId: 'operator' }, items: [{ field: 'status', fromString: 'Failed', toString: 'Ready' }] }]);
  await Promise.all([activities.reconcileJiraWithTemporal({ trigger: 'scheduled' }),
    activities.reconcileJiraWithTemporal({ trigger: 'jira-webhook', jiraKey: 'PILOT-301' })]);
  await activities.reconcileJiraWithTemporal({ trigger: 'scheduled' });
  assert.deepEqual(recovered, [['PILOT-301', '1000']]);
  assert.deepEqual(state.runWrites, [['PILOT-301', 2]]);
  assert.deepEqual((await schedulerStore.listTasks()).map(({ jiraKey, run }) => [jiraKey, run]), [['PILOT-301', 2]]);
  assert.deepEqual(state.transitions, []);
});

test('Ready reconciliation signals the exact already-running unadmitted execution without dispatching a duplicate', async () => {
  const { jiraDeliverySignal } = await import('../dist/contracts.js');
  const { state, activities, temporal } = await reconciliationHarness();
  const key = 'PILOT-42';
  const workflowId = `jira-lead/${key}/1`;
  state.issuesByProject.set('PILOT', [{ key, fields: {
    project: { key: 'PILOT' }, status: { name: 'Ready' }, labels: [],
    customfield_10001: 1,
  } }]);
  state.workflows.set(workflowId, { workflowId, executionId: 'pending-exec', status: 'RUNNING', signals: [] });
  const originalGetHandle = temporal.workflow.getHandle;
  const signaledExecutions = [];
  temporal.workflow.getHandle = (id, executionId) => {
    const handle = originalGetHandle(id);
    return { ...handle, async signal(name, ...args) {
      signaledExecutions.push({ id, executionId, name });
      return handle.signal(name, ...args);
    } };
  };
  await activities.reconcileJiraWithTemporal({ trigger: 'jira-webhook', jiraKey: key });
  assert.deepEqual(signaledExecutions, [{ id: workflowId, executionId: 'pending-exec', name: jiraDeliverySignal }]);
  assert.equal(state.signalWithStartCalls, 0);
  assert.equal(state.workflows.size, 1);
  state.admittedRuns.set(`${key}:1`, 'pending-exec');
  await activities.reconcileJiraWithTemporal({ trigger: 'jira-webhook', jiraKey: key });
  assert.equal(signaledExecutions.length, 1);
});

test('forbidden reopen history fails closed for that Task and later Tasks still reconcile', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const schedulerStore = inMemoryTaskSchedulerStore();
  const pending = new Map();
  const { state, activities } = await reconciliationHarness({ schedulerStore,
    allocation: async (jiraKey, _run, work) => work({
      latestRun: 1, pendingReopen: pending.get(jiraKey) ?? null,
      connectedAt: '2026-12-20T00:00:00Z', readyTransitionAt: null, triggerLabel: null,
      projectReady: true, existingNumberedWork: true,
    }, async () => {
      pending.set(jiraKey, { previousRun: 1, allocatedRun: 2 });
      return true;
    }),
  });
  for (const jiraKey of ['PILOT-401', 'PILOT-402']) {
    state.issuesByProject.get('PILOT').push({ key: jiraKey, fields: {
      project: { key: 'PILOT' }, status: { name: 'Ready' }, labels: [],
      customfield_10001: 1, updated: '2026-12-22T00:02:00Z',
    } });
    state.admittedRuns.set(`${jiraKey}:1`, 'old-exec');
    state.workflows.set(`jira-lead/${jiraKey}/1`, {
      workflowId: `jira-lead/${jiraKey}/1`, executionId: 'old-exec', status: 'FAILED',
      closeTime: new Date('2026-12-22T00:00:00Z'), signals: [],
    });
  }
  state.changelogErrors.set('PILOT-401', 403);
  state.changelogs.set('PILOT-402', [{ id: '2000', created: '2026-12-22T00:01:00Z',
    author: { accountId: 'operator' }, items: [{ field: 'status', fromString: 'Failed', toString: 'Ready' }] }]);
  const result = await activities.reconcileJiraWithTemporal({ trigger: 'scheduled' });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.summary.skipped, 1);
  assert.equal(state.recordedActions.find(action => action.jiraKey === 'PILOT-401').action, 'skipped-ineligible');
  assert.deepEqual([...pending.keys()], ['PILOT-402']);
  assert.deepEqual(state.runWrites, [['PILOT-402', 2]]);
  assert.deepEqual((await schedulerStore.listTasks()).map(({ jiraKey, run }) => [jiraKey, run]), [['PILOT-402', 2]]);
  assert.deepEqual(state.transitions, []);
  // Retryable rate limiting still propagates so the maintenance worker can retry.
  state.changelogErrors.set('PILOT-401', 429);
  await assert.rejects(() => activities.reconcileJiraWithTemporal({ trigger: 'scheduled' }), /429/);
});
test('disengaged Ready Tasks are audited as excluded without taking an allocation lock', async () => {
  const { state, activities } = await reconciliationHarness({
    allocation: async () => assert.fail('Disengaged Task must never enter Run allocation'),
  });
  state.issuesByProject.set('PILOT', [{ key: 'PILOT-501', fields: {
    project: { key: 'PILOT' }, status: { name: 'Ready' },
    labels: ['disengaged'], customfield_10001: null,
  } }]);
  const result = await activities.reconcileJiraWithTemporal({ trigger: 'scheduled' });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.summary.skipped, 1);
  assert.equal(state.recordedActions[0].action, 'skipped-disengaged');
  assert.deepEqual(state.runWrites, []);
  assert.equal(state.workflows.size, 0);
});

test('unavailable progress comments cannot prevent authoritative Jira cancellation', async () => {
  const {state,activities}=await reconciliationHarness({
    trackerProgress:async()=>({taskId:'6f0f6c64-58c2-41db-94a6-59a1b99cb336',
      evidence:[{stepNumber:5,step:'implement',outcome:'started'}],prior:[],
      store:{async reserve(){return true;},async release(){},async delivered(){assert.fail('unavailable comment was not delivered');}}}),
  });
  state.commentUnavailable=true;
  state.issuesByProject.set('PILOT',[{key:'PILOT-99',fields:{project:{key:'PILOT'},status:{name:'Cancelled'},
    labels:[],customfield_10001:1,customfield_10002:'implement',description:'Fixture'}}]);
  state.workflows.set('jira-lead/PILOT-99/1',{workflowId:'jira-lead/PILOT-99/1',executionId:'exec-99',status:'RUNNING',signals:[],cancelled:false});
  state.admittedRuns.set('PILOT-99:1','exec-99');
  const result=await activities.reconcileJiraWithTemporal({trigger:'scheduled-15m'});
  assert.equal(result.status,'succeeded');
  assert.equal(state.workflows.get('jira-lead/PILOT-99/1').cancelled,true);
  assert.ok(state.recordedActions.some(a=>a.action==='tracker-progress-pending'));
});

test('progress preflight GET or identity lookup failure must not delay authoritative Jira cancellation', async () => {
  for (const failure of ['GET','identity']) {
    const {state,activities}=await reconciliationHarness({
      trackerProgress:async()=>{throw new Error('fixture identity lookup unavailable');},
    });
    state.progressReadUnavailable=failure==='GET';
    state.issuesByProject.set('PILOT',[{key:'PILOT-98',fields:{project:{key:'PILOT'},status:{name:'Cancelled'},
      labels:[],customfield_10001:1,customfield_10002:'implement',description:'Fixture'}}]);
    state.workflows.set('jira-lead/PILOT-98/1',{workflowId:'jira-lead/PILOT-98/1',executionId:'exec-98',status:'RUNNING',signals:[],cancelled:false});
    state.admittedRuns.set('PILOT-98:1','exec-98');
    const result=await activities.reconcileJiraWithTemporal({trigger:'scheduled-15m'});
    assert.equal(result.status,'succeeded',failure);
    assert.equal(state.workflows.get('jira-lead/PILOT-98/1').cancelled,true,failure);
    assert.ok(state.recordedActions.some(a=>a.action==='tracker-progress-pending'),failure);
  }
});

test('all authoritative cancellations run before any ancillary progress preflight', async () => {
  const {state,activities}=await reconciliationHarness({
    trackerProgress:async()=>{assert.ok([...state.workflows.values()].every(w=>w.cancelled));
      throw new Error('fixture lookup unavailable');},
  });
  state.issuesByProject.set('PILOT',[96,97].map(n=>({key:`PILOT-${n}`,fields:{project:{key:'PILOT'},status:{name:'Cancelled'},
    labels:[],customfield_10001:1,customfield_10002:'implement',description:'Fixture'}})));
  for (const n of [96,97]) {
    state.workflows.set(`jira-lead/PILOT-${n}/1`,{workflowId:`jira-lead/PILOT-${n}/1`,executionId:`exec-${n}`,status:'RUNNING',signals:[],cancelled:false});
    state.admittedRuns.set(`PILOT-${n}:1`,`exec-${n}`);
  }
  await activities.reconcileJiraWithTemporal({trigger:'scheduled-15m'});
  const actions=state.recordedActions.map(a=>a.action);
  assert.deepEqual(actions.slice(0,2),['jira-cancel-synced','jira-cancel-synced']);
  assert.deepEqual(actions.slice(2),['tracker-progress-pending','tracker-progress-pending']);
});
