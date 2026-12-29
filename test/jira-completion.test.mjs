import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createJiraReconciliationActivities } from '../dist/jira-reconciliation-activities.js';
import {
  deriveAuthoritativeJiraStatus, descriptionSha256, planIssueReconciliation,
} from '../dist/jira-reconciliation.js';
import { classifyJiraEditEvent } from '../dist/jira-edits.js';
import * as taskInput from '../dist/jira-task-input.js';
import * as postMergeModule from '../dist/post-merge.js';
import { createPostMergeActivities } from '../dist/post-merge-activities.js';
import { inMemoryPostMergeStore } from '../dist/post-merge-store.js';
import { jiraPostMergeClient } from '../dist/github-post-merge.js';
import { jiraSchedulerStatus } from '../dist/jira-webhook.js';
import { createJiraActivities } from '../dist/jira-activities.js';
import { inspectPilot } from '../dist/pilot-readiness.js';

const { descriptionToText, sameDescriptionMeaning } = taskInput;
const { deliveryJiraStatus, renderRunSummary } = postMergeModule;
const RUN_FIELD = 'customfield_10001';
const STEP_FIELD = 'customfield_10002';
const sha = 'a'.repeat(40);
const run = { jiraKey: 'PILOT-1', run: 1, workflowId: 'jira-lead/PILOT-1/1', executionId: '00000000-0000-4000-8000-000000000001' };

const runState = (overrides = {}, delivery = {}) => ({
  exists: true,
  workflowId: run.workflowId,
  executionId: run.executionId,
  workflowStatus: 'COMPLETED',
  currentStep: 'close',
  cancelledInDb: false,
  openRecoveryCheckpointKind: null,
  awaitingHuman: false,
  closedMerged: false,
  intakeOnly: false,
  delivery: { deployRequired: false, deployment: 'none', attemptsExhausted: false, ...delivery },
  ...overrides,
});

test('only a confirmed merge with completed closure and applicable deployment evidence derives Done', () => {
  const cases = [
    ['merged and closed without deploy label', { closedMerged: true }, {}, 'Done'],
    ['successful deployment', { closedMerged: true }, { deployRequired: true, deployment: 'succeeded' }, 'Done'],
    ['completed workflow without evidence', {}, {}, 'Failed'],
    ['deployment succeeded but closure missing', {}, { deployRequired: true, deployment: 'succeeded' }, 'Failed'],
    ['pending deployment', { closedMerged: true }, { deployRequired: true, deployment: 'pending' }, 'Blocked'],
    ['missing deployment evidence', { closedMerged: true }, { deployRequired: true, deployment: 'none' }, 'Blocked'],
    ['deployment needs intervention', { closedMerged: true }, { deployRequired: true, deployment: 'intervention' }, 'Blocked'],
    ['rollback approval pending', {}, { deployRequired: true, deployment: 'rollback-pending' }, 'Awaiting Human'],
    ['delivery rolled back', { closedMerged: true }, { deployRequired: true, deployment: 'rolled-back' }, 'Failed'],
    ['CI or review attempts exhausted', {}, { attemptsExhausted: true }, 'Blocked'],
    ['exhausted attempts on a failed workflow', { workflowStatus: 'FAILED' }, { attemptsExhausted: true }, 'Blocked'],
    ['human cancellation wins over exhausted attempts', { cancelledInDb: true }, { attemptsExhausted: true }, 'Cancelled'],
    ['terminated without cancellation', { workflowStatus: 'TERMINATED' }, {}, 'Failed'],
    ['terminated after human cancellation', { workflowStatus: 'TERMINATED', cancelledInDb: true }, {}, 'Cancelled'],
    ['cancelled workflow', { workflowStatus: 'CANCELLED' }, {}, 'Cancelled'],
    ['timed out', { workflowStatus: 'TIMED_OUT' }, {}, 'Failed'],
    ['closure done while workflow finishes', { workflowStatus: 'RUNNING', closedMerged: true }, {}, 'Done'],
    ['running', { workflowStatus: 'RUNNING' }, { attemptsExhausted: true }, 'In Progress'],
  ];
  for (const [name, state, delivery, expected] of cases) {
    assert.equal(deriveAuthoritativeJiraStatus(runState(state, delivery)), expected, name);
  }
});

const planInput = (overrides = {}) => ({
  projectReady: true,
  issue: { jiraKey: 'PILOT-1', projectKey: 'PILOT', statusName: 'Done', labels: [], run: 1, step: 'close', description: 'x' },
  temporalState: runState(),
  cancelledInDb: false,
  killSwitchActive: false,
  admittedExecutionId: run.executionId,
  lastKnownDescriptionSha256: null,
  ...overrides,
});

test('a historical Done discrepancy is previewed and corrected only by the matching approval', () => {
  const preview = planIssueReconciliation(planInput());
  assert.equal(preview.action, 'historical-done-discrepancy');
  assert.equal(preview.toStatus, 'Failed');

  const approved = planIssueReconciliation(planInput({ approvedRepair: { repairId: 'r1', toStatus: 'Failed' } }));
  assert.equal(approved.action, 'status-corrected');
  assert.equal(approved.repairId, 'r1');

  const changedEvidence = planIssueReconciliation(planInput({ approvedRepair: { repairId: 'r1', toStatus: 'Blocked' } }));
  assert.equal(changedEvidence.action, 'historical-done-discrepancy');
});

test('historical Done records are assessed from durable evidence after Temporal retention removed the workflow', () => {
  const gone = { temporalState: null };
  const none = { deployRequired: false, deployment: 'none', attemptsExhausted: false };
  assert.equal(planIssueReconciliation(planInput({ ...gone, endedRun: { closedMerged: false, delivery: none } })).toStatus, 'Failed');
  assert.equal(planIssueReconciliation(planInput({ ...gone, endedRun: { closedMerged: true, delivery: none } })).action, 'already-in-sync');
  const cancelled = planIssueReconciliation(planInput({ ...gone, cancelledInDb: true, endedRun: { closedMerged: false, delivery: none } }));
  assert.equal(cancelled.action, 'historical-done-discrepancy');
  assert.equal(cancelled.toStatus, 'Cancelled');
  assert.equal(planIssueReconciliation(planInput({ ...gone, admittedExecutionId: null })).action, 'skipped-ineligible');
});

test('a deploy label on the Task requires deployment evidence even when the Run recorded none', () => {
  const planned = planIssueReconciliation(planInput({
    issue: { ...planInput().issue, labels: ['Deploy'] },
    temporalState: runState({ closedMerged: true }),
  }));
  assert.equal(planned.action, 'historical-done-discrepancy');
  assert.equal(planned.toStatus, 'Blocked');
});

function harness({ statusName = 'Done', transitions = ['In Progress', 'Awaiting Human', 'Blocked', 'Failed', 'Done', 'Cancelled'], db = {} } = {}) {
  const issue = {
    key: 'PILOT-1',
    fields: {
      project: { key: 'PILOT' }, status: { name: statusName }, labels: [], description: 'x', [RUN_FIELD]: 1, [STEP_FIELD]: 'close',
    },
  };
  const state = { issue, actions: [], repairs: [], corrections: [], posts: [], starts: 0, workflowStatus: 'COMPLETED' };
  const open = () => state.repairs.find((repair) => ['pending', 'approved'].includes(repair.status)) ?? null;
  const store = {
    async listManagedProjects() { return [{ projectKey: 'PILOT', baseUrl: 'https://pilot.atlassian.net', cloudId: null, ready: true }]; },
    async startRun() { return 'rec-1'; },
    async finishRun() {},
    async recordAction(_id, action) { state.actions.push(action); },
    async readRunDbState() {
      return {
        admittedExecutionId: run.executionId, cancelledInDb: false, killSwitchActive: false, currentStep: 'close',
        openRecoveryCheckpointKind: null, awaitingHuman: false, closedMerged: false, intakeOnly: false,
        lastKnownDescriptionSha256: null, delivery: { deployRequired: false, deployment: 'none', attemptsExhausted: false },
        openRepair: open(), ...db,
      };
    },
    async previewRepair(input) {
      const current = open();
      if (current && current.toStatus === input.toStatus) return current;
      if (current) current.status = 'superseded';
      const repair = { repairId: `r${state.repairs.length + 1}`, status: 'pending', ...input };
      state.repairs.push(repair);
      return repair;
    },
    async settleRepair(repairId, status) { state.repairs.find((repair) => repair.repairId === repairId).status = status; },
    async recordCorrection(input) { state.corrections.push(input); },
    async reserveComment() { return true; },
    async releaseComment() {},
    async recordCancellation() {},
    async recordDescriptionEditSignaled() {},
    async registerLeadDispatch() { state.starts += 1; },
  };
  const temporal = { workflow: {
    getHandle: () => ({ describe: async () => ({ runId: run.executionId, status: { name: state.workflowStatus } }) }),
    signalWithStart: async () => { state.starts += 1; },
  } };
  const send = async (url, options = {}) => {
    const method = options.method ?? 'GET';
    if (url.pathname.endsWith('/search/jql')) {
      const page = structuredClone(issue);
      state.afterSearch?.();
      return Response.json({ issues: [page], isLast: true });
    }
    if (url.pathname.endsWith('/transitions') && method === 'GET') {
      return Response.json({ transitions: transitions.map((name) => ({ id: name, to: { name } })) });
    }
    if (url.pathname.endsWith('/transitions')) {
      const to = JSON.parse(options.body).transition.id;
      state.posts.push(to);
      issue.fields.status.name = to;
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith('/comment')) {
      return method === 'GET' ? Response.json({ total: 0, comments: [] }) : Response.json({ id: '1' });
    }
    return method === 'GET' ? Response.json(issue) : new Response(null, { status: 204 });
  };
  const { reconcileJiraWithTemporal } = createJiraReconciliationActivities({
    config: { runField: RUN_FIELD, stepField: STEP_FIELD, temporalUi: 'http://127.0.0.1:8233', authorization: 'Basic synthetic' },
    store, temporal, send,
  });
  return { state, reconcile: reconcileJiraWithTemporal };
}

test('repeated reconciliation previews one repair, waits for approval, applies it once and never starts a Run', async () => {
  const { state, reconcile } = harness();
  await reconcile();
  await reconcile();
  assert.equal(state.repairs.length, 1);
  assert.equal(state.issue.fields.status.name, 'Done');
  assert.deepEqual(state.posts, []);

  state.repairs[0].status = 'approved';
  await reconcile();
  await reconcile();
  assert.deepEqual(state.posts, ['Failed']);
  assert.equal(state.repairs[0].status, 'applied');
  assert.deepEqual(state.corrections, [{ jiraKey: 'PILOT-1', run: 1, fromStatus: 'Done', toStatus: 'Failed' }]);
  assert.equal(state.starts, 0);
});

test('an approved repair is not applied when the Task moved to a newer Run after it was read', async () => {
  const { state, reconcile } = harness();
  await reconcile();
  state.repairs[0].status = 'approved';
  state.afterSearch = () => { state.issue.fields[RUN_FIELD] = 2; };
  await reconcile();
  assert.deepEqual(state.posts, []);
  assert.equal(state.repairs[0].status, 'approved');
});

test('an unavailable tracker transition is reported instead of being counted as a correction', async () => {
  const { state, reconcile } = harness({ statusName: 'In Progress', transitions: ['Done'] });
  const result = await reconcile();
  assert.equal(result.summary.statusCorrected, 0);
  assert.deepEqual(state.actions.map(({ action }) => action), ['transition-unavailable']);
  assert.deepEqual(state.corrections, []);
});

test('Jira close maps deployment evidence to the agreed status', () => {
  const smokeCheck = { status: 'passed', url: null, detail: 'healthy' };
  const required = { required: true, detail: '', url: null };
  assert.equal(deliveryJiraStatus({ required: false, status: 'skipped', detail: '', url: null }), 'Done');
  assert.equal(deliveryJiraStatus({ ...required, status: 'succeeded', smokeCheck }), 'Done');
  assert.equal(deliveryJiraStatus({ ...required, status: 'succeeded' }), 'Blocked');
  assert.equal(deliveryJiraStatus({ ...required, status: 'pending' }), 'Blocked');
  assert.equal(deliveryJiraStatus({ ...required, status: 'failed', resolution: 'intervention-required' }), 'Blocked');
  assert.equal(deliveryJiraStatus({ ...required, status: 'failed', resolution: 'rollback-pending' }), 'Awaiting Human');
  assert.equal(deliveryJiraStatus({ ...required, status: 'failed', resolution: 'rolled-back' }), 'Failed');
});

function postMergeFixture(deploymentRecord) {
  const closes = [];
  const activities = createPostMergeActivities(null, {}, {
    postMergeStore: inMemoryPostMergeStore(),
    deploymentStore: { read: async () => deploymentRecord },
    mergeQueueStore: { read: async () => ({ status: 'merged', target: { number: 42 }, mergedRevision: sha, mergeCommitSha: sha }) },
    provider: {
      confirmMerge: async () => ({ merged: true, mergedAt: '2026-01-01T12:00:00.000Z', mergeCommitSha: sha, headSha: sha, url: 'https://github.com/example/project/pull/42', title: 'x', branch: 'b' }),
      listChangedFiles: async () => ['src/a.ts'],
      deploymentForSha: async () => { throw new Error('GitHub must not be polled'); },
    },
    jira: { closeRun: async (input) => { closes.push(input); return { status: 'closed', transitioned: true, commentId: '1' }; } },
    readTimeline: async () => [{ step: 'intake', outcome: 'started', occurredAt: '2026-01-01T11:00:00.000Z' }],
    readBudgetReservations: async () => [], readReadyAt: async () => null, readHumanWaits: async () => [], recordEvents: false,
  });
  return { activities, closes };
}
const deploymentRecord = (overrides) => ({
  ...run, deployRequired: true, target: 'production', mergeCommitSha: sha, idempotencyKey: null, deployment: null, smokeCheck: null,
  rollbackProposal: null, rollbackDecision: null, rollbackExecution: null, recoveryCheck: null,
  interventionRequired: false, interventionDetail: null, detail: 'detail', createdAt: '', updatedAt: '', ...overrides,
});

test('a pending deployment blocks the post-merge summary and close', async () => {
  const { activities, closes } = postMergeFixture(deploymentRecord({ status: 'deployed' }));
  await assert.rejects(activities.completePostMerge(run, 10, { labels: ['deploy'] }), /has not reached a terminal result/);
  assert.equal((await activities.closeMergedRun(run, 11)).status, 'unavailable');
  assert.deepEqual(closes, []);
});

test('a deploy-labelled Task whose deployment was skipped closes as Blocked and does not release dependents', async () => {
  const { activities, closes } = postMergeFixture(deploymentRecord({ status: 'skipped', deployRequired: false, detail: 'No deployment target' }));
  const completed = await activities.completePostMerge(run, 10, { labels: ['deploy'] });
  assert.equal(completed.record.metrics.outcome, 'failed');
  await activities.closeMergedRun(run, 11);
  assert.equal(closes[0].targetStatus, 'Blocked');
});

test('a deployment with a passed smoke check closes as Done and is part of the report', async () => {
  const { activities, closes } = postMergeFixture(deploymentRecord({
    status: 'succeeded',
    deployment: { url: 'https://deploy.example.test/1' },
    smokeCheck: { status: 'passed', url: 'https://smoke.example.test/1', detail: 'HTTP 200' },
  }));
  const completed = await activities.completePostMerge(run, 10, { labels: ['deploy'] });
  assert.equal(completed.record.metrics.outcome, 'merged');
  assert.match(completed.record.summary, /## Deployment evidence[\s\S]*production[\s\S]*https:\/\/deploy\.example\.test\/1[\s\S]*passed[\s\S]*https:\/\/smoke\.example\.test\/1/);
  await activities.closeMergedRun(run, 11);
  assert.equal(closes[0].targetStatus, 'Done');
});

test('the Run summary states when deployment was not required', () => {
  const summary = renderRunSummary({
    run, mergeEvent: { pullRequest: { number: 1, url: 'u' }, mergedAt: 't', mergeCommitSha: sha },
    metrics: { leadTimeMs: 1, humanWaitMs: 0, ciRounds: 1, ciFailures: 0, reviewRounds: 1, changedFiles: [], spendMicros: 0, outcome: 'merged' },
    deployment: { required: false, status: 'skipped', detail: 'No deploy label', url: null },
    documentationChanges: [], retroProposals: [], links: { summaryUrl: 's' },
  });
  assert.match(summary, /## Deployment evidence\n- Not required: No deploy label/);
});

test('the Jira close client transitions to the requested delivery status', async () => {
  let status = 'In Progress';
  const client = jiraPostMergeClient({ baseUrl: 'https://pilot.atlassian.net', authorization: 'x', runField: RUN_FIELD }, async (url, { method, body }) => {
    if (url.includes('/comment')) return Response.json(method === 'GET' ? { total: 0, comments: [] } : { id: '1' });
    if (url.endsWith('/transitions')) {
      if (method === 'GET') return Response.json({ transitions: ['Done', 'Blocked', 'Failed'].map((name) => ({ id: name, to: { name } })) });
      status = JSON.parse(body).transition.id;
      return new Response(null, { status: 204 });
    }
    return Response.json({ fields: { status: { name: status }, [RUN_FIELD]: 1 } });
  });
  await client.closeRun({ run, outcome: 'failed', targetStatus: 'Blocked', summary: 's', summaryUrl: 'https://x.test', reportSha256: 'a' });
  assert.equal(status, 'Blocked');
});

test('only the Done status releases dependent Tasks', () => {
  const done = { key: 'done' };
  assert.equal(jiraSchedulerStatus({ name: 'Done', statusCategory: done }), 'done');
  for (const name of ['Blocked', 'Awaiting Human', 'Failed', 'Cancelled', "Won't Do"]) {
    assert.notEqual(jiraSchedulerStatus({ name, statusCategory: done }), 'done', name);
  }
});

test('formatting, whitespace and line-ending edits keep the description meaning', () => {
  const same = [
    ['# Goal\n\nAdd **health** check\n\n- one\n- two', 'h1. Goal\r\nAdd *health*   check\r\n* one\r\n* two'],
    ['Return `ok` from /health', 'Return ok from\n/health  '],
    ['1. first\n2. second', '- first\n- second'],
    ['```\na = 1\n```', '{code:python}\na = 1  \n{code}'],
  ];
  for (const [before, after] of same) assert.equal(sameDescriptionMeaning(before, after), true, after);
  const different = [
    ['Return 100 items', 'Return 10 0 items'],
    ['Add foo_bar_baz', 'Add foobarbaz'],
    ['- one\n- two', '- two\n- one'],
    ['Allow admins', 'allow admins only'],
    ['```\nif x:\n    y()\nz()\n```', '```\nif x:\n    y()\n    z()\n```'],
    ['Keep this', '~~Keep this~~'],
    ['[spec](https://a.test)', '[spec](https://b.test)'],
  ];
  different.push(
    ['Split on `a  b`', 'Split on `a b`'],
    ['Match `*x*`', 'Match `x`'],
    ['````\nif a:\n  b\n````', '````\nif a:\nb\n````'],
    ['````\n```\n  b\n````', '````\n```\nb\n````'],
    ['Split on {{a  b}}', 'Split on {{a b}}'],
  );
  const inlineCode = (text) => descriptionToText({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text, marks: [{ type: 'code' }] }] }] });
  different.push([inlineCode('a  b'), inlineCode('a b')], [inlineCode('`${a}` x'), inlineCode('`${b}` x')]);
  assert.equal(sameDescriptionMeaning(inlineCode('a  b'), '`a  b`'), true);
  for (const [before, after] of different) assert.equal(sameDescriptionMeaning(before, after), false, after);
  assert.equal(descriptionSha256('a  b\r\n'), descriptionSha256('a b'));
});

test('ADF text keeps struck-out text, link targets and code indentation distinguishable', () => {
  const doc = (...content) => ({ type: 'doc', content });
  const paragraph = (...content) => ({ type: 'paragraph', content });
  assert.equal(descriptionToText(doc(paragraph({ type: 'text', text: 'gone', marks: [{ type: 'strike' }] }))), '~~gone~~');
  assert.equal(
    descriptionToText(doc(paragraph({ type: 'text', text: 'spec', marks: [{ type: 'link', attrs: { href: 'https://a.test' } }] }))),
    '[spec](https://a.test)',
  );
  assert.equal(descriptionToText(doc({ type: 'codeBlock', content: [{ type: 'text', text: 'if x:\n    y()' }] })), '```\nif x:\n    y()\n```');
});

test('a formatting-only webhook edit does not request a replan', () => {
  const event = (fromString, toString) => ({
    issue: { key: 'PILOT-1', fields: { description: toString, [RUN_FIELD]: 1, status: { name: 'In Progress' } } },
    changelog: { id: '1', items: [{ field: 'description', fromString, toString }] },
  });
  assert.equal(classifyJiraEditEvent(event('Add *check*', 'Add  check\r\n'), RUN_FIELD).descriptionChanged, null);
  assert.equal(classifyJiraEditEvent(event('Add check', 'Add two checks'), RUN_FIELD).descriptionChanged.description, 'Add two checks');
});

test('a formatting-only drift found by reconciliation does not signal the active Run, including legacy hashes', async () => {
  const { createHash } = await import('node:crypto');
  const legacy = createHash('sha256').update('Add  check').digest('hex');
  for (const lastKnownDescriptionSha256 of [descriptionSha256('Add *check*'), legacy]) {
    const planned = planIssueReconciliation(planInput({
      issue: { ...planInput().issue, statusName: 'In Progress', description: 'Add  check' },
      temporalState: runState({ workflowStatus: 'RUNNING' }),
      lastKnownDescriptionSha256,
    }));
    assert.equal(planned.action, 'already-in-sync');
  }
});

test('the pre-merge recheck reports only substantive live description changes', async () => {
  let live = { key: 'PILOT-1', fields: { project: { key: 'PILOT' }, description: 'Add  *check*', labels: [], [RUN_FIELD]: 1 } };
  const pilot = { version: 1, project: { jira: { baseUrl: 'https://pilot.atlassian.net', projectKey: 'PILOT' } }, readiness: { canAcceptWork: false } };
  const { recheckTaskDescription } = createJiraActivities(
    { runField: RUN_FIELD, stepField: STEP_FIELD, temporalUi: 'http://x', authorization: 'x' }, {}, async () => null,
    async () => (live ? Response.json(live) : new Response(null, { status: 404 })), async () => pilot,
  );
  live.fields.labels = ['deploy'];
  assert.deepEqual(await recheckTaskDescription(run, 'Add check'), { status: 'unchanged', labels: ['deploy'] });
  live.fields.description = 'Add two checks';
  const changed = await recheckTaskDescription(run, 'Add check');
  assert.equal(changed.status, 'changed');
  assert.equal(changed.description, 'Add two checks');
  assert.equal(changed.descriptionSha256, descriptionSha256('Add two checks'));
  live.fields[RUN_FIELD] = 2;
  assert.equal((await recheckTaskDescription(run, 'Add check')).status, 'unavailable');
  live = null;
  assert.equal((await recheckTaskDescription(run, 'Add check')).status, 'unavailable');
});

test('readiness flags tracker statuses and transitions the delivery outcomes need', async () => {
  const original = globalThis.fetch;
  const required = ['Ready', 'In Progress', 'Awaiting Human', 'Blocked', 'Failed', 'Done', 'Cancelled'];
  let statuses = required;
  let transitions = required;
  let otherTypes = [];
  globalThis.fetch = async (url) => {
    const { hostname, pathname, searchParams } = new URL(url);
    if (hostname !== 'pilot.atlassian.net') return new Response(null, { status: 404 });
    if (pathname.endsWith('/myself')) return Response.json({ accountId: 'a' });
    if (pathname.endsWith('/statuses')) return Response.json([{ name: 'Task', statuses: statuses.map((name) => ({ name })) }, ...otherTypes]);
    if (pathname.endsWith('/search/jql')) return Response.json({ issues: [{ key: searchParams.get('jql').includes('issuetype = "Bug"') ? 'PILOT-8' : 'PILOT-9' }] });
    if (pathname.endsWith('/PILOT-8/transitions')) return Response.json({ transitions: [] });
    if (pathname.endsWith('/transitions')) return Response.json({ transitions: transitions.map((name) => ({ id: name, to: { name } })) });
    return Response.json({ key: 'PILOT' });
  };
  const inspect = async () => (await inspectPilot(
    { repository: 'example/pilot', jira: { baseUrl: 'https://pilot.atlassian.net', projectKey: 'PILOT' } },
    { JIRA_EMAIL: 'a', JIRA_API_TOKEN: 'b', GH_TOKEN: 'c' },
  )).issues.filter(({ code }) => code.startsWith('jira-'));
  try {
    assert.deepEqual(await inspect(), []);
    otherTypes = [{ name: 'Epic', statuses: [{ name: 'To Do' }, { name: 'Done' }] }];
    assert.deepEqual(await inspect(), [], 'a workflow that cannot reach Ready does not affect intake');
    otherTypes = [{ name: 'Bug', statuses: required.map((name) => ({ name })) }];
    assert.match((await inspect())[0].detail, /from Ready on PILOT-8: In Progress/, 'each intake workflow is checked');
    otherTypes = [];
    transitions = required.filter((name) => name !== 'In Progress');
    assert.match((await inspect())[0].detail, /from Ready on PILOT-9: In Progress/);
    transitions = required;
    statuses = required.filter((name) => name !== 'Blocked');
    const missingStatus = await inspect();
    assert.equal(missingStatus[0].code, 'jira-transitions-unavailable');
    assert.match(missingStatus[0].detail, /Task: Blocked/);
    statuses = required;
    transitions = ['Done', 'Blocked'];
    const missingTransition = await inspect();
    assert.equal(missingTransition[0].code, 'jira-transitions-unavailable');
    assert.match(missingTransition[0].detail, /PILOT-9.*Awaiting Human, Failed, Cancelled/);
  } finally {
    globalThis.fetch = original;
  }
});
