import assert from 'node:assert/strict';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, Connection } from '@temporalio/client';
import { ApplicationFailure } from '@temporalio/common';
import { Context } from '@temporalio/activity';
import { NativeConnection, Worker } from '@temporalio/worker';
import { Pool } from 'pg';
import { createRunRecoveryActivities } from '/app/dist/run-recovery-activities.js';
import { createWorkflowStepControlActivities } from '/app/dist/emergency-controls-activities.js';
import { jiraRunStore } from '/app/dist/jira-runs.js';
import { createTaskPlan, taskPlanSha256 } from '/app/dist/planner.js';
import { decisionUpdateName } from '/app/dist/human-decision.js';
import { createActivities } from '/app/dist/activities.js';
import { decisionStore } from '/app/dist/decision-store.js';
import { TelemetryExporter } from '/app/dist/telemetry.js';
import { withWorkerTelemetry } from '/app/dist/worker-telemetry.js';

const baseUrl = process.env.API_URL ?? 'http://api:3000';
const databaseUrl = process.env.DATABASE_URL ?? 'postgresql://erwin:local-postgres@postgres:5432/erwin';
const temporalAddress = process.env.TEMPORAL_ADDRESS ?? 'temporal:7233';
const suffix = randomInt(1, 1_000_000_000);

const serviceToken = process.env.ERWIN_TEST_SERVICE_TOKEN || 'local-erwin-service-token';

async function request(path, body, token = serviceToken, method = body ? 'POST' : 'GET') {
  const response = await fetch(baseUrl + path, {
    signal: AbortSignal.timeout(10_000),
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    method,
    ...(body && {
      body: JSON.stringify(body),
    }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function until(read, predicate, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  do {
    last = await read();
    if (predicate(last)) return last;
    await delay(200);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for condition. Last value: ${JSON.stringify(last)}`);
}

async function readRecovery(jiraKey, run) {
  const res = await request(`/runs/${jiraKey}/${run}/recovery`);
  assert.equal(res.status, 200);
  return res.body;
}

const pool = new Pool({ connectionString: databaseUrl });
const clientConnection = await Connection.connect({ address: temporalAddress });
const client = new Client({ connection: clientConnection });
const workerConnection = await NativeConnection.connect({ address: temporalAddress });

// An actual local HTTP receiver observes OTLP from the real Temporal worker.
// A 503 models a disconnected collector without changing workflow activities.
const collectorBatches = [];
let collectorAvailable = true;
const collector = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  assert.equal(req.url, '/v1/traces');
  collectorBatches.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  res.writeHead(collectorAvailable ? 200 : 503, { 'content-type': 'application/json' });
  res.end('{}');
});
await new Promise(resolve => collector.listen(0, '127.0.0.1', resolve));
const exporter = new TelemetryExporter(`http://127.0.0.1:${collector.address().port}/v1/traces`);
const privateFixture = 'synthetic-private-' + randomUUID();
const spans = () => collectorBatches.flatMap(batch => batch.resourceSpans.flatMap(resource => resource.scopeSpans.flatMap(scope => scope.spans)));
const attribute = (span, key) => span.attributes.find(attribute => attribute.key === key)?.value;
const traceSpans = (reference) => spans().filter(span => attribute(span, 'erwin.task.reference')?.stringValue === reference);
const scopedTokens = [];

const jiraKey = `JREC-${suffix}`;
const restartKey = `JRST-${suffix}`;
const taskQueue = `jira-recovery-e2e-${suffix}`;
const recoveryActivities = createRunRecoveryActivities(pool, undefined);
const jiraRuns = jiraRunStore(pool);

const initialDescription = 'Implement real Jira recovery routing.\n\nAcceptance criteria:\n- Route to active execution';
const liveDescriptions = new Map([
  [jiraKey, initialDescription],
  [restartKey, 'Restartable Jira Run.\n\nAcceptance criteria:\n- Restart cleanly from plan'],
]);
const planShasByKey = new Map();
const planRequests = new Map();
const failImplementOnce = new Set([jiraKey, restartKey]);
let injectedLiveScopeChange = false;
let mergedCount = 0;
let prApprovalCounter = 0;
const discussionHead = 'd'.repeat(40);
let discussionIssued = false;
let discussionLive = true;
let discussionCorrections = 0;
const realDecisionActivities = createActivities(pool);

const standards = {
  requiredSpecificationSections: ['Goal', 'Scope', 'Verification', 'Rollback'],
  plannerInstructions: ['Keep changes scoped'],
};

const activities = {
  ...createWorkflowStepControlActivities(pool),
  ...recoveryActivities,
  async admitJiraRun(run) {
    await jiraRuns.claim(run);
    return {
      baseUrl: 'https://jira.example.test',
      projectKey: run.jiraKey.split('-')[0],
      task: {
        title: `Real Jira Task ${run.jiraKey}`,
        description: liveDescriptions.get(run.jiraKey) ?? initialDescription,
        acceptanceCriteria: ['Route to active execution'],
        labels: run.jiraKey === jiraKey ? ['risk'] : [],
      },
    };
  },
  async releaseJiraRun(run) {
    await jiraRuns.release(run);
  },
  async projectJiraIntake() {},
  async recheckJiraTaskScope(run) {
    if (run.jiraKey === jiraKey && !injectedLiveScopeChange) {
      injectedLiveScopeChange = true;
      liveDescriptions.set(
        jiraKey,
        'Implement real Jira recovery routing.\n\nAcceptance criteria:\n- Route to active execution\n- Enforce pre-merge scope recheck',
      );
    }
    const description = liveDescriptions.get(run.jiraKey) ?? '';
    return {
      available: true,
      description,
      descriptionSha256: createHash('sha256').update(description, 'utf8').digest('hex'),
      cancelled: false,
    };
  },
  async recordRunWorkflowVersion() {},
  async pinRunAssignments() { return { status: 'pinned', notices: [] }; },
  async claimPendingReviewNotices() { return []; },
  async recordJiraIntakeStep() {},
  async reserveStepBudget() {
    return { status: 'reserved', warning: false, warnings: [], reservation: { reservedCostMicros: 100 } };
  },
  async settleStepBudget() {},
  async recordUnstartedStepFailure() {},
  async readRunMemoryContextPin() { return null; },
  async pinRunMemoryContext() { return null; },
  async simulateStep(run, _index, step, _scenario, task) {
    if (step === 'triage') {
      const requiresPlanApproval = Boolean(task?.labels?.includes('risk'));
      return {
        triageOutcome: {
          risk: {
            isRisky: false,
            requiresPlanApproval,
            reasons: requiresPlanApproval ? ['risk-label'] : [],
          },
          routing: { tier: 'mid', effort: 'medium', model: 'simulated', reason: 'test' },
        },
      };
    }
    return undefined;
  },
  async evaluateClarity() {
    return { waiting: false, assessment: { complete: true, missing: [], standards } };
  },
  async finishClarity(_run, _index, assessment, decision) {
    return { assessment, decision };
  },
  async failClarity() {},
  async produceTaskPlan(run, _index, task, planFixture, _clarity, requiredFiles, _forceReplan, planRejectionReasons) {
    const plan = createTaskPlan({
      jiraKey: run.jiraKey,
      task,
      standards,
      clarity: { action: null, answer: null },
      planFixture,
      requiredFiles,
      ...(planRejectionReasons?.length ? { planRejectionReasons } : {}),
    });
    const planSha256 = taskPlanSha256(plan);
    const list = planShasByKey.get(run.jiraKey) ?? [];
    list.push(planSha256);
    planShasByKey.set(run.jiraKey, list);
    return {
      record: { plan, planSha256, plannerMode: 'simulated' },
      reassessment: { mode: 'native', status: 'aligned', reasons: [] },
    };
  },
  async finishTaskPlan() {},
  async failTaskPlan() {},
  async recordHumanDecisionRequest(run, req) {
    const list = planRequests.get(run.jiraKey) ?? [];
    list.push(req);
    planRequests.set(run.jiraKey, list);
    if (req.gate === 'review-discussion') await realDecisionActivities.recordHumanDecisionRequest(run, req);
  },
  async notifyHumanDecision() {},
  async recordHumanDecision(run, decision) {
    if (decision.gate === 'review-discussion') await decisionStore(pool).recordHumanDecision(run, decision);
  },
  async writeAcceptanceTests() {
    return { status: 'skipped' };
  },
  async implementNativeChange(run) {
    if (failImplementOnce.has(run.jiraKey)) {
      failImplementOnce.delete(run.jiraKey);
      throw ApplicationFailure.nonRetryable(
        `Simulated implement failure for ${run.jiraKey}`,
        'SimulatedImplementFailure',
      );
    }
    return {
      status: 'succeeded',
      branch: `erwin/${run.jiraKey.toLowerCase()}-1`,
      pullRequest: { number: 101, url: `https://github.example.test/pr/${run.jiraKey}`, title: run.jiraKey },
    };
  },
  async failNativeImplementation() {},
  async verifyNativeChange() {
    return { status: 'verified', detail: 'CI green' };
  },
  async notifyVerificationEscalation() {},
  async reviewNativeChange(run, _index, _task, _plan, _tier, _sensitive, _refresh, decision) {
    if (run.jiraKey === jiraKey && !discussionIssued) {
      discussionIssued = true;
      return {
        status: 'blocked', currentRound: 1, detail: 'Needs Discussion',
        context: { changeEvidence: { headSha: discussionHead } },
        supervisorEscalation: { reason: 'needs-discussion' },
        rounds: [{ round: 1, review: { status: 'needs-discussion', summary: 'Which outcome is required?',
          findings: [{ severity: 'minor', location: { path: 'src/feature.ts', line: 2 }, detail: 'Clarify the requirement' }] } }],
      };
    }
    if (decision) {
      assert.equal(run.jiraKey, jiraKey);
      assert.equal(decision.gate, 'review-discussion');
      assert.equal(decision.revision, discussionHead);
      assert.equal(decision.decisionRound, 1);
      assert.equal(decision.action, 'grill');
      assert.equal(decision.reason, 'Clarify outcome A');
      discussionCorrections += 1;
    }
    return { status: 'approved', detail: 'LGTM', findings: [] };
  },
  async validateReviewDiscussionDecision(run, request) {
    return discussionLive && run.jiraKey === jiraKey && request.revision === discussionHead && request.decisionRound === 1;
  },
  async notifyIndependentReviewEscalation() {},
  async prepareNativePrApproval() {
    prApprovalCounter += 1;
    const revision = String(prApprovalCounter).padStart(40, 'a');
    return {
      status: 'ready',
      request: {
        gate: 'pr-approval',
        revision,
        reason: 'Approve PR',
        evidenceUrl: 'https://example.test/pr',
        actions: ['approve', 'reject'],
      },
      detail: 'PR ready',
    };
  },
  async watchNativePrApprovalRevision() {
    const ctx = Context.current();
    const timer = setInterval(() => {
      try { ctx.heartbeat(); } catch { /* cancelled */ }
    }, 200);
    try {
      await new Promise((resolvePromise) => {
        if (ctx.cancellationSignal.aborted) {
          resolvePromise(undefined);
          return;
        }
        ctx.cancellationSignal.addEventListener('abort', () => resolvePromise(undefined), { once: true });
      });
    } finally {
      clearInterval(timer);
    }
    return { status: 'unchanged' };
  },
  async recordNativePrApproval() {},
  async recordNativePrApprovalDecision(_run, decision) {
    return {
      status: 'recorded',
      record: {
        detail: 'Approved',
        approvedRevision: decision.revision,
        approvedBy: decision.actor,
      },
    };
  },
  async finishNativePrApproval() {},
  async validateNativePrApproval() {
    return {
      status: 'merge-ready',
      approvedRevision: String(prApprovalCounter).padStart(40, 'a'),
      detail: 'Approved',
    };
  },
  async invalidateNativePrApproval() {},
  async recheckTaskDescription() {
    return { status: 'unchanged', labels: [] };
  },
  async mergeNativeApprovedPr() {
    mergedCount += 1;
    return {
      status: 'merged',
      detail: 'Merged cleanly',
      mergeCommitSha: 'abcdef1234567890abcdef1234567890abcdef12',
      mergedAt: new Date().toISOString(),
    };
  },
  async correctMergeQueueConflict() {
    return { status: 'corrected', detail: 'No conflicts' };
  },
  async notifyMergeProtectionEscalation() {},
  async deployConfirmedMerge() { return { status: 'skipped', detail: 'No deploy label' }; },
  async recordDeploymentIntervention() {},
  async runPostMergeDeploy() { return { status: 'skipped' }; },
  async completePostMerge() { return { status: 'completed', detail: 'Post-merge complete' }; },
  async closeMergedRun() { return { status: 'closed', detail: 'Closed' }; },
  async captureRetroLessons() {},
  async consolidateMemoryOnTaskClose() {},
  async processAgentTaskProposals() {},
  async cleanupCancelledRun() {},
  async cleanupFailedRunArtifacts() {},
};

const worker = await Worker.create({
  connection: workerConnection,
  taskQueue,
  workflowsPath: resolve('/app/dist/workflows.js'),
  activities: withWorkerTelemetry(activities, exporter),
});
const workerRun = worker.run();

try {
  // Scenario A: real jiraLead with reasoned plan rejection, failed-step checkpoint recovery,
  // stale target rejection, formatting-only edit, pre-merge scope recheck, and undeliverable late edit.
  const workflowId = `jira-lead/${jiraKey}/1`;
  const handle = await client.workflow.start('jiraLead', {
    workflowId,
    taskQueue,
    args: [{ jiraKey, run: 1 }, 'U123456', baseUrl],
  });
  const executionId = handle.firstExecutionRunId;

  // 1. Reject round-1 plan with a reason -> must replan safely with new planSha256!
  await until(
    () => planRequests.get(jiraKey) ?? [],
    (reqs) => reqs.some((r) => r.gate === 'plan-approval'),
  );
  const firstPlanReq = (planRequests.get(jiraKey) ?? []).find((r) => r.gate === 'plan-approval');
  const rejectResult = await handle.executeUpdate(decisionUpdateName, {
    args: [{
      jiraKey,
      run: 1,
      executionId,
      gate: 'plan-approval',
      revision: firstPlanReq.revision,
      action: 'reject',
      actor: 'U123456',
      reason: 'Include rollback verification steps: ' + privateFixture,
    }],
  });
  assert.equal(rejectResult.status, 'accepted');

  await until(
    () => (planRequests.get(jiraKey) ?? []).filter((r) => r.gate === 'plan-approval'),
    (reqs) => reqs.length >= 2,
  );
  const planApprovalReqs = (planRequests.get(jiraKey) ?? []).filter((r) => r.gate === 'plan-approval');
  assert.notEqual(planApprovalReqs[0].revision, planApprovalReqs[1].revision);

  const approveRound2 = await handle.executeUpdate(decisionUpdateName, {
    args: [{
      jiraKey,
      run: 1,
      executionId,
      gate: 'plan-approval',
      revision: planApprovalReqs[1].revision,
      decisionRound: planApprovalReqs[1].decisionRound,
      action: 'approve',
      actor: 'U123456',
    }],
  });
  assert.equal(approveRound2.status, 'accepted');

  // 2. Wait for failed-step checkpoint on implement with stored jira-lead/... workflowId
  const waitingSnapshot = await until(
    () => readRecovery(jiraKey, 1),
    (snap) => snap.checkpoints.some((cp) => cp.kind === 'failed-step' && cp.step === 'implement' && cp.status === 'waiting'),
  );
  const failedCp = waitingSnapshot.checkpoints.find((cp) => cp.kind === 'failed-step' && cp.status === 'waiting');
  assert.equal(failedCp.workflowId, workflowId);
  assert.equal(failedCp.executionId, executionId);

  // Before recovery, the live exporter has emitted one joined trace with actual
  // Run/execution and Temporal activity context. Secret-shaped fixture inputs are
  // intentionally not included in the exported span payloads.
  await exporter.flush();
  await until(async () => traceSpans(jiraKey).some(span => attribute(span, 'erwin.activity.name')?.stringValue === 'openRecoveryCheckpoint'), Boolean);
  assert.equal(new Set(traceSpans(jiraKey).map(span => span.traceId)).size, 1);
  assert.ok(traceSpans(jiraKey).every(span => attribute(span, 'erwin.run')?.intValue === '1'));
  assert.ok(traceSpans(jiraKey).every(span => attribute(span, 'erwin.execution.id')?.stringValue === executionId));
  assert.ok(traceSpans(jiraKey).every(span => attribute(span, 'erwin.workflow.id')?.stringValue === workflowId));
  assert.ok(traceSpans(jiraKey).some(span => attribute(span, 'erwin.project.key')?.stringValue === 'JREC' && attribute(span, 'erwin.step.number') && attribute(span, 'erwin.attempt')));

  // Exercise the live API and PostgreSQL command ledger at the real waiting
  // checkpoint: no credential, read-only scope and unrelated Project all deny.
  for (const spec of [
    { role: 'viewer', scopes: ['api:read'], projectKeys: ['JREC'] },
    { role: 'operator', scopes: ['api:read', 'api:write'], projectKeys: ['ALPHA'] },
  ]) {
    const minted = await request('/api/auth/service-tokens', { name: `recovery-negative-${randomUUID()}`, ...spec });
    assert.equal(minted.status, 201);
    scopedTokens.push(minted.body);
  }
  const deniedCommand = `denied-recovery-${suffix}`;
  const recoveryPath = `/runs/${jiraKey}/1/recovery`;
  const deniedInput = { command: 'continue', actor: 'fixture-operator', commandId: deniedCommand, checkpointId: failedCp.checkpointId, executionId };
  assert.equal((await request(recoveryPath, deniedInput, null)).status, 401);
  assert.equal((await request(recoveryPath, deniedInput, scopedTokens[0].token)).status, 403);
  assert.equal((await request(recoveryPath, deniedInput, scopedTokens[1].token)).status, 403);
  assert.equal((await request(recoveryPath, undefined, scopedTokens[1].token)).status, 403);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM run_recovery_commands WHERE command_id=$1', [deniedCommand])).rows[0].count, 0);
  assert.ok((await readRecovery(jiraKey, 1)).checkpoints.some(cp => cp.checkpointId === failedCp.checkpointId && cp.status === 'waiting'));
  assert.equal(mergedCount, 0);

  // Make exporter failures real HTTP 503 responses while the recovery command
  // and implementation resume. The authoritative state must continue normally.
  const droppedBefore = exporter.dropped;
  collectorAvailable = false;

  // 3. Stale executionId MUST be rejected (HTTP 409)
  const staleCmd = await request(`/runs/${jiraKey}/1/recovery`, {
    command: 'continue',
    actor: 'U123456',
    channel: 'api',
    commandId: `stale-exec-${suffix}`,
    executionId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    checkpointId: failedCp.checkpointId,
  });
  assert.equal(staleCmd.status, 409);
  assert.equal(staleCmd.body.status, 'stale');

  // 4. Formatting-only edit MUST be ignored without replanning
  const fmtRes = await request(`/tasks/${jiraKey}/jira-edits`, {
    webhookEvent: 'jira:issue_updated',
    timestamp: Date.now(),
    user: { emailAddress: 'editor@example.com' },
    issue: {
      key: jiraKey,
      fields: {
        description: '## Implement real Jira recovery routing.\r\n\r\n**Acceptance criteria:**\r\n* Route to active execution',
        customfield_10001: 1,
      },
    },
    changelog: {
      id: `fmt-${suffix}`,
      items: [{
        field: 'description',
        fromString: initialDescription,
        toString: '## Implement real Jira recovery routing.\r\n\r\n**Acceptance criteria:**\r\n* Route to active execution',
      }],
    },
  });
  assert.equal(fmtRes.status, 202);
  assert.equal(fmtRes.body.ignoredFormattingOnly, true);
  assert.equal(fmtRes.body.descriptionChanged, false);

  // 5. Continue routes to active stored jira-lead/... execution
  const continueInput = {
    command: 'continue',
    actor: 'U123456',
    channel: 'api',
    commandId: `continue-jira-${suffix}`,
    executionId,
    checkpointId: failedCp.checkpointId,
  };
  const continueCmd = await request(recoveryPath, continueInput);
  assert.equal(continueCmd.status, 200, JSON.stringify(continueCmd.body));
  assert.equal(continueCmd.body.status, 'accepted');
  const duplicateContinue = await request(recoveryPath, continueInput);
  assert.equal(duplicateContinue.status, 200);
  assert.equal(duplicateContinue.body.status, 'duplicate');
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM run_recovery_commands WHERE command_id=$1', [continueInput.commandId])).rows[0].count, 1);

  // Discussion gate: the same Run is held, exact SHA/round is mandatory,
  // current-head validation precedes acceptance, no direct approval is offered.
  const discussionReq = await until(
    () => (planRequests.get(jiraKey) ?? []).find(r => r.gate === 'review-discussion'), Boolean,
  );
  assert.deepEqual(discussionReq.actions, ['grill', 'reject']);
  assert.equal(mergedCount, 0);
  assert.equal(discussionCorrections, 0);
  assert.equal((planRequests.get(jiraKey) ?? []).some(r => r.gate === 'pr-approval'), false);
  const discussionReply = { jiraKey, run:1, executionId, gate:discussionReq.gate,
    revision:discussionReq.revision, decisionRound:discussionReq.decisionRound,
    action:'grill',actor:'U123456',reason:'Clarify outcome A' };
  const submitDiscussion = reply => handle.executeUpdate(decisionUpdateName,{args:[reply]});
  assert.equal((await submitDiscussion({...discussionReply, revision:'e'.repeat(40)})).status,'stale');
  assert.equal((await submitDiscussion({...discussionReply, decisionRound:2})).status,'stale');
  assert.equal((await submitDiscussion({...discussionReply, actor:'U999999'})).status,'unauthorized');
  assert.equal((await submitDiscussion({...discussionReply,action:'approve'})).status,'invalid');
  discussionLive=false;
  assert.equal((await submitDiscussion(discussionReply)).status,'stale');
  assert.equal(discussionCorrections,0);
  discussionLive=true;
  const answers=await Promise.all([submitDiscussion(discussionReply),submitDiscussion(discussionReply)]);
  assert.equal(answers.filter(x=>x.status==='accepted').length,1);
  assert.ok(answers.every(x=>['accepted','duplicate','stale'].includes(x.status)));
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM human_decisions WHERE execution_id=$1 AND gate='review-discussion'`,[executionId])).rows[0].count,1);
  await until(()=>discussionCorrections,x=>x===1);
  assert.equal(mergedCount,0);

  // 6. Approve PR round 1 -> pre-merge scope recheck detects live Jira scope change -> replans BEFORE merge!
  await until(
    () => (planRequests.get(jiraKey) ?? []).filter((r) => r.gate === 'pr-approval'),
    (reqs) => reqs.length >= 1,
  );
  await exporter.flush();
  await until(async () => exporter.dropped, count => count > droppedBefore);
  collectorAvailable = true;
  const prReq1 = (planRequests.get(jiraKey) ?? []).find((r) => r.gate === 'pr-approval');
  await handle.executeUpdate(decisionUpdateName, {
    args: [{
      jiraKey,
      run: 1,
      executionId,
      gate: 'pr-approval',
      revision: prReq1.revision,
      action: 'approve',
      actor: 'U123456',
    }],
  });

  await until(
    () => (planRequests.get(jiraKey) ?? []).filter((r) => r.gate === 'plan-approval'),
    (reqs) => reqs.length >= 3,
  );
  assert.equal(mergedCount, 0, 'Merge must not execute before replanning changed scope');

  const planReq3 = (planRequests.get(jiraKey) ?? []).filter((r) => r.gate === 'plan-approval').at(-1);
  await handle.executeUpdate(decisionUpdateName, {
    args: [{
      jiraKey,
      run: 1,
      executionId,
      gate: 'plan-approval',
      revision: planReq3.revision,
      decisionRound: planReq3.decisionRound,
      action: 'approve',
      actor: 'U123456',
    }],
  });

  await until(
    () => (planRequests.get(jiraKey) ?? []).filter((r) => r.gate === 'pr-approval'),
    (reqs) => reqs.length >= 2,
  );
  const prReq2 = (planRequests.get(jiraKey) ?? []).filter((r) => r.gate === 'pr-approval').at(-1);
  await handle.executeUpdate(decisionUpdateName, {
    args: [{
      jiraKey,
      run: 1,
      executionId,
      gate: 'pr-approval',
      revision: prReq2.revision,
      decisionRound: prReq2.decisionRound,
      action: 'approve',
      actor: 'U123456',
    }],
  });

  await handle.result();
  assert.equal(mergedCount, 1);

  const finalRecovery = await readRecovery(jiraKey, 1);
  assert.ok(finalRecovery.events.some((e) => e.eventType === 'plan-rejection-replan'));
  assert.ok(finalRecovery.events.some((e) => e.eventType === 'replan-ignored-formatting'));
  assert.ok(finalRecovery.events.some((e) => e.eventType === 'scope-recheck-replan'));

  // 7. Undeliverable signal after workflow completion is reported (HTTP 409 + signal-delivery-failed)
  const lateEditRes = await request(`/tasks/${jiraKey}/jira-edits`, {
    webhookEvent: 'jira:issue_updated',
    timestamp: Date.now(),
    user: { emailAddress: 'editor@example.com' },
    issue: {
      key: jiraKey,
      fields: { description: 'Post-completion scope edit', customfield_10001: 1 },
    },
    changelog: {
      id: `late-${suffix}`,
      items: [{ field: 'description', fromString: initialDescription, toString: 'Post-completion scope edit' }],
    },
  });
  assert.equal(lateEditRes.status, 409);
  assert.equal(lateEditRes.body.delivered, false);
  assert.equal(lateEditRes.body.undeliverableSignals.length, 1);
  const afterLate = await readRecovery(jiraKey, 1);
  assert.ok(afterLate.events.some((e) => e.eventType === 'signal-delivery-failed'));

  // Scenario B: real jiraLead restart-from-plan recovery + delayed meaningful edit signal
  const restartHandle = await client.workflow.start('jiraLead', {
    workflowId: `jira-lead/${restartKey}/1`,
    taskQueue,
    args: [{ jiraKey: restartKey, run: 1 }, 'U123456', baseUrl],
  });
  const restartSnap = await until(
    () => readRecovery(restartKey, 1),
    (snap) => snap.checkpoints.some((cp) => cp.kind === 'failed-step' && cp.status === 'waiting'),
  );
  const restartCp = restartSnap.checkpoints.find((cp) => cp.kind === 'failed-step' && cp.status === 'waiting');

  // Send delayed meaningful Jira edit while paused at failed-step checkpoint -> routed to active jira-lead/... execution!
  const delayedEditRes = await request(`/tasks/${restartKey}/jira-edits`, {
    webhookEvent: 'jira:issue_updated',
    timestamp: Date.now(),
    user: { emailAddress: 'editor@example.com' },
    issue: {
      key: restartKey,
      fields: {
        description: 'Restartable Jira Run.\n\nAcceptance criteria:\n- Restart cleanly from plan\n- Include delayed edit',
        customfield_10001: 1,
      },
    },
    changelog: {
      id: `delayed-${suffix}`,
      items: [{
        field: 'description',
        fromString: liveDescriptions.get(restartKey),
        toString: 'Restartable Jira Run.\n\nAcceptance criteria:\n- Restart cleanly from plan\n- Include delayed edit',
      }],
    },
  });
  assert.equal(delayedEditRes.status, 202, JSON.stringify(delayedEditRes.body));
  assert.equal(delayedEditRes.body.delivered, true);
  assert.equal(delayedEditRes.body.workflowId, `jira-lead/${restartKey}/1`);
  liveDescriptions.set(
    restartKey,
    'Restartable Jira Run.\n\nAcceptance criteria:\n- Restart cleanly from plan\n- Include delayed edit',
  );

  const restartCmd = await request(`/runs/${restartKey}/1/recovery`, {
    command: 'restart-from-plan',
    actor: 'U123456',
    channel: 'api',
    commandId: `restart-jira-${suffix}`,
    executionId: restartHandle.firstExecutionRunId,
    checkpointId: restartCp.checkpointId,
  });
  assert.equal(restartCmd.status, 200, JSON.stringify(restartCmd.body));
  assert.equal(restartCmd.body.status, 'accepted');

  await until(
    () => (planRequests.get(restartKey) ?? []).filter((r) => r.gate === 'pr-approval'),
    (reqs) => reqs.length >= 1,
  );
  const restartPrReq = (planRequests.get(restartKey) ?? []).find((r) => r.gate === 'pr-approval');
  await restartHandle.executeUpdate(decisionUpdateName, {
    args: [{
      jiraKey: restartKey,
      run: 1,
      executionId: restartHandle.firstExecutionRunId,
      gate: 'pr-approval',
      revision: restartPrReq.revision,
      action: 'approve',
      actor: 'U123456',
    }],
  });
  await restartHandle.result();
  assert.ok((planShasByKey.get(restartKey) ?? []).length >= 2, 'restart-from-plan must re-run plan');
  const restartRecovery = await readRecovery(restartKey, 1);
  assert.ok(restartRecovery.events.some((e) => e.eventType === 'replan-queued'));
  assert.ok(restartRecovery.events.some((e) => e.eventType === 'replan-executed'));

  await exporter.flush();
  const trace = traceSpans(jiraKey);
  assert.ok(trace.some(span => attribute(span, 'erwin.activity.name')?.stringValue === 'mergeNativeApprovedPr'));
  assert.equal(new Set(trace.map(span => span.traceId)).size, 1);
  assert.ok(exporter.dropped > 0, 'collector outage must be observed');
  const serialized = JSON.stringify(collectorBatches);
  for (const sensitive of [privateFixture, serviceToken, ...scopedTokens.map(token => token.token)]) {
    assert.ok(!serialized.includes(sensitive), 'telemetry exposed private fixture data');
  }
  assert.equal(mergedCount, 2, 'exactly one fixture merge per real Run');
  console.log('JIRA_RECOVERY_COMPOSE_OK');
  console.log('JIRA_RECOVERY_CONTRACT_OK: denied requests left no command; duplicate admitted once; collector outage did not interrupt either Run; joined and redacted trace');
} finally {
  worker.shutdown();
  await workerRun.catch(() => undefined);
  await exporter.flush();
  await new Promise(resolve => collector.close(resolve));
  for (const token of scopedTokens) await request(`/api/auth/service-tokens/${encodeURIComponent(token.tokenId)}`, undefined, serviceToken, 'DELETE').catch(() => undefined);
  await workerConnection.close();
  await clientConnection.close();
  await pool.end();
}
