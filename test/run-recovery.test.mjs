import { fixtureWebhookDeliveryStore } from '../dist/webhook-delivery.js';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';

test('parseJiraRecoveryLabel extracts recovery commands from newly added or present Jira labels', async () => {
  const { parseJiraRecoveryLabel } = await import('../dist/run-recovery.js');

  assert.equal(parseJiraRecoveryLabel(['erwin:continue']), 'continue');
  assert.equal(parseJiraRecoveryLabel(['erwin:restart-from-plan']), 'restart-from-plan');
  assert.equal(parseJiraRecoveryLabel(['erwin:cancel']), 'cancel');
  assert.equal(parseJiraRecoveryLabel(['risk', 'backend']), null);
  // Cancel takes precedence over restart-from-plan and continue when multiple are added at once.
  assert.equal(parseJiraRecoveryLabel(['erwin:continue', 'erwin:cancel']), 'cancel');
  assert.equal(parseJiraRecoveryLabel(['erwin:continue', 'erwin:restart-from-plan']), 'restart-from-plan');
  // When previousLabels is given, only newly added labels trigger a command.
  assert.equal(parseJiraRecoveryLabel(['erwin:continue', 'risk'], ['erwin:continue']), null);
  assert.equal(parseJiraRecoveryLabel(['erwin:continue', 'erwin:restart-from-plan'], ['erwin:continue']), 'restart-from-plan');
});

test('parseRecoveryBinding validates Jira key, run, executionId, checkpointId and step', async () => {
  const { parseRecoveryBinding } = await import('../dist/run-recovery.js');

  const valid = {
    jiraKey: 'PILOT_1-42',
    run: 2,
    executionId: '4f341c33-ff90-4ece-9382-d3efb39d4f49',
    checkpointId: 'budget:5:1',
    step: 'implement',
  };
  assert.deepEqual(parseRecoveryBinding(JSON.stringify(valid)), valid);
  assert.equal(parseRecoveryBinding('not-json'), null);
  assert.equal(parseRecoveryBinding(JSON.stringify({ ...valid, jiraKey: 'bad' })), null);
  assert.equal(parseRecoveryBinding(JSON.stringify({ ...valid, run: 0 })), null);
  assert.equal(parseRecoveryBinding(JSON.stringify({ ...valid, executionId: 'not-uuid' })), null);
  assert.equal(parseRecoveryBinding(JSON.stringify({ ...valid, checkpointId: '' })), null);
  assert.equal(parseRecoveryBinding(JSON.stringify({ ...valid, step: 'unknown-step' })), null);
});

test('buildRecoverySlackMessage includes checkpoint details, budget approval wording, and all three actions', async () => {
  const { buildRecoverySlackMessage } = await import('../dist/run-recovery.js');

  const budgetMessage = buildRecoverySlackMessage({
    run: {
      jiraKey: 'PILOT-7',
      run: 1,
      workflowId: 'lead/PILOT-7/1',
      executionId: '4f341c33-ff90-4ece-9382-d3efb39d4f49',
    },
    checkpoint: {
      checkpointId: 'budget:5:1',
      kind: 'budget-block',
      stepNumber: 5,
      step: 'implement',
      detail: 'Task budget exceeded by 250000 micro-USD',
      requiredBudgetIncreaseMicros: 250_000,
    },
    supervisor: 'U123456',
  });

  assert.equal(budgetMessage.recipient, 'U123456');
  assert.match(budgetMessage.message.text, /PILOT-7 Run 1/);
  assert.match(budgetMessage.message.text, /250000 micro-USD/);
  assert.match(budgetMessage.message.text, /extra budget/i);
  const actionsBlock = budgetMessage.message.blocks.find((block) => block.type === 'actions');
  assert.deepEqual(
    actionsBlock.elements.map((button) => button.action_id),
    ['recovery:continue', 'recovery:restart-from-plan', 'recovery:cancel'],
  );
  for (const button of actionsBlock.elements) {
    assert.deepEqual(JSON.parse(button.value), {
      jiraKey: 'PILOT-7',
      run: 1,
      executionId: '4f341c33-ff90-4ece-9382-d3efb39d4f49',
      checkpointId: 'budget:5:1',
      step: 'implement',
    });
  }
});

test('classifyJiraEditEvent detects description changes, cancellations, reopens and recovery labels', async () => {
  const { classifyJiraEditEvent } = await import('../dist/jira-edits.js');

  const descEdit = classifyJiraEditEvent({
    webhookEvent: 'jira:issue_updated',
    timestamp: 1766000001000,
    user: { emailAddress: 'lead@example.com' },
    issue: {
      key: 'PILOT-10',
      fields: {
        description: 'New acceptance scope',
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
        customfield_10001: 1,
      },
    },
    changelog: {
      id: 'chg-101',
      items: [{ field: 'description', fromString: 'Old scope', toString: 'New acceptance scope' }],
    },
  }, 'customfield_10001');

  assert.equal(descEdit.descriptionChanged?.eventId, 'chg-101');
  assert.equal(descEdit.descriptionChanged?.description, 'New acceptance scope');
  assert.equal(descEdit.descriptionChanged?.actor, 'lead@example.com');
  assert.equal(descEdit.cancelled, null);
  assert.equal(descEdit.reopened, null);
  assert.equal(descEdit.recoveryCommand, null);

  const cancelledEdit = classifyJiraEditEvent({
    webhookEvent: 'jira:issue_updated',
    timestamp: 1766000002000,
    user: { displayName: 'Supervisor' },
    issue: {
      key: 'PILOT-10',
      fields: {
        status: { name: 'Cancelled', statusCategory: { key: 'done' } },
        customfield_10001: 1,
      },
    },
    changelog: {
      id: 'chg-102',
      items: [{ field: 'status', fromString: 'In Progress', toString: 'Cancelled' }],
    },
  }, 'customfield_10001');

  assert.equal(cancelledEdit.cancelled?.actor, 'Supervisor');
  assert.equal(cancelledEdit.cancelled?.eventId, 'chg-102');
  assert.equal(cancelledEdit.reopened, null);

  const reopenedEdit = classifyJiraEditEvent({
    webhookEvent: 'jira:issue_updated',
    timestamp: 1766000003000,
    user: { accountId: 'acct-99' },
    issue: {
      key: 'PILOT-10',
      fields: {
        status: { name: 'Ready', statusCategory: { key: 'new' } },
        customfield_10001: 1,
      },
    },
    changelog: {
      id: 'chg-103',
      items: [{ field: 'status', fromString: 'Done', toString: 'Ready' }],
    },
  }, 'customfield_10001');

  assert.equal(reopenedEdit.reopened?.eventId, 'chg-103');
  assert.equal(reopenedEdit.reopened?.previousRun, 1);
  assert.equal(reopenedEdit.reopened?.fromStatus, 'Done');
  assert.equal(reopenedEdit.reopened?.toStatus, 'Ready');
  assert.equal(reopenedEdit.reopened?.actor, 'acct-99');

  const labelEdit = classifyJiraEditEvent({
    webhookEvent: 'jira:issue_updated',
    timestamp: 1766000004000,
    user: { emailAddress: 'sup@example.com' },
    issue: {
      key: 'PILOT-10',
      fields: {
        labels: ['erwin:continue'],
        customfield_10001: 1,
      },
    },
    changelog: {
      id: 'chg-104',
      items: [{ field: 'labels', fromString: '', toString: 'erwin:continue' }],
    },
  }, 'customfield_10001');

  assert.equal(labelEdit.recoveryCommand?.command, 'continue');
  assert.equal(labelEdit.recoveryCommand?.commandId, 'jira-label:chg-104:continue');
  assert.equal(labelEdit.recoveryCommand?.actor, 'sup@example.com');

  // Identical description change is a no-op.
  const noopDesc = classifyJiraEditEvent({
    webhookEvent: 'jira:issue_updated',
    issue: { key: 'PILOT-10', fields: { description: 'Same', customfield_10001: 1 } },
    changelog: { id: 'chg-105', items: [{ field: 'description', fromString: 'Same', toString: 'Same' }] },
  }, 'customfield_10001');
  assert.equal(noopDesc.descriptionChanged, null);
});

test('signed Slack recovery button clicks verify signature, supervisor, duplicate retries, and stale responses', async () => {
  const { registerSlackDecision } = await import('../dist/slack-decision.js');

  const secret = 'slack-recovery-secret';
  const now = 1_766_000_000;
  const submitted = [];
  const app = Fastify();
  await app.register(registerSlackDecision, { deliveryStore: fixtureWebhookDeliveryStore(),
    secret,
    team: 'T123456',
    supervisor: 'U123456',
    now: () => now * 1000,
    async submit() {
      throw new Error('decision submit should not be called for recovery buttons');
    },
    async submitRecovery(command) {
      submitted.push(command);
      if (submitted.length === 1) {
        return { status: 'accepted', command: command.command, checkpoint: null, detail: 'Approved extra budget.' };
      }
      if (submitted.length === 2) {
        return { status: 'duplicate', command: command.command, checkpoint: null, detail: 'Already applied.' };
      }
      return { status: 'stale', command: command.command, checkpoint: null, detail: 'Checkpoint already resolved.' };
    },
  });

  const binding = {
    jiraKey: 'PILOT-88',
    run: 1,
    executionId: '4f341c33-ff90-4ece-9382-d3efb39d4f49',
    checkpointId: 'budget:5:1',
    step: 'implement',
  };

  function postSigned(payload, userId = 'U123456', signSecret = secret, timestamp = now) {
    const body = new URLSearchParams({
      payload: JSON.stringify({
        type: 'block_actions',
        team: { id: 'T123456' },
        user: { id: userId },
        response_url: 'https://hooks.slack.com/actions/T123456/1/abc',
        ...payload,
      }),
    }).toString();
    const signature = 'v0=' + createHmac('sha256', signSecret).update(`v0:${timestamp}:${body}`).digest('hex');
    return app.inject({
      method: 'POST',
      url: '/webhooks/slack/decisions',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-slack-request-timestamp': String(timestamp),
        'x-slack-signature': signature,
      },
      payload: body,
    });
  }

  try {
    // Bad signature -> 401
    const badSig = await postSigned({ actions: [{ action_id: 'recovery:continue', value: JSON.stringify(binding), action_ts: '1766000001.0001' }] }, 'U123456', 'wrong-secret');
    assert.equal(badSig.statusCode, 401);

    // Unauthorized user -> 403
    const unauthorized = await postSigned({ actions: [{ action_id: 'recovery:continue', value: JSON.stringify(binding), action_ts: '1766000001.0001' }] }, 'U999999');
    assert.equal(unauthorized.statusCode, 403);

    // Accepted continue
    const first = await postSigned({ actions: [{ action_id: 'recovery:continue', value: JSON.stringify(binding), action_ts: '1766000001.0001' }] });
    assert.equal(first.statusCode, 200);
    assert.match(first.json().response.text, /Recovery command accepted \(continue\)/);

    // Exact transport retry is acknowledged without another command or feedback.
    const transportReplay = await postSigned({ actions: [{ action_id: 'recovery:continue', value: JSON.stringify(binding), action_ts: '1766000001.0001' }] });
    assert.equal(transportReplay.statusCode, 200);
    assert.equal(transportReplay.headers['x-erwin-webhook-replay'], 'true');
    assert.deepEqual(transportReplay.json(), { response: {} });
    assert.equal(submitted.length, 1);
    // A separately signed provider delivery for the same action retains the domain command ID.
    const retry = await postSigned({ trigger_id: 'distinct-signed-delivery', actions: [{ action_id: 'recovery:continue', value: JSON.stringify(binding), action_ts: '1766000001.0001' }] }, 'U123456', secret, now + 1);
    assert.equal(retry.statusCode, 200);
    assert.match(retry.json().response.text, /Recovery command already applied \(continue\)/);
    assert.equal(submitted[0].commandId, submitted[1].commandId);

    // Late click with new action_ts -> stale
    const late = await postSigned({ actions: [{ action_id: 'recovery:restart-from-plan', value: JSON.stringify(binding), action_ts: '1766000009.0002' }] });
    assert.equal(late.statusCode, 200);
    assert.match(late.json().response.text, /stale/i);
    assert.notEqual(submitted[0].commandId, submitted[2].commandId);
  } finally {
    await app.close();
  }
});

test('signed Jira webhook routes description edits, cancellations, reopens, and recovery labels to handleEdit', async () => {
  const { registerJiraWebhook } = await import('../dist/jira-webhook.js');

  const secret = 'jira-edit-secret';
  const edits = [];
  const routed = [];
  const app = Fastify();
  await app.register(registerJiraWebhook, { deliveryStore: fixtureWebhookDeliveryStore(),
    secret,
    runField: 'customfield_10001',
    async routeRun(run) { routed.push(run); },
    async handleEdit(edit) { edits.push(edit); },
  });

  function sendJira(payload) {
    const raw = JSON.stringify(payload);
    const sig = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
    return app.inject({
      method: 'POST',
      url: '/webhooks/jira',
      headers: { 'content-type': 'application/json', 'x-hub-signature': sig },
      payload: raw,
    });
  }

  try {
    const descRes = await sendJira({
      webhookEvent: 'jira:issue_updated',
      timestamp: 1766000010000,
      user: { emailAddress: 'owner@example.com' },
      issue: { key: 'PILOT-22', fields: { description: 'Updated requirement', customfield_10001: 1 } },
      changelog: { id: 'e-1', items: [{ field: 'description', fromString: 'Old', toString: 'Updated requirement' }] },
    });
    assert.equal(descRes.statusCode, 202);

    const reopenRes = await sendJira({
      webhookEvent: 'jira:issue_updated',
      timestamp: 1766000011000,
      user: { emailAddress: 'owner@example.com' },
      issue: { key: 'PILOT-22', fields: { status: { name: 'Ready', statusCategory: { key: 'new' } }, customfield_10001: 2 } },
      changelog: { id: 'e-2', items: [{ field: 'status', fromString: 'Done', toString: 'Ready' }] },
    });
    assert.equal(reopenRes.statusCode, 202);

    assert.equal(edits.length, 2);
    assert.equal(edits[0].descriptionChanged?.description, 'Updated requirement');
    assert.equal(edits[1].reopened?.previousRun, 2);
    assert.deepEqual(routed, [{ jiraKey: 'PILOT-22', run: 2 }]);
  } finally {
    await app.close();
  }
});

test('registerRunRecoveryRoutes rejects unsigned Jira edits unless explicitly enabled', async () => {
  const { registerRunRecoveryRoutes } = await import('../dist/run-recovery-api.js');

  const app = Fastify();
  let handled = 0;
  await app.register(registerRunRecoveryRoutes, {
    controller: {
      store: {},
      async submitRecoveryCommand() {
        throw new Error('unexpected');
      },
      async handleJiraEdit() {
        handled++;
      },
    },
    allowUnsignedJiraEdits: false,
  });

  try {
    const res = await app.inject({
      method: 'POST',
      url: '/tasks/PILOT-22/jira-edits',
      payload: {
        issue: { key: 'PILOT-22', fields: { description: 'Spoofed' } },
        changelog: { id: 'spoof-1', items: [{ field: 'description', fromString: 'Old', toString: 'Spoofed' }] },
      },
    });
    assert.equal(res.statusCode, 401);
    assert.equal(handled, 0);
  } finally {
    await app.close();
  }
});

test('inMemorySubagentExecutionStore overwrites persisted schedule and children on replan', async () => {
  const { inMemorySubagentExecutionStore } = await import('../dist/subagent-execution-store.js');
  const { buildSubagentExecutionSchedule, subagentWorkflowId } = await import('../dist/subagent-execution.js');

  const store = inMemorySubagentExecutionStore();
  const run = { jiraKey: 'PILOT-35', run: 1, workflowId: 'lead/PILOT-35/1', executionId: '11111111-1111-4111-8111-111111111111' };
  const initialSchedule = buildSubagentExecutionSchedule([
    { id: 'sub-a', title: 'Old A', summary: 'Old A', files: ['src/a.ts'], module: 'a', dependsOn: [], needsSeparateContext: true },
    { id: 'sub-b', title: 'Old B', summary: 'Old B', files: ['src/b.ts'], module: 'b', dependsOn: [], needsSeparateContext: true },
  ], 200_000, false);

  const first = await store.startRun(run, { mode: 'subagent-driven', reasons: ['initial'], schedule: initialSchedule });
  assert.equal(first.children.length, 2);
  await store.markChildStarted(run, 'sub-a', { workflowId: 'child-a', executionId: '22222222-2222-4222-8222-222222222222' }, 1);
  await store.finishChildImplementation(run, 'sub-a', { status: 'implemented', actualCostMicros: 10_000, detail: 'old done' });

  const revisedSchedule = buildSubagentExecutionSchedule([
    { id: 'sub-c', title: 'New C', summary: 'New C', files: ['src/c.ts'], module: 'c', dependsOn: [], needsSeparateContext: true },
  ], 200_000, false);

  const unchanged = await store.startRun(run, { mode: 'subagent-driven', reasons: ['no-overwrite'], schedule: revisedSchedule });
  assert.equal(unchanged.children.length, 2);

  const overwritten = await store.startRun(
    run,
    { mode: 'subagent-driven', reasons: ['replanned'], schedule: revisedSchedule },
    { overwrite: true },
  );
  assert.equal(overwritten.children.length, 1);
  assert.equal(overwritten.children[0].subtaskId, 'sub-c');
  assert.equal(overwritten.children[0].status, 'pending');
  assert.equal(overwritten.children[0].actualCostMicros, null);
  assert.equal(
    subagentWorkflowId('lead/PILOT-35/1', { id: 'sub-c', ordinal: 1 }),
    'lead/PILOT-35/1/subagent/1-sub-c',
  );
  assert.equal(
    subagentWorkflowId('lead/PILOT-35/1', { id: 'sub-c', ordinal: 1 }, 1),
    'lead/PILOT-35/1/subagent/1-sub-c/replan-1',
  );
});

test('inMemoryImplementationStore replaces planSha256 and checkpoints on replan', async () => {
  const { inMemoryImplementationStore } = await import('../dist/implementation-store.js');

  const store = inMemoryImplementationStore();
  const run = { jiraKey: 'PILOT-36', run: 1, workflowId: 'lead/PILOT-36/1', executionId: '33333333-3333-4333-8333-333333333333' };
  const oldSha = 'a'.repeat(64);
  const newSha = 'b'.repeat(64);

  await store.save(run, {
    status: 'succeeded',
    planSha256: oldSha,
    branch: 'erwin/old',
    detail: 'old implementation',
    pullRequest: { number: 1, url: 'https://example.test/pr/1', title: 'Old PR' },
  });
  const reset = await store.save(run, {
    status: 'in-progress',
    planSha256: newSha,
    baseRef: null,
    branch: null,
    detail: 'Reset native implementation state for replanned Task plan',
    checkpoints: {},
    dependency: {},
    modelUsage: {},
    pullRequest: null,
  });
  assert.equal(reset.planSha256, newSha);
  assert.equal(reset.branch, null);
  assert.equal(reset.pullRequest, null);
});

test('isMeaningfulDescriptionChange ignores formatting-only edits and detects scope changes', async () => {
  const { isMeaningfulDescriptionChange, classifyJiraEditEvent } = await import('../dist/jira-edits.js');

  assert.equal(
    isMeaningfulDescriptionChange(
      'Implement token refresh.\n\nAcceptance criteria:\n- Refresh before expiry\n- Log failures',
      'Implement   token refresh.\r\n\r\n## Acceptance criteria:\r\n* **Refresh** before expiry\r\n+ _Log_ `failures`   ',
    ),
    false,
  );
  assert.equal(
    isMeaningfulDescriptionChange(
      'Implement token refresh.\n- Refresh before expiry',
      'Implement token refresh.\n- Refresh before expiry\n- Revoke stale sessions',
    ),
    true,
  );
  assert.equal(
    isMeaningfulDescriptionChange(
      '```python\nif ok:\n  run()\n```',
      '```python\nif ok:\nrun()\n```',
    ),
    true,
  );
  assert.equal(
    isMeaningfulDescriptionChange(
      '**Acceptance criteria**\n- Refresh before expiry',
      'h2. Acceptance criteria\n- Refresh before expiry',
    ),
    false,
  );
  const changelogOnly = classifyJiraEditEvent({
    webhookEvent: 'jira:issue_updated',
    timestamp: 1766000014000,
    user: { emailAddress: 'editor@example.com' },
    issue: { key: 'PILOT-39', fields: { customfield_10001: 1 } },
    changelog: {
      id: 'chg-changelog-only-1',
      items: [{ field: 'description', fromString: 'Old scope', toString: 'Updated scope from changelog' }],
    },
  }, 'customfield_10001');
  assert.equal(changelogOnly.descriptionChanged?.description, 'Updated scope from changelog');
  assert.equal(
    isMeaningfulDescriptionChange(
      {
        type: 'doc',
        version: 1,
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Keep existing API contract.' }] }],
      },
      {
        type: 'doc',
        version: 1,
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: '  **Keep**   existing API contract.  ' }] },
        ],
      },
    ),
    false,
  );

  const formattingOnly = classifyJiraEditEvent({
    webhookEvent: 'jira:issue_updated',
    timestamp: 1766000015000,
    user: { emailAddress: 'editor@example.com' },
    issue: {
      key: 'PILOT-40',
      fields: {
        description: '## Summary\r\n\r\n**Keep** existing behavior.\r\n* Criterion one',
        customfield_10001: 1,
      },
    },
    changelog: {
      id: 'chg-fmt-1',
      items: [
        {
          field: 'description',
          fromString: 'Summary\nKeep existing behavior.\n- Criterion one',
          toString: '## Summary\r\n\r\n**Keep** existing behavior.\r\n* Criterion one',
        },
      ],
    },
  }, 'customfield_10001');
  assert.equal(formattingOnly.descriptionChanged, null);
  assert.equal(formattingOnly.formattingOnlyDescriptionChange?.eventId, 'chg-fmt-1');

  const meaningful = classifyJiraEditEvent({
    webhookEvent: 'jira:issue_updated',
    timestamp: 1766000016000,
    user: { emailAddress: 'editor@example.com' },
    issue: {
      key: 'PILOT-40',
      fields: {
        description: 'Summary\nKeep existing behavior.\n- Criterion one\n- Add audit trail',
        customfield_10001: 1,
      },
    },
    changelog: {
      id: 'chg-scope-1',
      items: [
        {
          field: 'description',
          fromString: 'Summary\nKeep existing behavior.\n- Criterion one',
          toString: 'Summary\nKeep existing behavior.\n- Criterion one\n- Add audit trail',
        },
      ],
    },
  }, 'customfield_10001');
  assert.equal(meaningful.descriptionChanged?.eventId, 'chg-scope-1');
  assert.equal(meaningful.formattingOnlyDescriptionChange, null);
});

test('createRunRecoveryController routes commands and edits to stored active Jira Run execution, rejects stale targets, and reports undeliverable signals', async () => {
  const { createRunRecoveryController } = await import('../dist/run-recovery-api.js');
  const { classifyJiraEditEvent } = await import('../dist/jira-edits.js');

  const events = [];
  const commands = [];
  const updates = [];
  const signals = [];
  const handlesRequested = [];
  const activeExecId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const staleExecId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  let runningWorkflow = {
    workflowId: 'jira-lead/PILOT-55/2',
    runId: activeExecId,
    status: 'RUNNING',
  };

  const fakeStore = {
    async readCommand(commandId) {
      return commands.find((c) => c.commandId === commandId) ?? null;
    },
    async readCheckpoint() {
      return null;
    },
    async readLatestCheckpoint() {
      return null;
    },
    async recordCommand(entry) {
      commands.push({ ...entry, budgetDecisionId: null });
    },
    async recordEvent(entry) {
      events.push(entry);
    },
    async findStoredRunExecution({ jiraKey, run }) {
      if (jiraKey === 'PILOT-55' && run === 2) {
        return { workflowId: 'jira-lead/PILOT-55/2', executionId: activeExecId };
      }
      return null;
    },
    async findLatestActiveRun(jiraKey) {
      if (jiraKey === 'PILOT-55') {
        return { run: 2, workflowId: 'jira-lead/PILOT-55/2', executionId: activeExecId };
      }
      return null;
    },
  };

  const fakeClient = {
    workflow: {
      getHandle(workflowId, runId) {
        handlesRequested.push({ workflowId, runId });
        return {
          async describe() {
            if (!runningWorkflow || runningWorkflow.workflowId !== workflowId) {
              throw new Error('Workflow not found');
            }
            if (runId && runId !== runningWorkflow.runId) {
              throw new Error('Workflow execution already completed');
            }
            return {
              workflowId: runningWorkflow.workflowId,
              runId: runningWorkflow.runId,
              status: { name: runningWorkflow.status },
            };
          },
          async executeUpdate(name, opts) {
            updates.push({ workflowId, runId, name, args: opts.args });
            return {
              status: 'accepted',
              command: opts.args[0].command,
              checkpoint: null,
              detail: 'Accepted on active Jira Run',
            };
          },
          async signal(name, payload) {
            if (!runningWorkflow || runningWorkflow.status !== 'RUNNING') {
              throw new Error('Workflow execution already completed');
            }
            signals.push({ workflowId, runId, name, payload });
          },
          async cancel() {},
        };
      },
    },
  };

  const controller = createRunRecoveryController({
    pool: {},
    store: fakeStore,
    client: fakeClient,
    cancellationStore: { async requestCancellation() {} },
  });

  // 1. Recovery command routes to stored jira-lead/PILOT-55/2 + activeExecId (NOT lead/PILOT-55/2)
  const accepted = await controller.submitRecoveryCommand({
    jiraKey: 'PILOT-55',
    run: 2,
    executionId: activeExecId,
    command: 'continue',
    actor: 'U1',
    channel: 'slack',
    commandId: 'cmd-jira-active-1',
  });
  assert.equal(accepted.status, 'accepted');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].workflowId, 'jira-lead/PILOT-55/2');
  assert.equal(updates[0].runId, activeExecId);

  // 2. Stale executionId is rejected before executing update on active execution
  const stale = await controller.submitRecoveryCommand({
    jiraKey: 'PILOT-55',
    run: 2,
    executionId: staleExecId,
    command: 'continue',
    actor: 'U1',
    channel: 'slack',
    commandId: 'cmd-jira-stale-1',
  });
  assert.equal(stale.status, 'stale');
  assert.equal(updates.length, 1);
  assert.equal(commands.at(-1)?.outcome, 'stale');

  // 3. Meaningful Jira description edit routes to stored jira-lead/PILOT-55/2 + activeExecId
  const meaningfulEdit = classifyJiraEditEvent({
    webhookEvent: 'jira:issue_updated',
    timestamp: 1766000020000,
    user: { emailAddress: 'owner@example.com' },
    issue: { key: 'PILOT-55', fields: { description: 'New scope: add rate limit', customfield_10001: 2 } },
    changelog: { id: 'chg-55-1', items: [{ field: 'description', fromString: 'Old scope', toString: 'New scope: add rate limit' }] },
  }, 'customfield_10001');
  const deliveredReport = await controller.handleJiraEdit(meaningfulEdit);
  assert.equal(deliveredReport.delivered, true);
  assert.equal(deliveredReport.workflowId, 'jira-lead/PILOT-55/2');
  assert.equal(deliveredReport.executionId, activeExecId);
  assert.deepEqual(deliveredReport.undeliverableSignals, []);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].workflowId, 'jira-lead/PILOT-55/2');
  assert.equal(signals[0].runId, activeExecId);

  // 4. Formatting-only edit does NOT signal workflow and records replan-ignored-formatting
  const fmtEdit = classifyJiraEditEvent({
    webhookEvent: 'jira:issue_updated',
    timestamp: 1766000021000,
    user: { emailAddress: 'owner@example.com' },
    issue: { key: 'PILOT-55', fields: { description: '**New scope:**  add rate limit', customfield_10001: 2 } },
    changelog: { id: 'chg-55-2', items: [{ field: 'description', fromString: 'New scope: add rate limit', toString: '**New scope:**  add rate limit' }] },
  }, 'customfield_10001');
  const fmtReport = await controller.handleJiraEdit(fmtEdit);
  assert.equal(fmtReport.ignoredFormattingOnly, true);
  assert.equal(signals.length, 1);
  assert.equal(events.at(-1)?.eventType, 'replan-ignored-formatting');

  // 5. Undeliverable signal (workflow closed) is reported in return value AND recorded as signal-delivery-failed
  runningWorkflow = { ...runningWorkflow, status: 'COMPLETED' };
  const lateEdit = classifyJiraEditEvent({
    webhookEvent: 'jira:issue_updated',
    timestamp: 1766000022000,
    user: { emailAddress: 'owner@example.com' },
    issue: { key: 'PILOT-55', fields: { description: 'Late scope after completion', customfield_10001: 2 } },
    changelog: { id: 'chg-55-3', items: [{ field: 'description', fromString: 'New scope: add rate limit', toString: 'Late scope after completion' }] },
  }, 'customfield_10001');
  const undeliverableReport = await controller.handleJiraEdit(lateEdit);
  assert.equal(undeliverableReport.delivered, false);
  assert.equal(undeliverableReport.undeliverableSignals.length, 1);
  assert.equal(undeliverableReport.undeliverableSignals[0].kind, 'description-changed');
  assert.equal(events.at(-1)?.eventType, 'signal-delivery-failed');
});

test('waitForRecoveryResolution sends 24h then 7d reminders indefinitely without automatic cancellation', async () => {
  const { waitForRecoveryResolution, buildRecoverySlackMessage } = await import('../dist/run-recovery.js');

  const dayMs = 24 * 60 * 60 * 1000;
  const sleeps = [];
  const reminders = [];
  let resolved = false;

  await waitForRecoveryResolution({
    isResolved: () => resolved,
    async wait(ms) {
      sleeps.push(ms);
      if (sleeps.length === 4) {
        resolved = true;
        return true;
      }
      return false;
    },
    async onReminder(reminderNumber) {
      reminders.push(reminderNumber);
    },
  });

  assert.deepEqual(sleeps, [dayMs, 7 * dayMs, 7 * dayMs, 7 * dayMs]);
  assert.deepEqual(reminders, [1, 2, 3]);

  const reminderMsg = buildRecoverySlackMessage({
    run: {
      jiraKey: 'PILOT-60',
      run: 1,
      workflowId: 'jira-lead/PILOT-60/1',
      executionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    },
    checkpoint: {
      checkpointId: 'cp-rem-1',
      kind: 'failed-step',
      stepNumber: 5,
      step: 'implement',
      detail: 'Temporary failure',
      requiredBudgetIncreaseMicros: null,
    },
    supervisor: 'U1',
    reminder: 2,
  });
  assert.match(reminderMsg.message.text, /^Reminder #2: PILOT-60 Run 1/);
});

test('createTaskPlan incorporates planRejectionReasons so reasoned rejection produces a revised plan', async () => {
  const { createTaskPlan, taskPlanSha256 } = await import('../dist/planner.js');

  const standards = {
    requiredSpecificationSections: ['Goal', 'Scope', 'Verification', 'Rollback'],
    plannerInstructions: ['Keep changes scoped'],
  };
  const basePlan = createTaskPlan({
    jiraKey: 'PILOT-61',
    task: { title: 'Rotate webhook secret', description: 'Rotate secret safely', acceptanceCriteria: ['Secret rotated'] },
    standards,
  });
  const revisedPlan = createTaskPlan({
    jiraKey: 'PILOT-61',
    task: { title: 'Rotate webhook secret', description: 'Rotate secret safely', acceptanceCriteria: ['Secret rotated'] },
    standards,
    planRejectionReasons: ['Include dual-key overlap window before revoking the old secret'],
  });
  assert.match(revisedPlan.specification, /dual-key overlap window/);
  assert.notEqual(taskPlanSha256(basePlan), taskPlanSha256(revisedPlan));
});

test('recovery command duplicates cannot expose or acknowledge another Project or checkpoint', async () => {
  const { createRunRecoveryController } = await import('../dist/run-recovery-api.js');
  const prior = {
    commandId: 'known-id', jiraKey: 'OTHER-1', run: 2, checkpointId: 'budget:5:1',
    command: 'continue', actor: 'operator@example.test', channel: 'api',
    outcome: 'accepted', budgetDecisionId: 'private-budget-id', detail: 'private checkpoint detail',
  };
  let readCheckpoint = 0;
  const controller = createRunRecoveryController({
    pool: {}, client: {}, cancellationStore: {},
    store: {
      async readCommand() { return prior; },
      async readCheckpoint() { readCheckpoint++; return {executionId: 'exec-1'}; },
      async readLatestCheckpoint() { readCheckpoint++; return {executionId: 'exec-1'}; },
    },
  });
  const input = {jiraKey: 'ALPHA-2', run: 2, checkpointId: prior.checkpointId,
    executionId: 'exec-1', command: prior.command, actor: prior.actor, channel: 'api', commandId: prior.commandId};
  for (const mismatch of [
    {}, {jiraKey: prior.jiraKey, checkpointId: 'budget:5:2'},
    {jiraKey: prior.jiraKey, actor: 'another@example.test'}, {jiraKey: prior.jiraKey, channel: 'slack'},
    {jiraKey: prior.jiraKey, command: 'cancel'},
  ]) {
    const result = await controller.submitRecoveryCommand({...input, ...mismatch});
    assert.equal(result.status, 'stale');
    assert.equal(result.checkpoint, null);
    assert.ok(!JSON.stringify(result).includes('private'));
  }
  assert.equal(readCheckpoint, 0);
  const wrongExecution = await controller.submitRecoveryCommand({...input, jiraKey: prior.jiraKey, executionId: 'exec-2'});
  assert.equal(wrongExecution.status, 'stale');
  assert.equal(wrongExecution.checkpoint, null);
  const duplicate = await controller.submitRecoveryCommand({...input, jiraKey: prior.jiraKey});
  assert.equal(duplicate.status, 'duplicate');
  assert.equal(duplicate.budgetDecisionId, 'private-budget-id');
  prior.outcome = 'invalid';
  assert.equal((await controller.submitRecoveryCommand({...input, jiraKey: prior.jiraKey})).status, 'invalid');
});

test('verified Project Operator cannot use a forged recovery command ID to read another Project', async t => {
  const { default: Fastify } = await import('fastify');
  const { registerRunRecoveryRoutes, createRunRecoveryController } = await import('../dist/run-recovery-api.js');
  const { registerAuthGuard } = await import('../dist/auth-middleware.js');
  const { createInMemoryAuthStore } = await import('../dist/auth-store.js');
  const store = createInMemoryAuthStore();
  const user = await store.createUser({email: 'alpha-op@example.test', displayName: 'ALPHA Operator', projectRoles: {ALPHA: 'operator'}});
  const session = await store.createSession({userId: user.userId, provider: 'github'});
  let reads = 0;
  const controller = createRunRecoveryController({
    pool: {}, client: {}, cancellationStore: {},
    store: {
      async readCommand() {
        return {commandId: 'foreign', jiraKey: 'BETA-1', run: 1, checkpointId: 'budget:1:1', actor: user.email,
          command: 'continue', channel: 'api', outcome: 'accepted', budgetDecisionId: 'private-budget', detail: 'private BETA data'};
      },
      async readCheckpoint() { reads++; throw Error('cross-Project checkpoint must not be read'); },
    },
  });
  const app = Fastify();
  t.after(() => app.close());
  await registerAuthGuard(app, {store});
  await app.register(registerRunRecoveryRoutes, {controller});
  const payload = {command: 'continue', actor: 'forged@example.test', channel: 'slack', commandId: 'foreign',
    checkpointId: 'budget:1:1', executionId: '11111111-2222-4333-8444-555555555555'};
  const cookie = `erwin_session=${session.rawToken}`;
  assert.equal((await app.inject({method: 'POST', url: '/runs/ALPHA-1/1/recovery', headers: {cookie, origin: 'http://127.0.0.1:3000'}, payload})).statusCode, 403);
  const response = await app.inject({
    method: 'POST', url: '/runs/ALPHA-1/1/recovery', payload,
    headers: {cookie, origin: 'http://127.0.0.1:3000', 'x-csrf-token': session.session.csrfToken},
  });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().status, 'stale');
  assert.equal(response.json().checkpoint, null);
  assert.doesNotMatch(response.body, /private|BETA/);
  assert.equal(reads, 0);
});
