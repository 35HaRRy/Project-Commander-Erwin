import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const env = {
  ...process.env, SLACK_SIGNING_SECRET: 'synthetic-signing-secret', SLACK_TEAM_ID: 'T123456',
  SLACK_SUPERVISOR_ID: 'U123456', N8N_DECISION_TOKEN: 'synthetic-webhook',
  PC_ERWIN_PUBLIC_API_URL: 'http://127.0.0.1:3106',
  N8N_DECISION_URL: 'http://n8n:5678/webhook/slack-decision-delivery',
  ERWIN_PREAUTHORIZED_USERS: JSON.stringify([{
    email: 'slack-supervisor@example.test', displayName: 'Synthetic Slack supervisor', globalRole: 'owner',
    slackTeamId: 'T123456', slackUserId: 'U123456',
  }]),
};
const api = 'http://127.0.0.1:3106';
const n8n = 'http://127.0.0.1:3108';
const fake = 'http://127.0.0.1:3107';

function compose(...args) {
  return execFileSync('docker', ['compose', '-p', `erwin-slack-test-${process.pid}`, '-f', 'compose.yaml',
    '-f', 'compose.slack.yaml', '-f', 'test/fixtures/compose.slack.yaml', ...args],
  { env, encoding: 'utf8', timeout: 600_000 });
}

async function installWorkflows(dir) {
  const credential = (id) => ({ id, name: id });
  const credentials = ['synthetic-webhook', 'synthetic-bot'].map((id) => ({
    ...credential(id), type: 'httpHeaderAuth', data: { name: 'Authorization', value: `Bearer ${id}` },
  }));
  const importJson = async (command, content) => {
    const file = join(dir, 'import.json');
    await writeFile(file, JSON.stringify(content));
    compose('cp', file, 'n8n:/home/node/import.json');
    compose('exec', '-T', 'n8n', 'n8n', command, '--input=/home/node/import.json');
  };
  await importJson('import:credentials', credentials);
  for (const id of ['slack-decision-delivery', 'slack-decision-interactions']) {
    const workflow = JSON.parse(await readFile(`n8n/${id}.json`, 'utf8'));
    for (const node of workflow.nodes) {
      if (node.parameters.authentication === 'headerAuth') {
        node.credentials = { httpHeaderAuth: credential('synthetic-webhook') };
      }
      if (node.parameters.genericAuthType === 'httpHeaderAuth') {
        node.credentials = { httpHeaderAuth: credential('synthetic-bot') };
        node.parameters.url = node.parameters.url.replace('https://slack.com/api', 'http://slack-fake:3107');
      }
      if (node.name === 'Send decision feedback') node.parameters.url = 'http://slack-fake:3107/actions/test';
    }
    await importJson('import:workflow', [{ id, ...workflow }]);
    compose('exec', '-T', 'n8n', 'n8n', 'publish:workflow', `--id=${id}`);
  }
  compose('restart', 'n8n');
  compose('up', '-d', ...(process.env.ERWIN_CI_BUILD_ARTIFACT ? ['--no-build'] : []), '--wait');
}

async function until(read, predicate) {
  for (let i = 0; i < 300; i++) {
    const result = await read();
    if (predicate(result)) return result;
    await delay(100);
  }
  assert.fail('Timed out waiting for the expected Slack or Run state');
}

const json = async (url) => (await fetch(url, { signal: AbortSignal.timeout(5_000) })).json();
const startRun = async (body) => {
  const response = await fetch(`${api}/simulated-runs`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, 202, await response.clone().text());
  return response.json();
};
const start = async (run) => startRun({ jiraKey: 'DEMO-7', run, decision: {
  gate: 'human-approval', revision: 'rev-new', reason: 'Review revised evidence',
  evidenceUrl: 'https://example.com/decision', actions: ['approve', 'reject'],
} });

async function interact(payload) {
  const raw = new URLSearchParams({ payload: JSON.stringify({
    team: { id: 'T123456' }, user: { id: 'U123456' }, ...payload,
  }) }).toString();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', env.SLACK_SIGNING_SECRET).update(`v0:${timestamp}:${raw}`).digest('hex');
  return fetch(`${n8n}/webhook/slack-decision-interactions`, {
    method: 'POST', headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-slack-request-timestamp': timestamp, 'x-slack-signature': `v0=${signature}`,
    },
    body: raw, signal: AbortSignal.timeout(5_000),
  });
}

let clickId = 0;
function click(button, overrides) {
  return interact({
    type: 'block_actions', actions: [button], trigger_id: `synthetic-trigger-${++clickId}`,
    response_url: 'https://hooks.slack.com/actions/T123456/456/synthetic', ...overrides,
  });
}

test('Slack through n8n waits and resumes one Lead, including interrupted delivery and late duplicate replies', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'erwin-slack-test-'));
  t.after(async () => {
    if (t.passed === false) console.error(compose('logs', '--tail', '30', 'api', 'worker', 'n8n'));
    try {
      compose('down', '--volumes');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  compose('up', '-d', ...(process.env.ERWIN_CI_BUILD_ARTIFACT ? ['--no-build'] : []), '--wait');
  for (const target of ['/tmp/claude-agent-acp', '/tmp/codex-acp']) {
    compose('cp', 'test/fixtures/fake-acp-agent.mjs', `api:${target}`);
    compose('cp', 'test/fixtures/fake-acp-agent.mjs', `worker:${target}`);
  }
  execFileSync(process.execPath, ['test/fixtures/bootstrap-test-accounts.mjs'], {
    env: { ...env, PC_ERWIN_TEST_API_URL: api, PC_ERWIN_TEST_SKIP_COPY: '1',COMPOSE_PROJECT_NAME:`erwin-slack-test-${process.pid}`,COMPOSE_FILE:'compose.yaml:compose.slack.yaml:test/fixtures/compose.slack.yaml' },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  await installWorkflows(dir);
  const identity = await start(1);
  const { deliveries } = await until(() => json(fake), (state) => state.deliveries.length >= 2);
  assert.deepEqual(deliveries[0], deliveries[1]);
  assert.equal(deliveries[1].channel, 'D123456');
  const buttons = deliveries[1].blocks.find(({ type }) => type === 'actions').elements;
  const [approve] = buttons;
  const binding = JSON.parse(approve.value);
  assert.equal(binding.executionId, identity.executionId);
  const events = (run) => json(`${api}/simulated-runs/DEMO-7/${run}/events`);
  assert.equal((await events(1)).at(-1).step, 'human-approval');
  assert.equal((await events(1)).at(-1).outcome, 'started');

  const forbidden = await click(approve, { user: { id: 'UOTHER' } });
  assert.equal(forbidden.status, 403, await forbidden.text());
  const stale = { ...approve, value: JSON.stringify({ ...binding, revision: 'rev-old' }) };
  const staleResponse = await click(stale);
  assert.equal(staleResponse.status, 200, await staleResponse.clone().text());
  assert.equal(await staleResponse.text(), '');
  let state = await until(() => json(fake), (row) => row.feedback.length === 1);
  assert.match(state.feedback[0].text, /stale.*No decision/i);

  const replies = await Promise.all([click(approve), click(approve)]);
  for (const response of replies) assert.equal(response.status, 200, await response.text());
  await until(() => events(1), (rows) => rows.at(-1)?.step === 'close' && rows.at(-1)?.outcome === 'succeeded');
  const closed = compose('exec', '-T', 'temporal', 'temporal', 'workflow', 'result', '--address', 'temporal:7233',
    '--workflow-id', identity.workflowId, '--run-id', identity.executionId, '--command-timeout', '10s');
  assert.match(closed, /COMPLETED/i);
  const duplicate = await click(approve);
  assert.equal(duplicate.status, 200, await duplicate.text());
  state = await until(() => json(fake), (row) => row.feedback.length === 4);
  assert.equal(state.feedback.filter(({ text }) => /Decision recorded\./.test(text)).length, 1);
  assert.equal(state.feedback.filter(({ text }) => /Decision already recorded\..*Approve/.test(text)).length, 2);
  assert.equal((await events(1)).filter(({ step }) => step === 'merge-and-deploy').length, 2);

  await start(2);
  state = await until(() => json(fake), (row) => row.deliveries.length === 3);
  compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-v', 'ON_ERROR_STOP=1', '-c',
    "UPDATE lead_events SET occurred_at = clock_timestamp() - interval '26 days' "
      + "WHERE jira_key = 'DEMO-7' AND run = 2 AND step = 'human-approval' AND outcome = 'started'");
  const reject = state.deliveries[2].blocks.find(({ type }) => type === 'actions').elements[1];
  const opened = await click(reject);
  assert.equal(opened.status, 200, await opened.text());
  state = await until(() => json(fake), (row) => row.modals.length === 1);
  const view = { ...state.modals[0].view, state: { values: { reason: { reason: { value: 'Please revise' } } } } };
  const rejected = await interact({ type: 'view_submission', view });
  const rejectionBody = await rejected.text();
  assert.equal(rejected.status, 200, rejectionBody);
  assert.deepEqual(JSON.parse(rejectionBody), { response_action: 'clear' });
  const delayed = await until(() => events(2), (rows) => rows.at(-1)?.detail === 'Simulated decision: reject');
  assert.ok(delayed.at(-1).durationMs > 2_147_483_647);
  assert.equal(delayed.at(-1).durationMs,
    Date.parse(delayed.at(-1).occurredAt) - Date.parse(delayed.at(-2).occurredAt));
  const audit = compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc',
    "SELECT run, actor, action, coalesce(reason, ''), decided_at IS NOT NULL FROM human_decisions ORDER BY run");
  assert.equal(audit.trim(), '1|slack-supervisor@example.test|approve||t\n2|slack-supervisor@example.test|reject|Please revise|t');
  assert.ok(!(await events(2)).some(({ step }) => step === 'merge-and-deploy'));

  const budgetResponse = await fetch(`${api}/simulated-runs`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jiraKey: 'BUDGET-7', run: 1, decision: {
      gate: 'human-approval', revision: 'budget-run-approval', reason: 'Review the budgeted change',
      evidenceUrl: 'https://example.com/decision', actions: ['approve', 'reject'],
    }, budget: {
      taskCeilingMicros: 1_000,
      approvalEvidenceUrl: 'https://example.com/budget-evidence',
      approvalIncreaseMicros: 1_000_000,
      steps: [{
        step: 'intake', estimatedInputTokens: 1_000, estimatedOutputTokens: 100,
        actualInputTokens: 2_000, actualOutputTokens: 100,
      }],
    } }),
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(budgetResponse.status, 202, await budgetResponse.clone().text());
  const budgetRun = await budgetResponse.json();
  state = await until(() => json(fake), (row) => row.deliveries.length === 4);
  const budgetApprove = state.deliveries[3].blocks.find(({ type }) => type === 'actions').elements[0];
  assert.match(state.deliveries[3].text, /Task budget limit reached before intake/);
  assert.match(state.deliveries[3].text, /1000000 micro-USD/);
  const budgetApproved = await click(budgetApprove);
  assert.equal(budgetApproved.status, 200, await budgetApproved.text());
  state = await until(() => json(fake), (row) => row.deliveries.length === 5);
  const humanApprove = state.deliveries[4].blocks.find(({ type }) => type === 'actions').elements[0];
  assert.match(state.deliveries[4].text, /Review the budgeted change/);
  const humanApproved = await click(humanApprove);
  assert.equal(humanApproved.status, 200, await humanApproved.text());
  state = await until(() => json(fake), (row) => row.feedback.length === 6);
  const budgetEvents = () => json(`${api}/simulated-runs/BUDGET-7/1/events`);
  await until(budgetEvents, (rows) => rows.at(-1)?.step === 'close' && rows.at(-1)?.outcome === 'succeeded');
  const budgetDuplicate = await click(budgetApprove);
  assert.equal(budgetDuplicate.status, 200, await budgetDuplicate.text());
  state = await until(() => json(fake), (row) => row.feedback.length === 7);
  assert.match(state.feedback.at(-1).text, /Decision already recorded\..*task-budget/);
  assert.doesNotMatch(state.feedback.at(-1).text, /\(human-approval,/);
  const budgetBalance = await until(() => json(`${api}/tasks/BUDGET-7/budget`),
    (row) => row.task?.reservedMicros === 0 && row.reservations?.length === 11);
  assert.equal(budgetBalance.task.approvedIncreaseMicros, 1_000_000);
  assert.equal(budgetBalance.task.reservedMicros, 0);
  assert.equal(budgetBalance.decisions.length, 1);
  assert.equal(budgetBalance.decisions[0].action, 'approve-increase');
  assert.equal(budgetBalance.decisions[0].actor, 'slack-supervisor@example.test');
  const auditBudget = compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc',
    "SELECT gate, actor, action FROM human_decisions WHERE jira_key = 'BUDGET-7' ORDER BY gate");
  assert.equal(auditBudget.trim(), 'human-approval|slack-supervisor@example.test|approve\ntask-budget|slack-supervisor@example.test|approve');
  assert.equal((await budgetEvents()).length, 22);
  assert.equal(budgetBalance.reservations.length, 11);
  assert.ok(budgetBalance.reservations.every(({ status }) => status === 'settled'));
  const intakeReservation = budgetBalance.reservations.find(({ step }) => step === 'intake');
  assert.equal(intakeReservation.estimatedCostMicros, 4_500);
  assert.equal(intakeReservation.reservedCostMicros, 7_500);
  assert.equal(intakeReservation.actualCostMicros, 7_500);
  assert.ok(budgetRun.executionId);

  const missingTask = {
    title: 'Add a planner readiness probe',
    workType: 'standard-feature',
  };
  const startAsIsRun = await startRun({ jiraKey: 'CLARIFY-1', run: 1, task: missingTask });
  assert.ok(startAsIsRun.executionId);
  state = await until(() => json(fake), (row) => row.deliveries.length >= 6);
  const clarityDelivery = state.deliveries.at(-1);
  assert.match(clarityDelivery.text, /CLARIFY-1.*Definition of Ready is missing description, acceptanceCriteria/);
  const clarityButtons = clarityDelivery.blocks.find(({ type }) => type === 'actions').elements;
  assert.deepEqual(clarityButtons.map(({ action_id }) => action_id), ['decision:grill', 'decision:start-as-is']);
  const clarityEvents = () => json(`${api}/simulated-runs/CLARIFY-1/1/events`);
  assert.equal((await clarityEvents()).at(-1).step, 'clarity-gate');
  assert.equal((await clarityEvents()).at(-1).outcome, 'started');
  const startAsIs = await click(clarityButtons[1]);
  assert.equal(startAsIs.status, 200, await startAsIs.text());
  const startAsIsPlan = await until(() => json(`${api}/runs/CLARIFY-1/1/plan`), (row) => row.jiraKey === 'CLARIFY-1');
  assert.equal(startAsIsPlan.clarity.status, 'missing-information');
  assert.equal(startAsIsPlan.clarity.action, 'start-as-is');
  assert.equal(startAsIsPlan.clarity.answer, null);
  assert.match(startAsIsPlan.plan.specification, /start as is/i);
  const startAsIsAudit = compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc',
    "SELECT actor, action, coalesce(reason, '') FROM human_decisions WHERE jira_key = 'CLARIFY-1' AND gate = 'clarity-gate'");
  assert.equal(startAsIsAudit.trim(), 'slack-supervisor@example.test|start-as-is|');
  await until(clarityEvents, (rows) => rows.at(-1)?.step === 'close' && rows.at(-1)?.outcome === 'succeeded');

  const grilledRun = await startRun({ jiraKey: 'CLARIFY-2', run: 1, task: missingTask });
  state = await until(() => json(fake), (row) => row.deliveries.length >= 7);
  const grillButton = state.deliveries.at(-1).blocks.find(({ type }) => type === 'actions').elements[0];
  const openedGrill = await click(grillButton);
  assert.equal(openedGrill.status, 200, await openedGrill.text());
  state = await until(() => json(fake), (row) => row.modals.length === 2);
  const grillView = {
    ...state.modals[1].view,
    state: { values: { reason: { reason: { value: 'Scope: readiness only. Acceptance: a validated plan is stored.' } } } },
  };
  const grilled = await interact({ type: 'view_submission', view: grillView });
  assert.equal(grilled.status, 200, await grilled.text());
  const grilledPlan = await until(() => json(`${api}/runs/CLARIFY-2/1/plan`), (row) => row.jiraKey === 'CLARIFY-2');
  assert.equal(grilledPlan.clarity.action, 'grill');
  assert.equal(grilledPlan.clarity.answer, 'Scope: readiness only. Acceptance: a validated plan is stored.');
  assert.match(grilledPlan.plan.specification, /readiness only/);
  const grillAudit = compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc',
    "SELECT actor, action, reason FROM human_decisions WHERE jira_key = 'CLARIFY-2' AND gate = 'clarity-gate'");
  assert.equal(grillAudit.trim(), 'slack-supervisor@example.test|grill|Scope: readiness only. Acceptance: a validated plan is stored.');
  assert.ok(grilledRun.executionId);

  const riskyRun = await startRun({
    jiraKey: 'RISK-11', run: 1,
    task: {
      title: 'Rotate payment webhook secret',
      description: 'Plan the secret rotation without exposing credential material.',
      acceptanceCriteria: ['The risky plan waits for supervisor approval before implementation'],
      labels: ['risk'],
      affectedPaths: ['src/payments/webhook.ts'],
      workType: 'standard-feature',
    },
    plan: {
      subtasks: [
        { id: 'risk-webhook', files: ['src/payments/webhook.ts'] },
        { id: 'risk-audit', files: ['src/payments/audit.ts'] },
      ],
    },
  });
  state = await until(() => json(fake), (row) => row.deliveries.length >= 8);
  const planDelivery = state.deliveries.at(-1);
  assert.match(planDelivery.text, /RISK-11.*Risk-labelled Task plan/);
  assert.ok(JSON.stringify(planDelivery.blocks).includes(`${api}/runs/RISK-11/1/plan`),
    'plan approval evidence must link to the stored plan');
  const riskEvents = () => json(`${api}/simulated-runs/RISK-11/1/events`);
  const waitingRows = await until(riskEvents, (rows) =>
    rows.some(({ step, outcome }) => step === 'plan' && outcome === 'started'));
  assert.ok(!waitingRows.some(({ step }) => step === 'implement'));
  const approvePlan = planDelivery.blocks.find(({ type }) => type === 'actions').elements[0];
  const acceptanceBeforeApproval = await fetch(`${api}/runs/RISK-11/1/acceptance-tests`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(acceptanceBeforeApproval.status, 404);
  const feedbackBeforeStalePlan = state.feedback.length;
  const planBinding = JSON.parse(approvePlan.value);
  const stalePlanApproval = { ...approvePlan, value: JSON.stringify({ ...planBinding, revision: '0'.repeat(64) }) };
  const stalePlanResponse = await click(stalePlanApproval);
  assert.equal(stalePlanResponse.status, 200, await stalePlanResponse.text());
  state = await until(() => json(fake), (row) => row.feedback.length === feedbackBeforeStalePlan + 1);
  assert.match(state.feedback.at(-1).text, /stale.*No decision/i);
  assert.ok(!(await riskEvents()).some(({ step }) => step === 'implement'),
    'a superseded plan revision must not unlock implementation');
  const dashboardBeforeSlack = await json(`${api}/api/dashboard/queue`);
  assert.ok(dashboardBeforeSlack.items.some((item) => item.jiraKey === 'RISK-11' && item.gate === 'plan-approval'
    && item.revision === planBinding.revision),
    'the pending Slack plan decision must also be visible in the dashboard queue');

  const approvedPlan = await click(approvePlan);
  assert.equal(approvedPlan.status, 200, await approvedPlan.text());
  await until(riskEvents, (rows) => rows.at(-1)?.step === 'close' && rows.at(-1)?.outcome === 'succeeded');
  const dashboardConfig = await json(`${api}/api/dashboard/config`);
  const dashboardDuplicate = await fetch(`${api}/api/dashboard/decisions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dashboard-token': dashboardConfig.decisionToken },
    body: JSON.stringify({ ...planBinding, actor: 'U123456', action: 'approve' }),
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(dashboardDuplicate.status, 200, await dashboardDuplicate.clone().text());
  assert.equal((await dashboardDuplicate.json()).status, 'duplicate');
  const riskRows = await riskEvents();
  const implementIndex = riskRows.findIndex(({ step }) => step === 'implement');
  const planApprovalAudit = compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc',
    "SELECT actor, action FROM human_decisions WHERE jira_key = 'RISK-11' AND gate = 'plan-approval'");
  assert.equal(planApprovalAudit.trim(), 'slack-supervisor@example.test|approve');
  assert.ok(implementIndex >= 0);
  assert.ok(riskRows.slice(0, implementIndex).every(({ step }) => step !== 'implement'));
  const riskPlan = await json(`${api}/runs/RISK-11/1/plan`);
  assert.equal(riskPlan.plannerAgent, 'claude-code');
  assert.equal(riskPlan.appliedStandards.requireAcceptanceCriteria, true);
  const acceptanceTests = await json(`${api}/runs/RISK-11/1/acceptance-tests`);
  assert.equal(acceptanceTests.planSha256, riskPlan.planSha256);
  assert.equal(acceptanceTests.writerMode, 'simulated');
  assert.deepEqual(acceptanceTests.writeScope, ['test/acceptance/RISK-11/']);
  assert.equal(acceptanceTests.testFiles[0].path, 'test/acceptance/RISK-11/acceptance.test.mjs');
  assert.equal(acceptanceTests.evidence.status, 'failing');
  assert.equal(acceptanceTests.evidence.testsFailed, 1);
  assert.equal(acceptanceTests.failingTests[0].criterion, 'The risky plan waits for supervisor approval before implementation');
  const implementStart = riskRows.find(({ step, outcome }) => step === 'implement' && outcome === 'started');
  assert.ok(Date.parse(acceptanceTests.createdAt) <= Date.parse(implementStart.occurredAt),
    'failing acceptance tests must be recorded before implementation starts');
  const nativeImplementation = await fetch(`${api}/runs/RISK-11/1/implementation`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(nativeImplementation.status, 404, 'risky subagent-driven work must not enter the native Implementer path');
  const riskTriage = await json(`${api}/runs/RISK-11/1/triage`);
  assert.equal(riskTriage.decisions.at(-1).outcome.mode, 'subagent-driven');
  const riskSubagentResponse = await fetch(`${api}/runs/RISK-11/1/subagent-execution`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(riskSubagentResponse.status, 200);
  const riskSubagent = await riskSubagentResponse.json();
  assert.equal(riskSubagent.status, 'succeeded');
  assert.equal(riskSubagent.children.length, 2);
  assert.equal(riskSubagent.children.every(({ requiresReview }) => requiresReview === true), true);
  assert.equal(riskSubagent.children.every(({ reviewStatus }) => reviewStatus === 'approved'), true);
  assert.equal(riskSubagent.children.every(({ status }) => status === 'succeeded'), true);
  assert.equal(riskSubagent.children.every(({ workflowId }) => workflowId.includes('/subagent/')), true);
  assert.ok(riskSubagent.reasons.some((reason) => /risk-labelled/i.test(reason)));
  const ordinaryAcceptanceTests = await fetch(`${api}/runs/CLARIFY-2/1/acceptance-tests`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(ordinaryAcceptanceTests.status, 404, 'ordinary Tasks must stay on the standard path without the risk-only Test writer');

  const deliveriesBeforeRejection = state.deliveries.length;
  await startRun({
    jiraKey: 'RISK-12', run: 1,
    task: {
      title: 'Rotate payment webhook secret with rejection',
      description: 'Plan the secret rotation without exposing credential material.',
      acceptanceCriteria: ['A rejected risky plan stops before tests and implementation'],
      labels: ['risk'],
      affectedPaths: ['src/payments/webhook.ts'],
      workType: 'standard-feature',
    },
  });
  state = await until(() => json(fake), (row) => row.deliveries.length === deliveriesBeforeRejection + 1);
  const rejectionDelivery = state.deliveries.at(-1);
  const rejectPlan = rejectionDelivery.blocks.find(({ type }) => type === 'actions').elements[1];
  const modalsBeforeRejection = state.modals.length;
  const openedRejection = await click(rejectPlan);
  assert.equal(openedRejection.status, 200, await openedRejection.text());
  state = await until(() => json(fake), (row) => row.modals.length === modalsBeforeRejection + 1);
  const rejectionView = {
    ...state.modals.at(-1).view,
    state: { values: { reason: { reason: { value: 'Revise the risky plan' } } } },
  };
  const rejectedPlan = await interact({ type: 'view_submission', view: rejectionView });
  assert.equal(rejectedPlan.status, 200, await rejectedPlan.text());
  const rejectedEvents = () => json(`${api}/simulated-runs/RISK-12/1/events`);
  const rejectedRows = await until(rejectedEvents, (rows) =>
    rows.some(({ step, outcome }) => step === 'plan' && outcome === 'rejected'));
  assert.ok(!rejectedRows.some(({ step }) => step === 'implement'));
  const rejectedAcceptanceTests = await fetch(`${api}/runs/RISK-12/1/acceptance-tests`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(rejectedAcceptanceTests.status, 404);
  const rejectionAudit = compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc',
    "SELECT actor, action, reason FROM human_decisions WHERE jira_key = 'RISK-12' AND gate = 'plan-approval'");
  assert.equal(rejectionAudit.trim(), 'slack-supervisor@example.test|reject|Revise the risky plan');
  assert.ok(riskyRun.executionId);

  // The same n8n delivery gateway must distinguish an explicit rejection
  // before a visible Slack message from an ambiguous response after delivery.
  const gateway = (text) => fetch(`${n8n}/webhook/slack-decision-delivery`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer synthetic-webhook' },
    body: JSON.stringify({ recipient: 'U123456', message: { text } }),
    signal: AbortSignal.timeout(15_000),
  });
  const beforeGateway = (await json(fake)).deliveries.length;
  const rejectedGateway = await gateway('fixture definite stuck-work rejection');
  assert.equal(rejectedGateway.status, 422, await rejectedGateway.text());
  assert.equal((await json(fake)).deliveries.length, beforeGateway);
  const uncertainGateway = await gateway('fixture uncertain stuck-work response').catch(() => null);
  if (uncertainGateway) assert.ok(!uncertainGateway.ok && uncertainGateway.status !== 422);
  assert.equal((await json(fake)).deliveries.length, beforeGateway + 1);

  // A real API/Temporal cross-channel race. Both channels identify the same
  // current Project and revision; no client-supplied identity is trusted.
  const userId = randomUUID();
  const sessionId = randomUUID();
  const sessionToken = randomBytes(32).toString('base64url');
  const csrf = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(sessionToken).digest('hex');
  compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-v', 'ON_ERROR_STOP=1', '-c', `
    INSERT INTO auth_users (user_id, email, display_name, global_role, status)
    VALUES ('${userId}', 'dashboard-operator@example.test', 'Dashboard operator', 'owner', 'active');
    INSERT INTO auth_sessions (session_id, user_id, token_hash, csrf_token, provider, expires_at)
    VALUES ('${sessionId}', '${userId}', '${tokenHash}', '${csrf}', 'github', now() + interval '1 hour');
  `);
  const dashboardHeaders = {'content-type': 'application/json', origin: api, cookie: `erwin_session=${sessionToken}`, 'x-csrf-token': csrf};
  async function dashboardAnswer(item, action, reason, overrides = {}, headers = dashboardHeaders) {
    const response = await fetch(`${api}/api/dashboard/decisions`, {
      method: 'POST', headers, signal: AbortSignal.timeout(5000),
      body: JSON.stringify({
        jiraKey: item.jiraKey, run: item.run, executionId: item.executionId,
        gate: item.gate, revision: item.revision, decisionRound: item.decisionRound,
        action, ...(reason ? {reason} : {}), actor: 'forged-client@example.test', ...overrides,
      }),
    });
    return {status: response.status, body: await response.json()};
  }
  const waitPending = async (key, gate) => {
    const queue = await until(() => json(`${api}/api/dashboard/queue`),
      row => row.items?.some(item => item.jiraKey === key && item.gate === gate));
    return queue.items.find(item => item.jiraKey === key && item.gate === gate);
  };
  const syntheticDecision = (gate, revision, actions = ['approve', 'reject']) => ({
    gate, revision, reason: `Synthetic cross-channel gate: ${gate}`,
    evidenceUrl: 'https://example.test/decision-fixture', actions,
  });
  const raceIdentity = await startRun({jiraKey: 'DECISION-1', run: 1,
    decision: syntheticDecision('dependency-approval', 'deps-r1')});
  const pendingRace = await waitPending('DECISION-1', 'dependency-approval');
  assert.equal(pendingRace.executionId, raceIdentity.executionId);
  const staleDashboard = await dashboardAnswer(pendingRace, 'approve', null, {revision: 'deps-old'});
  assert.equal(staleDashboard.body.status, 'stale');
  const csrfMissing = await dashboardAnswer(pendingRace, 'approve', null, {}, {
    'content-type': 'application/json', origin: api, cookie: dashboardHeaders.cookie,
  });
  assert.equal(csrfMissing.status, 403);
  const originMissing = await dashboardAnswer(pendingRace, 'approve', null, {}, {
    'content-type': 'application/json', cookie: dashboardHeaders.cookie, 'x-csrf-token': csrf,
  });
  assert.equal(originMissing.status, 403);
  const button = {
    action_id: 'decision:approve', action_ts: '1760000001.000001',
    value: JSON.stringify({jiraKey: pendingRace.jiraKey, run: pendingRace.run, executionId: pendingRace.executionId,
      gate: pendingRace.gate, revision: pendingRace.revision, decisionRound: pendingRace.decisionRound}),
  };
  const [slackRace, dashRace] = await Promise.all([
    click(button), dashboardAnswer(pendingRace, 'reject', 'Conflicting authorized reply'),
  ]);
  assert.equal(slackRace.status, 200, await slackRace.text());
  assert.equal(dashRace.status, 200);
  assert.ok(['accepted', 'duplicate'].includes(dashRace.body.status));
  const winner = await until(async () => compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc',
    "SELECT actor, action, channel FROM human_decisions WHERE jira_key = 'DECISION-1' AND gate = 'dependency-approval'").trim(),
  row => row.length > 0);
  assert.ok(['slack-supervisor@example.test|approve|slack', 'dashboard-operator@example.test|reject|dashboard'].includes(winner), winner);
  assert.equal(winner.split('\n').length, 1);
  const repeat = await dashboardAnswer(pendingRace, 'approve');
  assert.equal(repeat.body.status, 'duplicate');
  const [winnerActor, winnerAction, winnerChannel] = winner.split('|');
  assert.equal(repeat.body.current.actor, winnerActor);
  assert.equal(repeat.body.current.action, winnerAction);
  assert.equal(repeat.body.current.channel, winnerChannel);

  // Stop only the isolated fixture's n8n service. All four outstanding
  // gates must still surface and be answerable through the authenticated API.
  compose('stop', 'n8n');
  const clarityKey = 'DECISION-2';
  const dependsKey = 'DECISION-3';
  const budgetKey = 'DECISION-4';
  const rollbackKey = 'DECISION-5';
  const holdKey = 'DECISION-6';
  await startRun({jiraKey: clarityKey, run: 1, task: missingTask});
  await waitPending(clarityKey, 'clarity-gate');
  await startRun({jiraKey: dependsKey, run: 1, decision: syntheticDecision('dependency-approval', 'deps-r2')});
  await startRun({jiraKey: budgetKey, run: 1, budget: {
    taskCeilingMicros: 1000, approvalEvidenceUrl: 'https://example.test/budget',
    approvalIncreaseMicros: 1_000_000,
    steps: [{step: 'intake', estimatedInputTokens: 1000, estimatedOutputTokens: 100, actualInputTokens: 2000, actualOutputTokens: 100}],
  }});
  await startRun({jiraKey: holdKey, run: 1, recovery: {budgetBlockViaRecovery: true}, budget: {
    taskCeilingMicros: 1000, approvalEvidenceUrl: 'https://example.test/budget',
    approvalIncreaseMicros: 1_000_000,
    steps: [{step: 'intake', estimatedInputTokens: 1000, estimatedOutputTokens: 100, actualInputTokens: 2000, actualOutputTokens: 100}],
  }});
  // Rollback comes last by age but must appear first in this project's queue.
  await startRun({jiraKey: rollbackKey, run: 1, decision: syntheticDecision('rollback-approval', 'rollback-reviewed-r1')});
  const waiting = await until(() => json(`${api}/api/dashboard/queue?project=DECISION`),
    row => [clarityKey, dependsKey, budgetKey, holdKey, rollbackKey].every(key => row.items?.some(item => item.jiraKey === key)));
  assert.equal(waiting.items[0].jiraKey, rollbackKey);
  const item = key => waiting.items.find(candidate => candidate.jiraKey === key);
  assert.deepEqual(item(clarityKey).actions, ['grill', 'start-as-is']);
  assert.match(item(clarityKey).reason, /Definition of Ready is missing/);
  assert.deepEqual(item(dependsKey).actions, ['approve', 'reject']);
  assert.equal(item(holdKey).kind, 'budget-hold');
  assert.equal(item(holdKey).actions.length, 0);
  assert.equal((await dashboardAnswer(item(clarityKey), 'grill', ' ')).status, 400);
  for (const [key, action, reason] of [
    [rollbackKey, 'approve', null], [clarityKey, 'grill', 'Supply acceptance criteria for the synthetic readiness fixture.'],
    [dependsKey, 'approve', null], [budgetKey, 'approve', null],
  ]) {
    const answer = await dashboardAnswer(item(key), action, reason);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.status, 'accepted', JSON.stringify(answer.body));
    assert.equal(answer.body.current.actor, 'dashboard-operator@example.test');
    assert.equal(answer.body.current.channel, 'dashboard');
  }
  const hold = item(holdKey);
  const recovery = await fetch(`${api}/runs/${hold.jiraKey}/${hold.run}/recovery`, {
    method: 'POST', headers: dashboardHeaders,
    body: JSON.stringify({command: 'continue', budgetAction: 'custom', extraBudgetMicros: 1_000_000,
      actor: 'forged-client@example.test', channel: 'slack',
      executionId: hold.executionId, checkpointId: hold.revision, commandId: 'dashboard-outage-budget'}),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(recovery.status, 200, await recovery.clone().text());
  assert.equal((await recovery.json()).status, 'accepted');
  const recovered = await json(`${api}/runs/${holdKey}/1/recovery`);
  const resolved = recovered.checkpoints.find(cp => cp.checkpointId === hold.revision);
  assert.equal(resolved.resolvedBy, 'dashboard-operator@example.test');
  assert.equal(resolved.resolvedChannel, 'api', 'HTTP callers cannot forge a Slack audit channel');
  await until(() => json(`${api}/api/dashboard/queue?project=DECISION`),
    row => !row.items.some(candidate => [rollbackKey, clarityKey, dependsKey, budgetKey, holdKey].includes(candidate.jiraKey)));
  const decided = compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc',
    "SELECT count(*) FROM human_decisions WHERE jira_key IN ('DECISION-2','DECISION-3','DECISION-4','DECISION-5') AND channel = 'dashboard'");
  assert.equal(decided.trim(), '4');

});
