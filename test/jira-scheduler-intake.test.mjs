import test from 'node:test';
import assert from 'node:assert/strict';

test('extractJiraIssueScheduling reads priority, readyAt, and verified blocker links from Jira issues', async () => {
  const { extractJiraIssueScheduling } = await import('../dist/jira-scheduler-intake.js');
  const parsed = extractJiraIssueScheduling({
    key: 'ALPHA-10',
    fields: {
      project: { key: 'ALPHA' },
      priority: { name: 'Critical' },
      updated: '2026-12-20T09:30:00.000Z',
      issuelinks: [
        {
          type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
          inwardIssue: {
            key: 'DEP-1',
            fields: { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } },
          },
        },
        {
          type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
          inwardIssue: {
            key: 'DEP-2',
            fields: { status: { name: 'Done', statusCategory: { key: 'done' } } },
          },
        },
        {
          type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
          inwardIssue: {
            key: 'DEP-3',
            fields: { status: { name: 'Done' } },
          },
        },
        {
          type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
          outwardIssue: { key: 'DOWNSTREAM-1' },
        },
        {
          type: { name: 'Relates', inward: 'relates to', outward: 'relates to' },
          inwardIssue: { key: 'RELATED-1' },
        },
      ],
    },
  });

  assert.equal(parsed.projectKey, 'ALPHA');
  assert.equal(parsed.priority, 'highest');
  assert.equal(parsed.readyAt, '2026-12-20T09:30:00.000Z');
  assert.deepEqual(parsed.blockedBy, ['DEP-1', 'DEP-2', 'DEP-3']);
  assert.deepEqual(parsed.blockerStatuses, [
    { jiraKey: 'DEP-1', status: 'in-progress' },
    { jiraKey: 'DEP-2', status: 'done' },
    { jiraKey: 'DEP-3', status: 'waiting' },
  ]);
});

test('webhook and reconciliation race deduplicates into one durable queue entry and dispatches jiraLead once', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const { evaluateSchedulerTasks } = await import('../dist/task-scheduler-api.js');
  const { createTaskSchedulerDispatcher } = await import('../dist/task-scheduler-dispatch.js');
  const { enqueueJiraRun } = await import('../dist/jira-scheduler-intake.js');
  const { createJiraReconciliationActivities } = await import('../dist/jira-reconciliation-activities.js');

  const now = new Date('2026-12-20T10:00:00.000Z');
  const store = inMemoryTaskSchedulerStore({ clock: () => now });
  const started = [];
  const temporal = {
    workflow: {
      async signalWithStart() {
        throw new Error('reconciliation and scheduler dispatch must not call signalWithStart directly');
      },
      async start(name, options) {
        started.push({ name, options });
        return { firstExecutionRunId: `exec-${started.length}`, async cancel() {} };
      },
      getHandle() {
        return {
          async describe() {
            const err = new Error('workflow not found');
            err.name = 'WorkflowNotFoundError';
            throw err;
          },
        };
      },
    },
  };
  const cancellationStore = {
    async readCancellation() { return null; },
    async unrecoveredKillSwitchForTask() { return false; },
    async registerLeadDispatch() {},
    async attachCancellationExecution() {},
    async deleteLeadDispatch() {},
  };
  const dispatcher = createTaskSchedulerDispatcher({ temporal, cancellationStore });

  const reconciliationStore = {
    async listManagedProjects() {
      return [{
        projectKey: 'ALPHA',
        baseUrl: 'https://jira.example.test',
        ready: true,
      }];
    },
    async startRun() { return 'rec-1'; },
    async finishRun() {},
    async recordAction() {},
    async readRunDbState() {
      return {
        admittedExecutionId: null,
        cancelledInDb: false,
        killSwitchActive: false,
        currentStep: null,
        openRecoveryCheckpointKind: null,
        awaitingHuman: false,
        closedMerged: false,
        intakeOnly: false,
        lastKnownDescriptionSha256: null,
      };
    },
    async recordCancellation() {},
    async recordDescriptionEditSignaled() {},
    async registerLeadDispatch() {},
    async reserveComment() { return true; },
    async releaseComment() {},
    async previewRepair() { return null; },
    async settleRepair() {},
    async recordCorrection() {},
  };
  const send = async () => new Response(JSON.stringify({
    isLast: true,
    issues: [{
      key: 'ALPHA-1',
      fields: {
        project: { key: 'ALPHA' },
        status: { name: 'Ready', statusCategory: { key: 'new' } },
        labels: ['agent-ready'],
        priority: { name: 'High' },
        updated: '2026-12-20T09:50:00.000Z',
        issuelinks: [],
        customfield_10042: 1,
        customfield_10043: null,
        description: 'Implement feature',
      },
    }],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const reconciler = createJiraReconciliationActivities({
    config: {
      runField: 'customfield_10042',
      stepField: 'customfield_10043',
      temporalUi: 'http://temporal-ui.example.test',
      authorization: 'Basic dGVzdDp0ZXN0',
    },
    store: reconciliationStore,
    temporal,
    send,
    schedulerStore: store,
  });

  // Race webhook enqueue and reconciliation sweep concurrently for the exact same Run.
  const [webhookResult, reconcileResult] = await Promise.all([
    enqueueJiraRun(store, {
      jiraKey: 'ALPHA-1',
      run: 1,
      projectKey: 'ALPHA',
      priority: 'high',
      readyAt: '2026-12-20T09:50:00.000Z',
      blockedBy: [],
    }),
    reconciler.reconcileJiraWithTemporal({ trigger: 'test-race' }),
  ]);

  assert.equal(reconcileResult.summary.intakeStarted, 1);
  assert.equal(started.length, 0, 'reconciliation must enqueue rather than directly start jiraLead');
  assert.equal(webhookResult.task.status, 'queued');

  const firstPass = await evaluateSchedulerTasks(store, dispatcher, { now });
  assert.equal(firstPass.started.length, 1);
  assert.equal(started.length, 1);
  assert.equal(started[0].name, 'jiraLead');
  assert.equal(started[0].options.workflowId, 'jira-lead/ALPHA-1/1');
  assert.equal(started[0].options.args[0].jiraKey, 'ALPHA-1');
  assert.equal(started[0].options.args[0].run, 1);
  assert.ok(started[0].options.args[0].schedulerCapacity.leaseToken);
  assert.equal(started[0].options.memo.schedulerLeaseToken, started[0].options.args[0].schedulerCapacity.leaseToken);

  // Second webhook & reconciliation pass must not duplicate dispatch.
  const dup = await enqueueJiraRun(store, {
    jiraKey: 'ALPHA-1',
    run: 1,
    projectKey: 'ALPHA',
    priority: 'high',
    readyAt: '2026-12-20T09:50:00.000Z',
    blockedBy: [],
  });
  assert.equal(dup.created, false);
  const secondPass = await evaluateSchedulerTasks(store, dispatcher, { now });
  assert.equal(secondPass.started.length, 0);
  assert.equal(started.length, 1);
});

test('enforces priority then age, competing projects, scoped holds, and verified Done blockers for Jira tasks', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const { enqueueJiraRun } = await import('../dist/jira-scheduler-intake.js');

  let tick = 0;
  const store = inMemoryTaskSchedulerStore({
    clock: () => new Date(Date.parse('2026-12-20T10:00:00.000Z') + (++tick) * 1000),
  });
  await store.configureLimit({ scope: 'global', limit: 2, actor: 'ops' });
  await store.configureLimit({ scope: 'project', limit: 1, actor: 'ops' });

  // Enqueue newer task BEFORE older task (e.g. Jira ORDER BY updated DESC) to prove readyAt age wins.
  await enqueueJiraRun(store, {
    jiraKey: 'ALPHA-2', run: 1, projectKey: 'ALPHA', priority: 'high', readyAt: '2026-12-20T09:55:00.000Z',
  });
  await enqueueJiraRun(store, {
    jiraKey: 'ALPHA-1', run: 1, projectKey: 'ALPHA', priority: 'high', readyAt: '2026-12-20T09:40:00.000Z',
  });
  await enqueueJiraRun(store, {
    jiraKey: 'BETA-1', run: 1, projectKey: 'BETA', priority: 'medium', readyAt: '2026-12-20T09:30:00.000Z',
  });
  await enqueueJiraRun(store, {
    jiraKey: 'GAMMA-1', run: 1, projectKey: 'GAMMA', priority: 'highest', readyAt: '2026-12-20T09:30:00.000Z',
    blockedBy: ['DEP-1'],
    blockerStatuses: [{ jiraKey: 'DEP-1', status: 'waiting' }],
  });

  // Scoped hold on ALPHA (limit 0) keeps ALPHA held while BETA progresses and GAMMA waits on unverified blocker.
  await store.configureLimit({ scope: 'project', key: 'ALPHA', limit: 0, actor: 'ops' });
  const pass1 = await store.leaseEligible({ now: new Date('2026-12-20T10:05:00.000Z') });
  assert.deepEqual(pass1.map((t) => t.jiraKey), ['BETA-1']);
  assert.equal(await store.markStarted(pass1[0], pass1[0].leaseToken, 'exec-beta-1', new Date('2026-12-20T10:05:01.000Z')), true);

  // Release ALPHA hold; older ALPHA-1 must beat newer ALPHA-2 despite being enqueued second.
  await store.configureLimit({ scope: 'project', key: 'ALPHA', limit: 1, actor: 'ops' });
  const pass2 = await store.leaseEligible({ now: new Date('2026-12-20T10:06:00.000Z') });
  assert.deepEqual(pass2.map((t) => t.jiraKey), ['ALPHA-1']);
  assert.equal(await store.markStarted(pass2[0], pass2[0].leaseToken, 'exec-alpha-1', new Date('2026-12-20T10:06:01.000Z')), true);

  // Finish BETA-1; GAMMA-1 still blocked until DEP-1 is verified done.
  await store.finishLease(pass1[0], pass1[0].leaseToken, 'completed');
  await store.recordJiraBlocker('DEP-1', 'cancelled', 'jira-webhook', new Date('2026-12-20T10:06:30.000Z'));
  const stillBlocked = await store.leaseEligible({ now: new Date('2026-12-20T10:07:00.000Z') });
  assert.deepEqual(stillBlocked.map((t) => t.jiraKey), []);

  // Verified Done unblocks GAMMA-1 (highest priority).
  await store.recordJiraBlocker('DEP-1', 'done', 'jira-webhook', new Date('2026-12-20T10:07:30.000Z'));
  const pass3 = await store.leaseEligible({ now: new Date('2026-12-20T10:08:00.000Z') });
  assert.deepEqual(pass3.map((t) => t.jiraKey), ['GAMMA-1']);
});

test('post-plan file/module exclusion serializes overlapping writes while unrelated work progresses', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const { enqueueJiraRun } = await import('../dist/jira-scheduler-intake.js');

  const now = new Date('2026-12-20T10:00:00.000Z');
  const store = inMemoryTaskSchedulerStore({ clock: () => now });
  await store.configureLimit({ scope: 'global', limit: 3, actor: 'ops' });
  await store.configureLimit({ scope: 'project', limit: 1, actor: 'ops' });

  await enqueueJiraRun(store, { jiraKey: 'ALPHA-1', run: 1, projectKey: 'ALPHA', priority: 'high', readyAt: '2026-12-20T09:50:00.000Z' });
  await enqueueJiraRun(store, { jiraKey: 'BETA-1', run: 1, projectKey: 'BETA', priority: 'high', readyAt: '2026-12-20T09:51:00.000Z' });
  await enqueueJiraRun(store, { jiraKey: 'GAMMA-1', run: 1, projectKey: 'GAMMA', priority: 'high', readyAt: '2026-12-20T09:52:00.000Z' });

  const leased = await store.leaseEligible({ now });
  assert.deepEqual(leased.map((t) => t.jiraKey), ['ALPHA-1', 'BETA-1', 'GAMMA-1']);
  for (const task of leased) {
    assert.equal(await store.markStarted(task, task.leaseToken, `exec-${task.jiraKey}`), true);
  }

  const [alpha, beta, gamma] = leased;
  // ALPHA-1 plans writes to src/payments/ledger.ts and claims the module.
  const alphaClaim = await store.claimPlanFiles(alpha, alpha.leaseToken, {
    plannedFiles: ['src/payments/ledger.ts'],
    planRevision: 'sha-alpha',
  });
  assert.equal(alphaClaim.acquired, true);
  assert.deepEqual(alphaClaim.modules, ['src/payments']);

  // BETA-1 plans overlapping writes in src/payments/v2/refund.ts -> serialized (must wait).
  const betaConflict = await store.claimPlanFiles(beta, beta.leaseToken, {
    plannedFiles: ['src/payments/v2/refund.ts'],
    planRevision: 'sha-beta',
  });
  assert.equal(betaConflict.acquired, false);
  assert.deepEqual(betaConflict.conflictingTasks, ['ALPHA-1/1']);
  assert.deepEqual(betaConflict.conflictingModules, ['src/payments']);

  // GAMMA-1 plans unrelated writes in src/reporting/summary.ts -> progresses immediately!
  const gammaClaim = await store.claimPlanFiles(gamma, gamma.leaseToken, {
    plannedFiles: ['src/reporting/summary.ts'],
    planRevision: 'sha-gamma',
  });
  assert.equal(gammaClaim.acquired, true);
  assert.deepEqual(gammaClaim.modules, ['src/reporting']);

  // Re-claiming identically for ALPHA-1 is idempotent (activity retry safe).
  const alphaRetry = await store.claimPlanFiles(alpha, alpha.leaseToken, {
    plannedFiles: ['src/payments/ledger.ts'],
    planRevision: 'sha-alpha',
  });
  assert.equal(alphaRetry.acquired, true);

  // Once ALPHA-1 finishes and releases capacity, BETA-1 acquires its post-plan claim.
  await store.finishLease(alpha, alpha.leaseToken, 'completed');
  const betaAcquired = await store.claimPlanFiles(beta, beta.leaseToken, {
    plannedFiles: ['src/payments/v2/refund.ts'],
    planRevision: 'sha-beta',
  });
  assert.equal(betaAcquired.acquired, true);
  assert.deepEqual(betaAcquired.modules, ['src/payments/v2']);
});

test('pre-Ready JiraIntakeNotAdmitted failure requeues when a later Ready delivery arrives', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const { enqueueJiraRun } = await import('../dist/jira-scheduler-intake.js');

  const store = inMemoryTaskSchedulerStore({ clock: () => new Date('2026-12-20T10:00:00.000Z') });
  const first = await enqueueJiraRun(store, {
    jiraKey: 'ALPHA-9',
    run: 1,
    projectKey: 'ALPHA',
    priority: 'medium',
    readyAt: '2026-12-20T09:50:00.000Z',
  });
  assert.equal(first.created, true);
  await store.updatePlan(
    { jiraKey: 'ALPHA-9', run: 1 },
    { plannedFiles: ['src/payments/ledger.ts'], planRevision: 'preplan-1' },
  );
  const [leased] = await store.leaseEligible({ now: new Date('2026-12-20T10:01:00.000Z') });
  await store.markStarted(leased, leased.leaseToken, 'exec-pre-ready');
  await store.finishLease(leased, leased.leaseToken, 'failed', 'JiraIntakeNotAdmitted');

  const afterFail = await store.readTask({ jiraKey: 'ALPHA-9', run: 1 });
  assert.equal(afterFail.status, 'failed');

  // Later Ready delivery re-enqueues the same Run and preserves its saved file reservation.
  const second = await enqueueJiraRun(store, {
    jiraKey: 'ALPHA-9',
    run: 1,
    projectKey: 'ALPHA',
    priority: 'high',
    readyAt: '2026-12-20T10:02:00.000Z',
  });
  assert.equal(second.created, false);
  assert.equal(second.task.status, 'queued');
  assert.equal(second.task.priority, 'high');
  assert.deepEqual(second.task.plannedFiles, ['src/payments/ledger.ts']);
  assert.equal(second.task.planRevision, 'preplan-1');
  const leasedAgain = await store.leaseEligible({ now: new Date('2026-12-20T10:03:00.000Z') });
  assert.deepEqual(leasedAgain.map((t) => t.jiraKey), ['ALPHA-9']);
});

test('Jira erwin:cancel on a queued Run cancels the scheduler entry so it never dispatches', async () => {
  const { WorkflowNotFoundError } = await import('@temporalio/client');
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const { enqueueJiraRun } = await import('../dist/jira-scheduler-intake.js');
  const { createRunRecoveryController } = await import('../dist/run-recovery-api.js');

  const store = inMemoryTaskSchedulerStore({ clock: () => new Date('2026-12-20T10:00:00.000Z') });
  await enqueueJiraRun(store, {
    jiraKey: 'ALPHA-12',
    run: 1,
    projectKey: 'ALPHA',
    priority: 'high',
    readyAt: '2026-12-20T09:50:00.000Z',
  });

  const fakePool = {
    async query(sql, params) {
      if (typeof sql === 'string' && sql.includes('INSERT INTO run_recovery_commands')) {
        return {
          rows: [{
            command_id: params[0],
            jira_key: params[1],
            run: params[2],
            checkpoint_id: params[3],
            command: params[4],
            actor: params[5],
            channel: params[6],
            outcome: params[7],
            detail: params[8],
            budget_decision_id: params[9] ?? null,
            created_at: new Date('2026-12-20T10:01:00.000Z'),
          }],
        };
      }
      return { rows: [] };
    },
  };
  const fakeClient = {
    workflow: {
      getHandle(workflowId) {
        return {
          async executeUpdate() { throw new WorkflowNotFoundError('not started', workflowId); },
          async describe() { throw new WorkflowNotFoundError('not started', workflowId); },
          async cancel() { throw new WorkflowNotFoundError('not started', workflowId); },
        };
      },
    },
  };
  const fakeCancellationStore = {
    async requestCancellation() {},
  };

  const controller = createRunRecoveryController({
    pool: fakePool,
    client: fakeClient,
    cancellationStore: fakeCancellationStore,
    taskSchedulerStore: store,
    jiraSupervisors: ['supervisor@example.com'],
    requireJiraSupervisor: true,
  });

  await controller.handleJiraEdit({
    jiraKey: 'ALPHA-12',
    run: 1,
    occurredAt: '2026-12-20T10:01:00.000Z',
    descriptionChanged: null,
    cancelled: null,
    reopened: null,
    recoveryCommand: {
      command: 'cancel',
      commandId: 'jira-cmd-1',
      actor: 'supervisor@example.com',
    },
  });

  const cancelled = await store.readTask({ jiraKey: 'ALPHA-12', run: 1 });
  assert.equal(cancelled.status, 'cancelled');
  const leased = await store.leaseEligible({ now: new Date('2026-12-20T10:02:00.000Z') });
  assert.deepEqual(leased, []);
});

test('queued Jira tasks refresh priority and blocker edits before dispatch', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const { enqueueJiraRun } = await import('../dist/jira-scheduler-intake.js');

  const store = inMemoryTaskSchedulerStore({ clock: () => new Date('2026-12-20T10:00:00.000Z') });
  await store.configureLimit({ scope: 'global', limit: 1, actor: 'ops' });

  await enqueueJiraRun(store, {
    jiraKey: 'ALPHA-1', run: 1, projectKey: 'ALPHA', priority: 'medium', readyAt: '2026-12-20T09:40:00.000Z', blockedBy: [],
  });
  await enqueueJiraRun(store, {
    jiraKey: 'ALPHA-2', run: 1, projectKey: 'ALPHA', priority: 'low', readyAt: '2026-12-20T09:50:00.000Z', blockedBy: [],
  });

  // Add a blocker to ALPHA-1 and bump ALPHA-2 priority to highest.
  const blocked = await enqueueJiraRun(store, {
    jiraKey: 'ALPHA-1',
    run: 1,
    projectKey: 'ALPHA',
    priority: 'medium',
    readyAt: '2026-12-20T10:00:00.000Z',
    blockedBy: ['DEP-9'],
    blockerStatuses: [{ jiraKey: 'DEP-9', status: 'in-progress' }],
  });
  assert.deepEqual(blocked.task.blockedBy, ['DEP-9']);
  const raised = await enqueueJiraRun(store, {
    jiraKey: 'ALPHA-2', run: 1, projectKey: 'ALPHA', priority: 'highest', readyAt: '2026-12-20T10:00:00.000Z', blockedBy: [],
  });
  assert.equal(raised.task.priority, 'highest');

  // ALPHA-2 leases because ALPHA-1 is now blocked and ALPHA-2 has highest priority.
  const [first] = await store.leaseEligible({ now: new Date('2026-12-20T10:01:00.000Z') });
  assert.equal(first.jiraKey, 'ALPHA-2');
  await store.finishLease(first, first.leaseToken, 'completed');

  // ALPHA-1 remains held while DEP-9 is still in blockedBy.
  assert.deepEqual(await store.leaseEligible({ now: new Date('2026-12-20T10:02:00.000Z') }), []);

  // Removing the blocker link from ALPHA-1 unblocks it immediately.
  const unblocked = await enqueueJiraRun(store, {
    jiraKey: 'ALPHA-1', run: 1, projectKey: 'ALPHA', priority: 'medium', readyAt: '2026-12-20T10:02:00.000Z', blockedBy: [],
  });
  assert.deepEqual(unblocked.task.blockedBy, []);
  const [second] = await store.leaseEligible({ now: new Date('2026-12-20T10:03:00.000Z') });
  assert.equal(second.jiraKey, 'ALPHA-1');
});

test('stale reconciliation blocker snapshot does not overwrite a newer webhook reopening the blocker', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const { enqueueJiraRun } = await import('../dist/jira-scheduler-intake.js');
  const { createJiraReconciliationActivities } = await import('../dist/jira-reconciliation-activities.js');

  const store = inMemoryTaskSchedulerStore({ clock: () => new Date('2026-12-20T10:05:00.000Z') });
  await enqueueJiraRun(store, {
    jiraKey: 'ALPHA-1',
    run: 1,
    projectKey: 'ALPHA',
    priority: 'high',
    readyAt: '2026-12-20T09:50:00.000Z',
    blockedBy: ['DEP-1'],
  });

  // Newer webhook reopens DEP-1 to in-progress at 10:01:00Z.
  await store.recordJiraBlocker('DEP-1', 'in-progress', 'jira-webhook', new Date('2026-12-20T10:01:00.000Z'));

  // Reconciliation returns a stale snapshot of DEP-1 whose updated timestamp was 10:00:00Z (Done).
  const reconcileActivities = createJiraReconciliationActivities({
    store: {
      async startRun() { return 'rec-stale-1'; },
      async finishRun() {},
      async listManagedProjects() {
        return [{ projectKey: 'ALPHA', baseUrl: 'https://jira.example.test', ready: true }];
      },
      async readRunDbState() {
        return {
          admittedExecutionId: null, cancelledInDb: false, killSwitchActive: false, currentStep: null,
          openRecoveryCheckpointKind: null, awaitingHuman: false, closedMerged: false, intakeOnly: false,
          lastKnownDescriptionSha256: null,
        };
      },
      async recordAction() {},
      async registerLeadDispatch() {},
      async recordCorrection() {},
      async previewRepair() { return null; },
      async settleRepair() {},
    },
    temporal: {
      workflow: {
        getHandle() { return { async describe() { throw new Error('Workflow not found'); } }; },
        async signalWithStart() {},
      },
    },
    schedulerStore: store,
    config: {
      runField: 'customfield_10010',
      stepField: 'customfield_10011',
      temporalUi: 'http://temporal-ui.example.test',
      authorization: 'Basic dGVzdDp0ZXN0',
    },
    send: async () => new Response(JSON.stringify({
      isLast: true,
      issues: [{
        key: 'DEP-1',
        fields: {
          project: { key: 'ALPHA' },
          status: { name: 'Done', statusCategory: { key: 'done' } },
          labels: [],
          description: '',
          priority: { name: 'High' },
          issuelinks: [],
          created: '2026-12-20T09:00:00.000Z',
          updated: '2026-12-20T10:00:00.000Z',
        },
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });

  await reconcileActivities.reconcileJiraWithTemporal({ trigger: 'scheduled-15m' });

  // ALPHA-1 must STILL be blocked because the 10:01Z webhook is newer than the 10:00Z snapshot.
  const leased = await store.leaseEligible({ now: new Date('2026-12-20T10:06:00.000Z') });
  assert.deepEqual(leased, []);
});

test('pre-planned Jira runs sharing a file serialize at lease time even when module limit is two', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');

  const store = inMemoryTaskSchedulerStore({ clock: () => new Date('2026-12-20T10:00:00.000Z') });
  await store.configureLimit({ scope: 'global', limit: 3, actor: 'ops' });
  await store.configureLimit({ scope: 'project', key: 'ALPHA', limit: 3, actor: 'ops' });
  await store.configureLimit({ scope: 'module', key: 'src/payments', limit: 2, actor: 'ops' });

  await store.enqueue({
    jiraKey: 'ALPHA-1',
    run: 1,
    projectKey: 'ALPHA',
    priority: 'high',
    readyAt: '2026-12-20T09:40:00.000Z',
    plannedFiles: ['src/payments/ledger.ts'],
    payload: { dispatch: { type: 'jira', input: { jiraKey: 'ALPHA-1', run: 1 } } },
  });
  await store.enqueue({
    jiraKey: 'ALPHA-2',
    run: 1,
    projectKey: 'ALPHA',
    priority: 'high',
    readyAt: '2026-12-20T09:45:00.000Z',
    plannedFiles: ['src/payments/ledger.ts'],
    payload: { dispatch: { type: 'jira', input: { jiraKey: 'ALPHA-2', run: 1 } } },
  });
  await store.enqueue({
    jiraKey: 'ALPHA-3',
    run: 1,
    projectKey: 'ALPHA',
    priority: 'medium',
    readyAt: '2026-12-20T09:50:00.000Z',
    plannedFiles: ['src/payments/refund.ts'],
    payload: { dispatch: { type: 'jira', input: { jiraKey: 'ALPHA-3', run: 1 } } },
  });

  // ALPHA-1 and ALPHA-3 (distinct files in src/payments) lease together; ALPHA-2 (same file as ALPHA-1) waits.
  const leased = await store.leaseEligible({ now: new Date('2026-12-20T10:01:00.000Z') });
  assert.deepEqual(leased.map((t) => t.jiraKey), ['ALPHA-1', 'ALPHA-3']);
  await store.markStarted(leased[1], leased[1].leaseToken, 'exec-alpha-3', new Date('2026-12-20T10:01:05.000Z'));

  // ALPHA-1 can immediately claim its planned file with zero deadlock.
  const claim1 = await store.claimPlanFiles(leased[0], leased[0].leaseToken, {
    plannedFiles: ['src/payments/ledger.ts'],
    planRevision: 'rev-1',
  });
  assert.equal(claim1.acquired, true);

  await store.finishLease(leased[0], leased[0].leaseToken, 'completed');
  const next = await store.leaseEligible({ now: new Date('2026-12-20T10:02:00.000Z') });
  assert.deepEqual(next.map((t) => t.jiraKey), ['ALPHA-2']);
});

test('scheduler retries dispatch instead of binding a new lease to a still-closing Jira Lead execution', async () => {
  const { WorkflowExecutionAlreadyStartedError } = await import('@temporalio/client');
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const { evaluateSchedulerTasks } = await import('../dist/task-scheduler-api.js');
  const { createTaskSchedulerDispatcher } = await import('../dist/task-scheduler-dispatch.js');
  const { enqueueJiraRun } = await import('../dist/jira-scheduler-intake.js');

  const now = new Date('2026-12-20T10:00:00.000Z');
  const store = inMemoryTaskSchedulerStore({ clock: () => now });
  await enqueueJiraRun(store, {
    jiraKey: 'ALPHA-55',
    run: 1,
    projectKey: 'ALPHA',
    priority: 'high',
    readyAt: '2026-12-20T09:50:00.000Z',
  });

  let previousClosing = true;
  const startedRuns = [];
  const temporal = {
    workflow: {
      async start(name, options) {
        if (previousClosing) {
          throw new WorkflowExecutionAlreadyStartedError('already running', options.workflowId, name);
        }
        startedRuns.push(options);
        return { firstExecutionRunId: 'exec-fresh-2', async cancel() {} };
      },
      getHandle() {
        return {
          async describe() {
            return {
              runId: 'exec-closing-1',
              status: { name: 'RUNNING' },
              memo: { schedulerLeaseToken: 'stale-previous-lease' },
            };
          },
          async cancel() {},
        };
      },
    },
  };
  const cancellationStore = {
    async readCancellation() { return null; },
    async unrecoveredKillSwitchForTask() { return false; },
    async registerLeadDispatch() {},
    async attachCancellationExecution() {},
    async deleteLeadDispatch() {},
  };
  const dispatcher = createTaskSchedulerDispatcher({ temporal, cancellationStore });

  // First evaluation sees the previous execution still closing -> aborts lease back to queued.
  const first = await evaluateSchedulerTasks(store, dispatcher, { now });
  assert.equal(first.started.length, 0);
  assert.equal(first.dispatchErrors.length, 1);
  assert.equal((await store.readTask({ jiraKey: 'ALPHA-55', run: 1 })).status, 'queued');

  // Once the previous execution finishes closing, the next evaluation starts the fresh execution.
  previousClosing = false;
  const second = await evaluateSchedulerTasks(store, dispatcher, { now });
  assert.equal(second.started.length, 1);
  assert.equal(second.started[0].executionId, 'exec-fresh-2');
  assert.equal(startedRuns.length, 1);
});

test('claimPlanFiles releases stale pre-plan reservation on conflict to prevent A-B/B-A planning deadlocks', async () => {
  const { inMemoryTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');

  const store = inMemoryTaskSchedulerStore({ clock: () => new Date('2026-12-20T10:00:00.000Z') });
  await store.configureLimit({ scope: 'global', limit: 2, actor: 'ops' });
  await store.configureLimit({ scope: 'project', limit: 2, actor: 'ops' });

  await store.enqueue({
    jiraKey: 'ALPHA-1',
    run: 1,
    projectKey: 'ALPHA',
    priority: 'high',
    readyAt: '2026-12-20T09:40:00.000Z',
    plannedFiles: ['src/alpha/a.ts'],
    payload: { dispatch: { type: 'jira', input: { jiraKey: 'ALPHA-1', run: 1 } } },
  });
  await store.enqueue({
    jiraKey: 'BETA-1',
    run: 1,
    projectKey: 'BETA',
    priority: 'high',
    readyAt: '2026-12-20T09:45:00.000Z',
    plannedFiles: ['src/beta/b.ts'],
    payload: { dispatch: { type: 'jira', input: { jiraKey: 'BETA-1', run: 1 } } },
  });

  const leased = await store.leaseEligible({ now: new Date('2026-12-20T10:01:00.000Z') });
  assert.equal(leased.length, 2);
  const [alpha, beta] = leased;

  // ALPHA-1 now plans to touch both src/alpha/a.ts and src/beta/b.ts -> blocked by BETA-1, releases stale src/alpha/a.ts.
  const alphaAttempt = await store.claimPlanFiles(alpha, alpha.leaseToken, {
    plannedFiles: ['src/alpha/a.ts', 'src/beta/b.ts'],
    planRevision: 'plan-alpha-2',
  });
  assert.equal(alphaAttempt.acquired, false);
  assert.deepEqual((await store.readTask(alpha)).plannedFiles, []);

  // BETA-1 plans to touch both src/beta/b.ts and src/alpha/a.ts -> succeeds immediately without deadlock!
  const betaClaim = await store.claimPlanFiles(beta, beta.leaseToken, {
    plannedFiles: ['src/beta/b.ts', 'src/alpha/a.ts'],
    planRevision: 'plan-beta-2',
  });
  assert.equal(betaClaim.acquired, true);

  // After BETA-1 finishes, ALPHA-1 acquires its full plan.
  await store.finishLease(beta, beta.leaseToken, 'completed');
  const alphaAcquired = await store.claimPlanFiles(alpha, alpha.leaseToken, {
    plannedFiles: ['src/alpha/a.ts', 'src/beta/b.ts'],
    planRevision: 'plan-alpha-2',
  });
  assert.equal(alphaAcquired.acquired, true);
});
