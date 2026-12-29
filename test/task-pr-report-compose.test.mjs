import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const baseUrl = process.env.ERWIN_API_URL ?? 'http://127.0.0.1:3000';

async function api(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function psql(sql, user = 'erwin') {
  const { stdout } = await execFileAsync('docker', [
    'compose', 'exec', '-T', 'postgres',
    'psql', '-U', user, '-d', 'erwin', '-v', 'ON_ERROR_STOP=1', '-tA', '-c', sql,
  ]);
  return stdout.trim();
}

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function sqlJson(value) {
  return `${sqlLiteral(JSON.stringify(value))}::jsonb`;
}

test('Task and PR outcome reporting API reconciles successful Run, failed Run, and reopened Task across projects without double counting', async () => {
  const id = randomInt(1000, 999_999);
  const projectA = `RPTA${id % 900 + 100}`;
  const projectB = `RPTB${id % 900 + 100}`;
  const successKey = `${projectA}-${id}`;
  const failedKey = `${projectB}-${id}`;
  const reopenedKey = `${projectA}-${id + 1}`;

  const execSuccess = randomUUID();
  const execFailed = randomUUID();
  const execReopen1 = randomUUID();
  const execReopen2 = randomUUID();

  const sha1 = '1'.repeat(40);
  const sha2 = '2'.repeat(40);
  const sha3 = '3'.repeat(40);
  const sha4 = '4'.repeat(40);
  const planSha = 'a'.repeat(64);
  const bundleSha = 'b'.repeat(64);
  const memFp = 'c'.repeat(64);

  const globalAcct = `global:rpt-${id}`;
  const projAAcct = `project:${projectA}:${id}`;
  const projBAcct = `project:${projectB}:${id}`;
  const taskSuccessAcct = `task:${successKey}:${id}`;
  const taskFailedAcct = `task:${failedKey}:${id}`;
  const taskReopenAcct = `task:${reopenedKey}:${id}`;

  const setupSql = `
    INSERT INTO budget_accounts (account_id, scope, parent_account_id, initial_ceiling_micros, ceiling_micros)
    VALUES
      (${sqlLiteral(globalAcct)}, 'global', NULL, 100000000, 100000000),
      (${sqlLiteral(projAAcct)}, 'project', ${sqlLiteral(globalAcct)}, 50000000, 50000000),
      (${sqlLiteral(projBAcct)}, 'project', ${sqlLiteral(globalAcct)}, 50000000, 50000000),
      (${sqlLiteral(taskSuccessAcct)}, 'task', ${sqlLiteral(projAAcct)}, 10000000, 10000000),
      (${sqlLiteral(taskFailedAcct)}, 'task', ${sqlLiteral(projBAcct)}, 10000000, 10000000),
      (${sqlLiteral(taskReopenAcct)}, 'task', ${sqlLiteral(projAAcct)}, 10000000, 10000000);

    -- 1. Successful Run (${successKey} Run 1)
    INSERT INTO task_scheduler_events (jira_key, run, event, detail)
    VALUES (
      ${sqlLiteral(successKey)}, 1, 'jira-blocker-updated',
      ${sqlJson({ jiraKey: successKey, status: 'ready', transitionedTo: 'ready', occurredAt: '2026-12-20T09:55:00.000Z' })}
    );

    INSERT INTO jira_runs (jira_key, run, execution_id, admitted_at)
    VALUES (${sqlLiteral(successKey)}, 1, ${sqlLiteral(execSuccess)}, '2026-12-20T10:00:00.000Z');

    INSERT INTO lead_events (jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail)
    VALUES
      (${sqlLiteral(successKey)}, 1, ${sqlLiteral(`lead/${successKey}/1`)}, ${sqlLiteral(execSuccess)}, 1, 'intake', 'started', '2026-12-20T10:01:00.000Z', NULL, false, 'Started'),
      (${sqlLiteral(successKey)}, 1, ${sqlLiteral(`lead/${successKey}/1`)}, ${sqlLiteral(execSuccess)}, 1, 'intake', 'succeeded', '2026-12-20T10:01:10.000Z', 10000, false, 'Done'),
      (${sqlLiteral(successKey)}, 1, ${sqlLiteral(`lead/${successKey}/1`)}, ${sqlLiteral(execSuccess)}, 5, 'implement', 'started', '2026-12-20T10:01:10.000Z', NULL, false, 'Started'),
      (${sqlLiteral(successKey)}, 1, ${sqlLiteral(`lead/${successKey}/1`)}, ${sqlLiteral(execSuccess)}, 5, 'implement', 'succeeded', '2026-12-20T10:11:10.000Z', 600000, false, 'Done'),
      (${sqlLiteral(successKey)}, 1, ${sqlLiteral(`lead/${successKey}/1`)}, ${sqlLiteral(execSuccess)}, 7, 'independent-review', 'started', '2026-12-20T10:11:10.000Z', NULL, false, 'Started'),
      (${sqlLiteral(successKey)}, 1, ${sqlLiteral(`lead/${successKey}/1`)}, ${sqlLiteral(execSuccess)}, 7, 'independent-review', 'succeeded', '2026-12-20T10:16:10.000Z', 300000, false, 'Done'),
      (${sqlLiteral(successKey)}, 1, ${sqlLiteral(`lead/${successKey}/1`)}, ${sqlLiteral(execSuccess)}, 11, 'close', 'started', '2026-12-20T10:26:10.000Z', NULL, false, 'Started'),
      (${sqlLiteral(successKey)}, 1, ${sqlLiteral(`lead/${successKey}/1`)}, ${sqlLiteral(execSuccess)}, 11, 'close', 'succeeded', '2026-12-20T10:26:20.000Z', 10000, false, 'Closed');

    INSERT INTO run_pinned_versions (jira_key, run, workflow_id, execution_id, rules_version, skills_version, prompts_version, routing_version, bundle_sha256, pinned_bundle)
    VALUES (${sqlLiteral(successKey)}, 1, ${sqlLiteral(`lead/${successKey}/1`)}, ${sqlLiteral(execSuccess)}, 'v1', 'v1', 'v1', 'v1', ${sqlLiteral(bundleSha)}, '{}'::jsonb);

    INSERT INTO triage_decisions (jira_key, run, workflow_id, execution_id, decision_point, rules_version, skills_version, prompts_version, routing_version, bundle_sha256, inputs, outcome)
    VALUES (
      ${sqlLiteral(successKey)}, 1, ${sqlLiteral(`lead/${successKey}/1`)}, ${sqlLiteral(execSuccess)}, 'triage', 'v1', 'v1', 'v1', 'v1', ${sqlLiteral(bundleSha)}, '{}'::jsonb,
      ${sqlJson({
        workType: 'feature',
        risk: { isRisky: false, label: null },
        executionMode: { mode: 'native', provisional: false },
        routing: { requestedTier: 'mid', tier: 'mid', effort: 'medium', model: 'claude-sonnet-4-5', provider: 'anthropic' },
      })}
    );

    INSERT INTO step_budget_reservations (
      reservation_id, jira_key, run, step_number, step, task_account_id,
      estimated_cost_micros, reserved_cost_micros, actual_cost_micros, status, terminal_outcome, settled_at,
      provider, model, input_tokens, output_tokens
    ) VALUES
      (${sqlLiteral(`res-${id}-s-impl`)}, ${sqlLiteral(successKey)}, 1, 5, 'implement', ${sqlLiteral(taskSuccessAcct)}, 500000, 500000, 450000, 'settled', 'succeeded', '2026-12-20T10:11:10.000Z', 'anthropic', 'claude-sonnet-4-5', 30000, 10000),
      (${sqlLiteral(`res-${id}-s-rev`)}, ${sqlLiteral(successKey)}, 1, 7, 'independent-review', ${sqlLiteral(taskSuccessAcct)}, 200000, 200000, 150000, 'settled', 'succeeded', '2026-12-20T10:16:10.000Z', 'openai', 'gpt-5.1-codex', 15000, 5000);

    INSERT INTO implementation_runs (jira_key, run, workflow_id, execution_id, mode, status, plan_sha256, pull_request, model_usage)
    VALUES (
      ${sqlLiteral(successKey)}, 1, ${sqlLiteral(`lead/${successKey}/1`)}, ${sqlLiteral(execSuccess)}, 'native', 'succeeded', ${sqlLiteral(planSha)},
      ${sqlJson({ number: 101, url: 'https://github.com/example/a/pull/101', title: 'Add feature', branch: 'erwin/feat', headSha: sha1, repository: 'example/a', changedFiles: ['src/a.ts'], linesAdded: 40, linesDeleted: 5 })},
      ${sqlJson({ inputTokens: 30000, outputTokens: 10000, costMicros: 450000 })}
    );

    INSERT INTO verification_runs (jira_key, run, workflow_id, execution_id, mode, status, current_round, base_effort, pull_request, rounds)
    VALUES (
      ${sqlLiteral(successKey)}, 1, ${sqlLiteral(`lead/${successKey}/1`)}, ${sqlLiteral(execSuccess)}, 'native', 'verified', 1, 'medium',
      ${sqlJson({ number: 101, url: 'https://github.com/example/a/pull/101', title: 'Add feature', branch: 'erwin/feat' })},
      ${sqlJson([{ round: 1, assessment: { headSha: sha1, status: 'passed', failures: [] } }])}
    );

    INSERT INTO independent_review_runs (jira_key, run, workflow_id, execution_id, mode, status, current_round, implementation_provider, implementation_tier, reviewer_provider, reviewer_tier, pull_request, rounds)
    VALUES (
      ${sqlLiteral(successKey)}, 1, ${sqlLiteral(`lead/${successKey}/1`)}, ${sqlLiteral(execSuccess)}, 'native', 'approved', 1, 'anthropic', 'mid', 'openai', 'mid',
      ${sqlJson({ number: 101, url: 'https://github.com/example/a/pull/101', title: 'Add feature', branch: 'erwin/feat' })},
      ${sqlJson([{ round: 1, implementationTier: 'mid', reviewerTier: 'mid', review: { status: 'approved', findings: [{ severity: 'note', location: { path: 'src/a.ts' }, detail: 'LGTM' }] }, correction: null }])}
    );

    INSERT INTO human_decision_requests (jira_key, run, execution_id, gate, revision, decision_round, requested_at)
    VALUES (${sqlLiteral(successKey)}, 1, ${sqlLiteral(execSuccess)}, 'pr-approval', ${sqlLiteral(sha1)}, 1, '2026-12-20T10:16:10.000Z');

    INSERT INTO human_decisions (jira_key, run, execution_id, gate, revision, decision_round, actor, action, reason, decided_at)
    VALUES (${sqlLiteral(successKey)}, 1, ${sqlLiteral(execSuccess)}, 'pr-approval', ${sqlLiteral(sha1)}, 1, 'U_SUP', 'approve', NULL, '2026-12-20T10:21:10.000Z');

    INSERT INTO pr_approval_runs (jira_key, run, workflow_id, execution_id, status, current_round, pull_request, rounds, approved_revision, approved_by)
    VALUES (
      ${sqlLiteral(successKey)}, 1, ${sqlLiteral(`lead/${successKey}/1`)}, ${sqlLiteral(execSuccess)}, 'approved', 1,
      ${sqlJson({ number: 101, url: 'https://github.com/example/a/pull/101', title: 'Add feature', branch: 'erwin/feat' })},
      ${sqlJson([{ round: 1, revision: sha1, requestedAt: '2026-12-20T10:16:10.000Z', status: 'approved', decision: { actor: 'U_SUP', action: 'approve', reason: null, decidedAt: '2026-12-20T10:21:10.000Z' } }])},
      ${sqlLiteral(sha1)}, 'U_SUP'
    );

    INSERT INTO post_merge_runs (jira_key, run, workflow_id, execution_id, status, merge_event, deployment, metrics, documentation_changes, retro_proposals, links, summary, report_sha256, jira_sync)
    VALUES (
      ${sqlLiteral(successKey)}, 1, ${sqlLiteral(`lead/${successKey}/1`)}, ${sqlLiteral(execSuccess)}, 'closed',
      ${sqlJson({ eventId: `merge-evt-${id}-s`, repository: 'example/a', pullRequest: { number: 101, url: 'https://github.com/example/a/pull/101', title: 'Add feature', branch: 'erwin/feat', headSha: sha1 }, mergedRevision: sha1, mergeCommitSha: sha2, mergedAt: '2026-12-20T10:25:00.000Z', observedAt: '2026-12-20T10:25:01.000Z' })},
      ${sqlJson({ required: false, status: 'skipped', detail: 'none', url: null })},
      ${sqlJson({ changedFiles: ['src/a.ts'], outcome: 'merged' })},
      '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, 'Run summary', ${sqlLiteral(planSha)}, '{}'::jsonb
    );

    INSERT INTO memory_proposal_events (jira_key, run, workflow_id, execution_id, proposal_fingerprint, proposal_kind, memory_type, scope, project_key, target_path, category, title, lesson, evidence, source_kind, written_by)
    VALUES (${sqlLiteral(successKey)}, 1, ${sqlLiteral(`lead/${successKey}/1`)}, ${sqlLiteral(execSuccess)}, ${sqlLiteral(memFp)}, 'memory', 'semantic', 'project', ${sqlLiteral(projectA)}, 'memory/a.md', 'review-finding', 'Lesson 1', 'Keep reports deduplicated', '[{"kind":"review"}]'::jsonb, 'review', 'code');

    -- 2. Failed Run (${failedKey} Run 1)
    INSERT INTO lead_events (jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail)
    VALUES
      (${sqlLiteral(failedKey)}, 1, ${sqlLiteral(`lead/${failedKey}/1`)}, ${sqlLiteral(execFailed)}, 5, 'implement', 'started', '2026-12-21T08:00:00.000Z', NULL, false, 'Started'),
      (${sqlLiteral(failedKey)}, 1, ${sqlLiteral(`lead/${failedKey}/1`)}, ${sqlLiteral(execFailed)}, 5, 'implement', 'succeeded', '2026-12-21T08:05:00.000Z', 300000, false, 'Done'),
      (${sqlLiteral(failedKey)}, 1, ${sqlLiteral(`lead/${failedKey}/1`)}, ${sqlLiteral(execFailed)}, 6, 'verify', 'started', '2026-12-21T08:05:00.000Z', NULL, false, 'Started'),
      (${sqlLiteral(failedKey)}, 1, ${sqlLiteral(`lead/${failedKey}/1`)}, ${sqlLiteral(execFailed)}, 6, 'verify', 'failed', '2026-12-21T08:15:00.000Z', 600000, false, 'CI failed after 3 rounds');

    INSERT INTO step_budget_reservations (
      reservation_id, jira_key, run, step_number, step, task_account_id,
      estimated_cost_micros, reserved_cost_micros, actual_cost_micros, status, terminal_outcome, settled_at,
      provider, model, input_tokens, output_tokens
    ) VALUES
      (${sqlLiteral(`res-${id}-f-impl`)}, ${sqlLiteral(failedKey)}, 1, 5, 'implement', ${sqlLiteral(taskFailedAcct)}, 300000, 300000, 250000, 'settled', 'succeeded', '2026-12-21T08:05:00.000Z', 'anthropic', 'claude-opus-4-5', 20000, 6000);

    INSERT INTO verification_runs (jira_key, run, workflow_id, execution_id, mode, status, current_round, base_effort, pull_request, rounds, supervisor_escalation)
    VALUES (
      ${sqlLiteral(failedKey)}, 1, ${sqlLiteral(`lead/${failedKey}/1`)}, ${sqlLiteral(execFailed)}, 'native', 'blocked', 3, 'high',
      ${sqlJson({ number: 202, url: 'https://github.com/example/b/pull/202', title: 'Fix bug', branch: 'erwin/fix' })},
      ${sqlJson([
        { round: 1, assessment: { headSha: sha3, status: 'failed', failures: [{ name: 'test', kind: 'tests', cause: 'check-failed', detail: 'fail' }] } },
        { round: 2, assessment: { headSha: sha3, status: 'failed', failures: [{ name: 'test', kind: 'tests', cause: 'check-failed', detail: 'fail' }] } },
        { round: 3, assessment: { headSha: sha3, status: 'failed', failures: [{ name: 'test', kind: 'tests', cause: 'check-failed', detail: 'fail' }] } },
      ])},
      ${sqlJson({ reason: 'verification-limit', detail: '3 rounds exhausted', surfacedAt: '2026-12-21T08:15:00.000Z' })}
    );

    -- 3. Reopened Task (${reopenedKey} Run 1 failed + Run 2 merged)
    INSERT INTO task_scheduler_events (jira_key, run, event, detail)
    VALUES
      (${sqlLiteral(reopenedKey)}, NULL, 'jira-blocker-updated', ${sqlJson({ jiraKey: reopenedKey, status: 'ready', occurredAt: '2026-12-22T08:50:00.000Z' })}),
      (${sqlLiteral(reopenedKey)}, NULL, 'jira-blocker-updated', ${sqlJson({ jiraKey: reopenedKey, status: 'ready', occurredAt: '2026-12-22T09:50:00.000Z' })});

    INSERT INTO lead_events (jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail)
    VALUES
      (${sqlLiteral(reopenedKey)}, 1, ${sqlLiteral(`lead/${reopenedKey}/1`)}, ${sqlLiteral(execReopen1)}, 5, 'implement', 'started', '2026-12-22T09:00:00.000Z', NULL, false, 'Started'),
      (${sqlLiteral(reopenedKey)}, 1, ${sqlLiteral(`lead/${reopenedKey}/1`)}, ${sqlLiteral(execReopen1)}, 5, 'implement', 'failed', '2026-12-22T09:05:00.000Z', 300000, false, 'Budget ceiling reached'),
      (${sqlLiteral(reopenedKey)}, 2, ${sqlLiteral(`lead/${reopenedKey}/2`)}, ${sqlLiteral(execReopen2)}, 5, 'implement', 'started', '2026-12-22T10:00:00.000Z', NULL, false, 'Started'),
      (${sqlLiteral(reopenedKey)}, 2, ${sqlLiteral(`lead/${reopenedKey}/2`)}, ${sqlLiteral(execReopen2)}, 5, 'implement', 'succeeded', '2026-12-22T10:10:00.000Z', 600000, false, 'Done'),
      (${sqlLiteral(reopenedKey)}, 2, ${sqlLiteral(`lead/${reopenedKey}/2`)}, ${sqlLiteral(execReopen2)}, 11, 'close', 'started', '2026-12-22T10:10:00.000Z', NULL, false, 'Started'),
      (${sqlLiteral(reopenedKey)}, 2, ${sqlLiteral(`lead/${reopenedKey}/2`)}, ${sqlLiteral(execReopen2)}, 11, 'close', 'succeeded', '2026-12-22T10:10:10.000Z', 10000, false, 'Closed');

    INSERT INTO step_budget_reservations (
      reservation_id, jira_key, run, step_number, step, task_account_id,
      estimated_cost_micros, reserved_cost_micros, actual_cost_micros, status, terminal_outcome, settled_at,
      provider, model, input_tokens, output_tokens
    ) VALUES
      (${sqlLiteral(`res-${id}-r1`)}, ${sqlLiteral(reopenedKey)}, 1, 5, 'implement', ${sqlLiteral(taskReopenAcct)}, 150000, 150000, 100000, 'settled', 'failed', '2026-12-22T09:05:00.000Z', 'anthropic', 'claude-sonnet-4-5', 8000, 2000),
      (${sqlLiteral(`res-${id}-r2`)}, ${sqlLiteral(reopenedKey)}, 2, 5, 'implement', ${sqlLiteral(taskReopenAcct)}, 400000, 400000, 350000, 'settled', 'succeeded', '2026-12-22T10:10:00.000Z', 'anthropic', 'claude-sonnet-4-5', 25000, 7000);

    INSERT INTO post_merge_runs (jira_key, run, workflow_id, execution_id, status, merge_event, deployment, metrics, documentation_changes, retro_proposals, links, summary, report_sha256, jira_sync)
    VALUES (
      ${sqlLiteral(reopenedKey)}, 2, ${sqlLiteral(`lead/${reopenedKey}/2`)}, ${sqlLiteral(execReopen2)}, 'closed',
      ${sqlJson({ eventId: `merge-evt-${id}-r2`, repository: 'example/a', pullRequest: { number: 303, url: 'https://github.com/example/a/pull/303', title: 'Reopened fix', branch: 'erwin/r2', headSha: sha4 }, mergedRevision: sha4, mergeCommitSha: sha4, mergedAt: '2026-12-22T10:10:00.000Z', observedAt: '2026-12-22T10:10:01.000Z' })},
      ${sqlJson({ required: false, status: 'skipped', detail: 'none', url: null })},
      ${sqlJson({ changedFiles: ['src/r2.ts'], outcome: 'merged' })},
      '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, 'Reopened summary', ${sqlLiteral(planSha)}, '{}'::jsonb
    );
  `;

  await psql(setupSql);

  // Record skill invocations via HTTP API (idempotent + rejects token attribution)
  const badSkill = await api(`/runs/${encodeURIComponent(successKey)}/1/skill-invocations`, {
    method: 'POST',
    body: JSON.stringify({
      idempotencyKey: `sk-bad-${id}`,
      stepNumber: 5,
      step: 'implement',
      role: 'implementer',
      skillName: 'test-driven-development',
      inputTokens: 500,
    }),
  });
  assert.equal(badSkill.status, 400);

  const rec1 = await api(`/runs/${encodeURIComponent(successKey)}/1/skill-invocations`, {
    method: 'POST',
    body: JSON.stringify({
      idempotencyKey: `sk-ok-${id}-1`,
      stepNumber: 5,
      step: 'implement',
      role: 'implementer',
      skillName: 'test-driven-development',
      model: 'claude-sonnet-4-5',
      provider: 'anthropic',
    }),
  });
  assert.equal(rec1.status, 201);

  // Duplicate delivery must NOT double count
  const rec1Dup = await api(`/runs/${encodeURIComponent(successKey)}/1/skill-invocations`, {
    method: 'POST',
    body: JSON.stringify({
      idempotencyKey: `sk-ok-${id}-1`,
      stepNumber: 5,
      step: 'implement',
      role: 'implementer',
      skillName: 'test-driven-development',
      model: 'claude-sonnet-4-5',
      provider: 'anthropic',
    }),
  });
  assert.equal(rec1Dup.status, 200);
  assert.equal(rec1Dup.body.status, 'duplicate');

  // Verify successful Run report
  const successRes = await api(`/reports/runs/${encodeURIComponent(successKey)}/1`);
  assert.equal(successRes.status, 200);
  assert.equal(successRes.body.taskStatistics.outcome, 'merged');
  assert.equal(successRes.body.taskStatistics.ciPassedFirstTime, true);
  assert.equal(successRes.body.taskStatistics.tokens.totalTokens, 60_000); // 40k + 20k, NOT double counted with implementation_runs.model_usage
  assert.equal(successRes.body.taskStatistics.costMicros, 600_000);
  assert.equal(successRes.body.taskStatistics.memoryProposals, 1);
  assert.equal(successRes.body.prReport.humanWaitingTimeMs, 300_000); // 5 min, NOT double counted across human_decision_requests + pr_approval_runs
  assert.equal(successRes.body.prReport.leadTimeMs, 1_800_000); // 10:25:00 - 09:55:00 (includes Ready queue before admission)
  assert.equal(successRes.body.skillInvocations.length, 1);
  assert.equal(successRes.body.skillInvocations[0].invocationCount, 1);
  assert.equal('totalTokens' in successRes.body.skillInvocations[0], false);
  assert.equal(successRes.body.reconciliation.reconciled, true);

  // Verify failed Run report
  const failedRes = await api(`/reports/runs/${encodeURIComponent(failedKey)}/1`);
  assert.equal(failedRes.status, 200);
  assert.equal(failedRes.body.taskStatistics.outcome, 'failed');
  assert.equal(failedRes.body.taskStatistics.failureCategory, 'deterministic');
  assert.equal(failedRes.body.taskStatistics.ciPassedFirstTime, false);
  assert.equal(failedRes.body.prReport.ciRuns, 3);
  assert.equal(failedRes.body.prReport.ciFailures, 3);
  assert.equal(failedRes.body.prReport.escalations.length, 1);
  assert.equal(failedRes.body.reconciliation.reconciled, true);

  // Verify reopened Task report across Run 1 (failed) and Run 2 (merged)
  const reopenedRes = await api(`/reports/tasks/${encodeURIComponent(reopenedKey)}`);
  assert.equal(reopenedRes.status, 200);
  assert.equal(reopenedRes.body.reopened, true);
  assert.equal(reopenedRes.body.runCount, 2);
  assert.equal(reopenedRes.body.latestOutcome, 'merged');
  assert.equal(reopenedRes.body.totals.tokens.totalTokens, 42_000); // 10k + 32k
  assert.equal(reopenedRes.body.totals.costMicros, 450_000); // 100k + 350k
  assert.equal(reopenedRes.body.runs[1].prReport.leadTimeMs, 1_200_000); // 10:10:00 - 09:50:00 (does NOT inherit Run 1's 08:50 Ready)
  assert.equal(reopenedRes.body.reconciliation.reconciled, true);

  // Verify cross-project report for Project A
  const projARes = await api(`/reports/outcomes?project=${encodeURIComponent(projectA)}`);
  assert.equal(projARes.status, 200);
  assert.equal(projARes.body.totals.runCount, 3); // successKey#1 + reopenedKey#1 + reopenedKey#2
  assert.equal(projARes.body.totals.taskCount, 2);
  assert.equal(projARes.body.totals.reopenedTaskCount, 1);
  assert.equal(projARes.body.totals.tokens.totalTokens, 102_000);
  assert.equal(projARes.body.totals.costMicros, 1_050_000);
  assert.equal(projARes.body.reconciliation.reconciled, true);
});
