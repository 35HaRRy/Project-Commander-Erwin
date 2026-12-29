import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

const baseUrl = process.env.ERWIN_API_URL ?? 'http://127.0.0.1:3000';
const githubStubUrl = process.env.GITHUB_STUB_URL ?? 'http://127.0.0.1:3100';
const actor = 'erwin-assignment-test-scorecard@example.test';

async function api(path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    signal: AbortSignal.timeout(20_000),
    ...(body !== undefined && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

function compose(...args) {
  return execFileSync('docker', ['compose', ...args], { encoding: 'utf8', timeout: 90_000 }).trim();
}

function psql(sql, user = 'erwin') {
  return compose('exec', '-T', 'postgres', 'psql', '-U', user, '-d', 'erwin', '-v', 'ON_ERROR_STOP=1', '-qtAc', sql);
}

function temporal(...args) {
  return compose('exec', '-T', 'temporal', 'temporal', ...args, '--address', 'temporal:7233');
}

function literal(value) {
  return `'${(typeof value === 'string' ? value : JSON.stringify(value)).replace(/'/g, "''")}'`;
}

function seedRun({ jiraKey, month, model, costMicros, account }) {
  const executionId = randomUUID();
  const identity = `${literal(jiraKey)}, 1, ${literal(`jira-lead/${jiraKey}/1`)}, ${literal(executionId)}`;
  const at = (time) => literal(`${month}-10T${time}.000Z`);
  const pullRequest = { number: 1, url: `https://github.com/example/scorecard/pull/${jiraKey}`, title: jiraKey, branch: 'erwin/test' };
  const event = (number, step, outcome, time, duration) => `(${identity}, ${number}, '${step}', '${outcome}', ${at(time)}, ${duration}, false, 'fixture')`;
  return `
    INSERT INTO lead_events (jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail)
    VALUES ${event(5, 'implement', 'started', '10:00:00', 'NULL')}, ${event(5, 'implement', 'succeeded', '10:10:00', 600000)},
      ${event(11, 'close', 'succeeded', '11:00:00', 1000)};
    INSERT INTO run_agent_assignment_pins (jira_key, run, role, agent, model, model_provider, source, assignment, validation)
    VALUES (${literal(jiraKey)}, 1, 'implementer', 'claude-code', ${literal(model)}, 'anthropic', 'default', '{}', '{}');
    INSERT INTO step_budget_reservations (reservation_id, jira_key, run, step_number, step, task_account_id,
      estimated_cost_micros, reserved_cost_micros, actual_cost_micros, status, terminal_outcome, settled_at, input_tokens, output_tokens)
    VALUES (${literal(`${jiraKey}-implement`)}, ${literal(jiraKey)}, 1, 5, 'implement', ${literal(account)},
      ${costMicros}, ${costMicros}, ${costMicros}, 'settled', 'succeeded', ${at('10:10:00')}, 100, 10);
    INSERT INTO implementation_runs (jira_key, run, workflow_id, execution_id, mode, status, plan_sha256, model_usage)
    VALUES (${identity}, 'native', 'succeeded', ${literal('b'.repeat(64))}, '{}');
    INSERT INTO verification_runs (jira_key, run, workflow_id, execution_id, mode, status, current_round, base_effort, pull_request, rounds)
    VALUES (${identity}, 'native', 'verified', 1, 'medium', ${literal(pullRequest)},
      ${literal([{ round: 1, assessment: { headSha: 'a', status: 'passed', failures: [] } }])});
    INSERT INTO post_merge_runs (jira_key, run, workflow_id, execution_id, status, merge_event, deployment, metrics,
      documentation_changes, retro_proposals, links, summary, report_sha256, jira_sync)
    VALUES (${identity}, 'closed', ${literal({ eventId: `scorecard-${jiraKey}`, pullRequest, mergedAt: `${month}-10T10:50:00.000Z` })},
      '{}', '{"outcome":"merged"}', '[]', '[]', '{}', 'fixture', ${literal('a'.repeat(64))}, '{}');`;
}

async function startRun(jiraKey) {
  const started = await api('/simulated-runs', {
    jiraKey, run: 1,
    task: { title: 'Scorecard routing check', description: 'Pins the active routing.', acceptanceCriteria: ['Pinned'] },
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const [pins, triage] = await Promise.all([api(`/runs/${jiraKey}/1/agent-assignments`), api(`/runs/${jiraKey}/1/triage`)]);
    if (pins.status === 200 && triage.body.decisions?.length) return { pins: pins.body.assignments, triage: triage.body };
    await delay(200);
  }
  return assert.fail(`${jiraKey} was not pinned and triaged`);
}

test('scheduled scorecards produce one proposal per month that activates only after approval and only for future Runs', async (t) => {
  if (Number(psql(`SELECT count(*) FROM agent_assignment_versions WHERE status = 'active' AND scope_type = 'global'`)) > 0) {
    t.skip('requires no active global assignment; refusing to replace operator routing');
    return;
  }
  const suffix = randomInt(10_000, 999_999);
  const project = `SC${suffix}`;
  let month;
  do {
    month = `${randomInt(1980, 2020)}-${String(randomInt(1, 13)).padStart(2, '0')}`;
  } while (psql(`SELECT count(*) FROM role_scorecards WHERE month = '${month}'`) !== '0');
  t.after(() => {
    psql(`UPDATE agent_assignment_versions SET status = 'superseded', superseded_at = clock_timestamp()
      WHERE created_by = ${literal(actor)} AND status <> 'superseded'`);
  });

  const account = `global:scorecard-${suffix}`;
  const seeds = Array.from({ length: 10 }, (_, index) => seedRun({
    jiraKey: `${project}-${index + 1}`, month, account,
    model: index < 5 ? 'Sonnet' : 'Haiku', costMicros: index < 5 ? 1000 : 400,
  }));
  const comparedKey = `${project}-1`;
  const versions = `${literal(comparedKey)}, 1, 'fixture', ${literal(randomUUID())}`;
  psql(`BEGIN;
    INSERT INTO budget_accounts (account_id, scope, initial_ceiling_micros, ceiling_micros) VALUES (${literal(account)}, 'global', 100000, 100000);
    ${seeds.join('\n')}
    INSERT INTO run_pinned_versions (jira_key, run, workflow_id, execution_id, rules_version, skills_version, prompts_version, routing_version, bundle_sha256, pinned_bundle)
    VALUES (${versions}, 'v1', 'v1', 'v1', 'v1', 'sha', '{}');
    INSERT INTO triage_decisions (jira_key, run, workflow_id, execution_id, decision_point, rules_version, skills_version, prompts_version, routing_version, bundle_sha256, inputs, outcome, decided_at)
    VALUES (${versions}, 'triage', 'v1', 'v1', 'v1', 'v1', 'sha', '{}', ${literal({
      risk: { isRisky: false }, executionMode: { mode: 'native' }, routing: { tier: 'mid', effort: 'medium', model: 'Sonnet' },
    })}, '${month}-10T09:00:00.000Z');
    COMMIT;`);

  const comparison = (decisionPoint, outcome) => api(`/runs/${comparedKey}/1/decision-comparisons`, {
    decisionPoint, outcome, evaluator: 'jev', evaluatorVersion: 'fixture-1', actor,
  });
  assert.equal((await comparison('execution-mode', { mode: 'native' })).status, 201);
  assert.equal((await comparison('execution-mode', { mode: 'native' })).status, 200);
  assert.equal((await comparison('execution-mode', { mode: 'subagent-driven' })).status, 409);
  assert.equal((await comparison('tier-routing', { tier: 'top', effort: 'high', model: 'Opus' })).body.agreed, false);
  assert.equal((await comparison('clarity-gate', { status: 'complete' })).status, 404);
  assert.equal((await comparison('execution-mode', { mode: 'other' })).status, 400);

  const schedule = temporal('schedule', 'describe', '--schedule-id', 'pc-erwin-role-scorecard-monthly');
  assert.match(schedule, /roleScorecardMonthlyWorkflow/);
  const execute = (id) => JSON.parse(temporal('workflow', 'execute', '--type', 'roleScorecardMonthlyWorkflow',
    '--task-queue', 'maintenance', '--workflow-id', `scorecard-${suffix}-${id}`,
    '--input', JSON.stringify({ month }), '--output', 'json')).result;
  const first = execute(1);
  const second = execute(2);
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.proposal.proposalId, first.proposal.proposalId);
  assert.equal(second.generatedAt, first.generatedAt);
  assert.equal(psql(`SELECT count(*) FROM routing_update_proposals WHERE month = '${month}'`), '1');
  assert.throws(() => psql(`UPDATE role_scorecards SET generated_by = 'x' WHERE month = '${month}'`, 'control_writer'));

  const stored = await api(`/role-scorecards/${month}`);
  assert.equal(stored.status, 200);
  const { scorecard, proposal } = stored.body;
  assert.equal(scorecard.executionPolicy, 'rule-based');
  assert.deepEqual(scorecard.rows.map((row) => [row.role, row.tier, row.model, row.costPerMergedPrMicros]), [
    ['implementer', 'cheap', 'Haiku', 400], ['implementer', 'mid', 'Sonnet', 1000],
  ]);
  const agreement = Object.fromEntries(scorecard.stage1Agreement.map((item) => [item.decisionPoint, item.evaluators[0]?.agreementRate ?? null]));
  assert.deepEqual(agreement, {
    'risk-classification': null, 'clarity-gate': null, 'execution-mode': 1, 'tier-routing': 0, 'execution-mode-reassessment': null,
  });
  assert.equal(proposal.status, 'proposed');
  assert.equal(proposal.assignments.implementer.model, 'Haiku');
  assert.equal(proposal.assignments.planner.model, 'Opus');

  const before = await startRun(`${project}-101`);
  assert.equal(before.pins.implementer.model, 'Sonnet');

  const number = 470_000 + (suffix % 100_000);
  const pullRequest = { url: `https://github.com/35HaRRy/Project-Commander-Erwin/pull/${number}`, number };
  const submit = (value) => api(`/routing-proposals/${proposal.proposalId}/submit`, { actor, pullRequest: value });
  const submissions = await Promise.all([submit(pullRequest), submit(pullRequest)]);
  assert.deepEqual(submissions.map((item) => item.status).sort(), [200, 201], JSON.stringify(submissions));
  assert.equal((await submit({ url: pullRequest.url.replace(String(number), String(number + 1)), number: number + 1 })).status, 409);
  assert.equal((await api('/agent-assignments/effective')).body.assignments.implementer.model, 'Sonnet');

  const activate = () => api(`/agent-assignment-changes/${proposal.proposalId}/activate`, {
    actor, approvedBy: 'erwin-owner', approvedAt: '2026-12-15T12:00:00.000Z', pullRequest,
  });
  assert.equal((await activate()).status, 422);
  const newerVersion = randomUUID();
  psql(`INSERT INTO agent_assignment_versions (version_id, scope_type, status, assignments, pull_request, created_by, activated_at)
    VALUES ('${newerVersion}', 'global', 'active', ${literal(proposal.baselineAssignments)}, '{}', ${literal(actor)}, clock_timestamp())`);
  const published = await fetch(`${githubStubUrl}/fixture/pulls/${number}/files`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: proposal.approvalArtifact.path, content: proposal.approvalArtifact.content }),
  });
  assert.equal(published.status, 204);
  const stale = await activate();
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.code, 'routing-baseline-changed');
  psql(`UPDATE agent_assignment_versions SET status = 'superseded' WHERE version_id = '${newerVersion}'`);
  const activated = await activate();
  assert.equal(activated.status, 200, JSON.stringify(activated.body));

  const after = await startRun(`${project}-102`);
  assert.equal(after.pins.implementer.model, 'Haiku');
  assert.equal(after.pins.implementer.sourceVersionId, proposal.proposalId);
  assert.equal((await api(`/runs/${project}-101/1/agent-assignments`)).body.assignments.implementer.model, 'Sonnet');
  const compareClarity = async (jiraKey, status) => {
    for (let attempt = 0; ; attempt += 1) {
      const compared = await api(`/runs/${jiraKey}/1/decision-comparisons`, {
        decisionPoint: 'clarity-gate', outcome: { status }, evaluator: 'jev', evaluatorVersion: 'fixture-1', actor,
      });
      if (compared.status !== 404 || attempt >= 50) return compared;
      await delay(200);
    }
  };
  const clear = await compareClarity(`${project}-102`, 'complete');
  assert.equal(clear.status, 201, JSON.stringify(clear.body));
  psql(`INSERT INTO human_decision_requests (jira_key, run, execution_id, gate, revision, decision_round, requested_at)
      VALUES (${literal(`${project}-2`)}, 1, '${randomUUID()}', 'clarity-gate', 'description', 1, '${month}-10T09:00:00.000Z');
    INSERT INTO lead_events (jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail)
      SELECT ${literal(`${project}-3`)}, 1, workflow_id, execution_id, 2, 'clarity-gate', 'failed', '${month}-10T09:00:00.000Z', 1, true,
        'Definition of Ready is incomplete and no supervisor is configured' FROM lead_events
      WHERE jira_key = ${literal(`${project}-3`)} AND step = 'close'`);
  for (const jiraKey of [`${project}-2`, `${project}-3`]) {
    const unclear = await compareClarity(jiraKey, 'complete');
    assert.equal(unclear.status, 201, JSON.stringify(unclear.body));
    assert.equal(unclear.body.agreed, false);
    assert.equal(psql(`SELECT to_char(decided_at AT TIME ZONE 'UTC', 'YYYY-MM') FROM stage1_decision_comparisons
      WHERE jira_key = ${literal(jiraKey)} AND decision_point = 'clarity-gate'`), month);
  }
  assert.deepEqual(after.triage.decisions[0].outcome, before.triage.decisions[0].outcome);
  assert.equal(after.triage.pinned.bundleSha256, before.triage.pinned.bundleSha256);
  assert.equal((await api(`/role-scorecards/${month}`)).body.proposal.status, 'active');
});

test('triggering the installed schedule twice stores one scorecard for the previous month', async () => {
  const now = new Date();
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const trigger = () => temporal('schedule', 'trigger', '--schedule-id', 'pc-erwin-role-scorecard-monthly', '--overlap-policy', 'AllowAll');
  const completed = () => Number(JSON.parse(temporal('workflow', 'count', '--query',
    "WorkflowType='roleScorecardMonthlyWorkflow' AND TemporalScheduledById='pc-erwin-role-scorecard-monthly' AND ExecutionStatus='Completed'",
    '--output', 'json')).count ?? 0);
  const baseline = completed();
  trigger();
  await delay(1_100);
  trigger();
  const deadline = Date.now() + 60_000;
  while (completed() < baseline + 2 && Date.now() < deadline) await delay(500);
  assert.equal(completed(), baseline + 2);
  assert.equal(psql(`SELECT count(*) FROM role_scorecards WHERE month = '${month}'`), '1');
  assert.equal(Number(psql(`SELECT count(*) FROM routing_update_proposals WHERE month = '${month}'`)) <= 1, true);
});

test('a month that has not ended is rejected', async () => {
  const result = await api('/role-scorecards', { actor, month: new Date().toISOString().slice(0, 7) });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'month-not-ended');
});
