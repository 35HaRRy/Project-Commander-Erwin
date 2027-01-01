import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { launchChromePage, untilBrowser } from './helpers/chrome-cdp.mjs';

const baseUrl = process.env.SIMULATION_URL ?? 'http://127.0.0.1:3000';
const suffix = randomInt(1, 1_000_000_000);
const execFileAsync = promisify(execFile);

function sqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

async function composeSql(sql) {
  await execFileAsync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-v', 'ON_ERROR_STOP=1', '-c', sql]);
}

let cachedComposeSessionToken = null;
async function ensureComposeSessionToken() {
  if (cachedComposeSessionToken) return cachedComposeSessionToken;
  const userId = randomUUID();
  const sessionId = randomUUID();
  const rawToken = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(rawToken).digest('hex');
  const csrfToken = randomBytes(24).toString('base64url');
  const email = `dashboard-compose-${suffix}@example.test`;
  await composeSql(`
    INSERT INTO auth_users (user_id, email, display_name, global_role, status)
    VALUES (${sqlLiteral(userId)}, ${sqlLiteral(email)}, 'Dashboard Compose Owner', 'owner', 'active');
    INSERT INTO auth_sessions (session_id, user_id, token_hash, csrf_token, provider, authenticated_at, last_active_at, expires_at)
    VALUES (${sqlLiteral(sessionId)}, ${sqlLiteral(userId)}, ${sqlLiteral(tokenHash)}, ${sqlLiteral(csrfToken)}, 'github', now(), now(), now() + interval '12 hours');
  `);
  cachedComposeSessionToken = rawToken;
  return rawToken;
}

async function launchAuthenticatedPage() {
  const token = await ensureComposeSessionToken();
  const page = await launchChromePage();
  await page.setCookie({ name: 'erwin_session', value: token, url: baseUrl, httpOnly: true, sameSite: 'Lax' });
  return page;
}

async function request(path, body) {
  const headers = { 'content-type': 'application/json' };
  const response = await fetch(baseUrl + path, {
    signal: AbortSignal.timeout(5_000),
    ...(body && {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }),
  });
  const text = await response.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, text };
}

async function until(read, predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const current = await read();
    if (predicate(current)) return current;
    await delay(200);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for the dashboard state');
}

test('compose serves the dashboard shell at queue, Project health, Agents & Subscriptions settings, and deep Task detail routes', async () => {
  for (const path of ['/dashboard/', '/dashboard/health', '/dashboard/settings/agents', '/dashboard/tasks/BETA-42/2']) {
    const response = await fetch(baseUrl + path, { signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /id="root"/);
  }
});

test('a real pending plan decision can be rejected once and duplicate replies are reported', async () => {
  const jiraKey = `DASH-${suffix}`;
  const input = {
    jiraKey,
    run: 1,
    supervisor: 'dashboard-supervisor',
    task: {
      title: 'Authorization dashboard test change',
      description: 'Synthetic risk-labelled Task used to exercise the real dashboard decision flow.',
      acceptanceCriteria: ['The plan decision appears in the queue and can be rejected once.'],
      labels: ['risk'],
      workType: 'standard-feature',
    },
  };
  const started = await request('/simulated-runs', input);
  assert.equal(started.status, 202);

  const queue = await until(
    async () => (await request('/api/dashboard/queue')).body,
    (body) => Array.isArray(body.items) && body.items.some((item) => item.jiraKey === jiraKey && item.gate === 'plan-approval'),
  );
  const pending = queue.items.find((item) => item.jiraKey === jiraKey && item.gate === 'plan-approval');
  assert.equal(pending.projectKey, 'DASH');
  assert.equal(pending.executionId, started.body.executionId);
  assert.ok(pending.waitingMs >= 0);
  assert.deepEqual(pending.actions, ['approve', 'reject']);

  const detail = await request(`/api/dashboard/tasks/${jiraKey}/1`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.status, 'Awaiting Human');
  assert.equal(detail.body.pendingDecision.revision, pending.revision);
  assert.equal(detail.body.plan.planSha256, pending.revision);
  assert.ok(detail.body.plan.plan.specification.length > 0);

  const reply = {
    jiraKey,
    run: 1,
    executionId: started.body.executionId,
    gate: pending.gate,
    revision: pending.revision,
    decisionRound: pending.decisionRound,
    actor: 'dashboard-supervisor',
    action: 'reject',
    reason: 'Synthetic dashboard rejection; no implementation should start.',
  };
  const rejected = await request('/api/dashboard/decisions', reply);
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.status, 'accepted');
  assert.equal(rejected.body.current.actor, 'service:local-dev-cli');

  await until(
    async () => (await request('/api/dashboard/queue')).body,
    (body) => Array.isArray(body.items) && !body.items.some((item) => item.jiraKey === jiraKey),
  );
  const duplicate = await request('/api/dashboard/decisions', reply);
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.status, 'duplicate');
  assert.equal(duplicate.body.current.actor, 'service:local-dev-cli');
  assert.equal(duplicate.body.current.reason, reply.reason);
});



test('browser-driven detail inspection rejects a real pending plan and returns to the queue', async (t) => {
  const jiraKey = `DASHUI-${suffix}`;
  const started = await request('/simulated-runs', {
    jiraKey,
    run: 1,
    supervisor: 'dashboard-supervisor',
    task: {
      title: 'Browser-driven dashboard decision test',
      description: 'Synthetic risk-labelled Task used to exercise the rendered React decision journey.',
      acceptanceCriteria: ['The supervisor inspects evidence, rejects with a reason and returns to the queue.'],
      labels: ['risk'],
      workType: 'standard-feature',
    },
  });
  assert.equal(started.status, 202);
  await until(
    async () => (await request('/api/dashboard/queue')).body,
    (body) => Array.isArray(body.items) && body.items.some((item) => item.jiraKey === jiraKey && item.gate === 'plan-approval'),
  );

  const page = await launchAuthenticatedPage();
  t.after(() => page.close());
  await page.navigate(`${baseUrl}/dashboard/`);
  await untilBrowser(page, `document.body.innerText.includes(${JSON.stringify(jiraKey)})`, 'the real pending plan in the rendered queue');
  await page.evaluate(`[...document.querySelectorAll('.project-filter button')].find((button) => button.textContent === 'DASHUI')?.click()`);
  await untilBrowser(page, `window.location.search.includes('project=DASHUI') && document.body.innerText.includes(${JSON.stringify(jiraKey)})`, 'the project-filtered queue');
  await page.evaluate(`document.querySelector('a[href*="/dashboard/tasks/${jiraKey}/1"]')?.click()`);
  await untilBrowser(page, `document.body.innerText.toLowerCase().includes('task detail') && document.body.innerText.includes(${JSON.stringify(jiraKey)})`, 'the rendered Task detail');
  await untilBrowser(page, `document.body.innerText.toLowerCase().includes('plan') && document.body.innerText.toLowerCase().includes('decision required')`, 'the evidence and decision controls');

  await page.evaluate(`document.querySelector('input[type="radio"][value="reject"]').click()`);
  await untilBrowser(page, `Boolean(document.querySelector('.decision-form textarea'))`, 'the rejection reason control');
  await page.evaluate(`(() => {
    const input = document.querySelector('.decision-form input[name="actor"]');
    const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    inputSetter.call(input, 'dashboard-supervisor');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const reason = document.querySelector('.decision-form textarea');
    const reasonSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    reasonSetter.call(reason, 'Browser-driven rejection; revise the evidence.');
    reason.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  // Rotate only this synthetic PostgreSQL session's CSRF token after the
  // browser has cached it. The decision must survive the pre-write rejection.
  const tokenHash = createHash('sha256').update(await ensureComposeSessionToken()).digest('hex');
  await composeSql(`UPDATE auth_sessions SET csrf_token = ${sqlLiteral(randomBytes(24).toString('base64url'))} WHERE token_hash = ${sqlLiteral(tokenHash)};`);
  await page.evaluate(`[...document.querySelectorAll('button')].find((button) => button.textContent.includes('Submit rejection'))?.click()`);
  await untilBrowser(page, `document.body.innerText.toLowerCase().includes('decision recorded')`, 'the accepted decision outcome');
  // The retried browser answer is the unique recorded decision, not a new
  // revision or a second write. Another authorized channel gets duplicate.
  const resolved = await until(
    async () => (await request(`/api/dashboard/tasks/${jiraKey}/1`)).body,
    body => body && !body.pendingDecision && body.plan?.planSha256,
  );
  const duplicate = await request('/api/dashboard/decisions', {
    jiraKey, run: 1, executionId: started.body.executionId,
    gate: 'plan-approval', revision: resolved.plan.planSha256, decisionRound: 1,
    actor: 'dashboard-supervisor', action: 'approve',
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.status, 'duplicate');
  assert.equal(duplicate.body.current.reason, 'Browser-driven rejection; revise the evidence.');

  await page.evaluate(`document.querySelector('.decision-panel .secondary-button')?.click()`);
  await untilBrowser(page, `document.querySelector('h1')?.textContent.includes('Decisions waiting')`, 'the return to the human queue');
  await untilBrowser(page, `!document.body.innerText.includes(${JSON.stringify(jiraKey)})`, 'the decided plan to leave the queue');
});


test('queue and detail expose elapsed evidence for a reviewed PR awaiting decision', async (t) => {
  const jiraKey = `DASHPR-${suffix}`;
  const executionId = randomUUID();
  const workflowId = `simulated-run-${jiraKey}-1`;
  const headSha = '0123456789abcdef0123456789abcdef01234567';
  const planSha256 = 'a5'.repeat(32);
  const requestedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const target = {
    number: 42,
    url: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/42',
    title: 'Reviewed dashboard PR evidence',
    branch: 'devin/reviewed-dashboard-evidence',
  };
  const rounds = [{
    round: 2,
    revision: headSha,
    requestedAt,
    status: 'awaiting-decision',
    evidence: {
      plan: {
        sha256: planSha256,
        specification: '## Goal\nExercise reviewed PR evidence.\n\n## Scope\nSynthetic dashboard data.\n\n## Verification\nQueue and Task detail expose the decision.',
        acceptanceCriteria: ['The reviewed PR appears with elapsed wait and evidence.'],
        intendedFiles: ['dashboard/src/App.tsx'],
        subtasks: [{ id: '1', title: 'Show reviewed PR evidence', detail: 'Display CI and review evidence.' }],
      },
      pullRequest: { ...target, headSha },
      ci: {
        status: 'verified',
        detail: 'Required checks passed.',
        currentRound: 1,
        verifiedHeadSha: headSha,
        requiredChecks: ['test'],
        rounds: [{ round: 1, assessment: { headSha, status: 'passing', detail: 'test passed' } }],
      },
      independentReview: {
        status: 'approved',
        detail: 'Independent review approved the exact head.',
        currentRound: 1,
        reviewedHeadSha: headSha,
        reviewerProvider: 'codex',
        reviewerTier: 'strongest',
        rounds: [{ round: 1, status: 'approved', detail: 'No findings.' }],
      },
    },
    decision: null,
    invalidatedAt: null,
    invalidationReason: null,
  }];
  t.after(async () => {
    await composeSql(`DELETE FROM pr_approval_runs WHERE jira_key = ${sqlLiteral(jiraKey)} AND run = 1;
      DELETE FROM human_decisions WHERE execution_id = ${sqlLiteral(executionId)};
      DELETE FROM lead_events WHERE execution_id = ${sqlLiteral(executionId)}`);
  });
  const insert = `INSERT INTO pr_approval_runs
    (jira_key, run, workflow_id, execution_id, status, current_round, pull_request, rounds,
     approved_revision, approved_by, detail)
    VALUES (${sqlLiteral(jiraKey)}, 1, ${sqlLiteral(workflowId)}, ${sqlLiteral(executionId)},
      'awaiting-decision', 2, ${sqlLiteral(JSON.stringify(target))}::jsonb, ${sqlLiteral(JSON.stringify(rounds))}::jsonb,
      NULL, NULL, 'Synthetic reviewed PR projection for dashboard verification');`;
  await composeSql(insert);

  const queue = await until(
    async () => (await request('/api/dashboard/queue')).body,
    (body) => Array.isArray(body.items) && body.items.some((item) => item.jiraKey === jiraKey && item.gate === 'pr-approval'),
  );
  const pending = queue.items.find((item) => item.jiraKey === jiraKey && item.gate === 'pr-approval');
  assert.equal(pending.kind, 'pr');
  assert.equal(pending.projectKey, 'DASHPR');
  assert.equal(pending.revision, headSha);
  assert.equal(pending.decisionRound, 2);
  assert.equal(pending.evidenceUrl, `/runs/${jiraKey}/1/pr-approval`);
  assert.ok(pending.waitingMs >= 59 * 60 * 1000, `expected elapsed wait, got ${pending.waitingMs}`);
  assert.match(pending.reason, /passed CI and independent review/);

  const detail = await request(`/api/dashboard/tasks/${jiraKey}/1`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.status, 'Awaiting Human');
  assert.equal(detail.body.currentStep, 'human-approval');
  assert.equal(detail.body.pendingDecision.revision, headSha);
  assert.equal(detail.body.prApproval.rounds[0].evidence.pullRequest.headSha, headSha);
  assert.equal(detail.body.prApproval.rounds[0].evidence.ci.status, 'verified');
  assert.equal(detail.body.prApproval.rounds[0].evidence.independentReview.status, 'approved');

  await composeSql(`INSERT INTO human_decisions
    (jira_key, run, execution_id, gate, revision, actor, action, reason, decided_at, decision_round)
    VALUES (${sqlLiteral(jiraKey)}, 1, ${sqlLiteral(executionId)}, 'pr-approval', ${sqlLiteral(headSha)},
      'dashboard-supervisor', 'reject', 'Already answered before the projection updated', clock_timestamp(), 2)`);
  const decidedQueue = await request('/api/dashboard/queue');
  assert.equal(decidedQueue.status, 200);
  assert.equal(decidedQueue.body.items.some((item) => item.jiraKey === jiraKey), false);

  await composeSql(`DELETE FROM human_decisions WHERE execution_id = ${sqlLiteral(executionId)}`);
  const stillVisible = await request('/api/dashboard/queue');
  assert.equal(stillVisible.body.items.some((item) => item.jiraKey === jiraKey), true);

  await composeSql(`INSERT INTO lead_events
    (jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail)
    VALUES (${sqlLiteral(jiraKey)}, 1, ${sqlLiteral(workflowId)}, ${sqlLiteral(executionId)},
      8, 'human-approval', 'succeeded', (${sqlLiteral(requestedAt)})::timestamptz - interval '1 minute', 0, false,
      'Synthetic prior approval before the reviewed head changed')`);
  const renewedQueue = await request('/api/dashboard/queue');
  assert.equal(renewedQueue.status, 200);
  assert.equal(renewedQueue.body.items.some((item) => item.jiraKey === jiraKey), true);
  await composeSql(`DELETE FROM lead_events WHERE execution_id = ${sqlLiteral(executionId)}`);

  await composeSql(`INSERT INTO lead_events
    (jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail)
    VALUES (${sqlLiteral(jiraKey)}, 1, ${sqlLiteral(workflowId)}, ${sqlLiteral(executionId)},
      9, 'merge-and-deploy', 'cancelled', clock_timestamp(), 0, false, 'Synthetic cancellation while reapproval was pending')`);
  const cancelledQueue = await until(
    async () => (await request('/api/dashboard/queue')).body,
    (body) => !body.items.some((item) => item.jiraKey === jiraKey),
  );
  assert.equal(cancelledQueue.items.some((item) => item.jiraKey === jiraKey), false);
});

test('browser-driven Agents & Subscriptions screen exercises real Fastify accounts, override preview, independence rejection, inheritance restore, and routing PR', async (t) => {
  const projectKey = `DASHSET${suffix % 100000}`;
  const prNumber = 900000 + (suffix % 99999);
  const prUrl = `https://github.com/35HaRRy/Project-Commander-Erwin/pull/${prNumber}`;
  t.after(async () => {
    await composeSql(`DELETE FROM agent_assignment_versions WHERE project_key = ${sqlLiteral(projectKey)}`);
  });

  const page = await launchAuthenticatedPage();
  t.after(() => page.close());
  await page.setViewport(1440, 1000);
  await page.navigate(`${baseUrl}/dashboard/settings/agents?project=${projectKey}`);

  await untilBrowser(page, `document.body.innerText.includes('Agents & Subscriptions')`, 'settings heading');
  await untilBrowser(page, `document.body.innerText.includes('When changes take effect')`, 'effective timing card');
  await untilBrowser(page, `document.body.innerText.includes('claude-code') && document.body.innerText.includes('codex')`, 'real bootstrapped accounts from Fastify');

  const fill = (selector, value) => page.evaluate(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const select = (selector, value) => page.evaluate(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const click = (label) => page.evaluate(`(() => {
    const target = [...document.querySelectorAll('a, button')].find((el) => el.textContent.trim() === ${JSON.stringify(label)} || el.getAttribute('aria-label') === ${JSON.stringify(label)});
    target?.click();
    return Boolean(target);
  })()`);

  await fill('input[name="operatorActor"]', 'dashboard-supervisor@example.test');

  // Switch to the Role assignments tab before previewing overrides
  await page.evaluate(`
    [...document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.includes('Role assignments'))?.click()
  `);
  await untilBrowser(page, `Boolean(document.querySelector('input[name="override-reviewer"]'))`, 'Role assignments tab editor');

  // Preview a same-provider Reviewer override against real Fastify -> rejected
  await page.evaluate(`document.querySelector('input[name="override-reviewer"]').click()`);
  await select('select[name="agent-reviewer"]', 'claude-code');
  await click('Preview override');
  await untilBrowser(page, `document.body.innerText.includes('reviewer-provider-not-independent')`, 'real Fastify independence rejection');

  // Restore Reviewer inheritance -> valid again
  await click('Restore inheritance for Reviewer');
  await untilBrowser(page, `document.body.innerText.includes('Assignment validation passed')`, 'restored inheritance passes validation');

  // Preview a valid project override on Implementer (Opus)
  await page.evaluate(`document.querySelector('input[name="override-implementer"]').click()`);
  await select('select[name="model-implementer"]', 'Opus');
  await click('Preview override');
  await untilBrowser(page, `document.body.innerText.includes('Assignment validation passed')`, 'valid project override preview');

  // Submit routing PR change to real Fastify & follow PR link
  await fill('input[name="pullRequestUrl"]', prUrl);
  await fill('input[name="pullRequestTitle"]', `Routing override for ${projectKey}`);
  await click('Submit routing PR change');
  await untilBrowser(page, `document.body.innerText.includes('Follow routing PR #${prNumber}')`, 'created routing PR link');
});

test('project health overview renders real Fastify Task counts, overdue decisions, stalled Runs and opens Task detail', async (t) => {
  const projectKey = `HLTH${String(suffix).slice(0, 6)}`;
  const overdueKey = `${projectKey}-101`;
  const stalledKey = `${projectKey}-102`;
  const incidentId = randomUUID();

  const started = await request('/simulated-runs', {
    jiraKey: overdueKey,
    run: 1,
    supervisor: 'dashboard-supervisor',
    task: {
      title: 'Health overview overdue plan test',
      description: 'Synthetic risk-labelled Task for the Project Health compose test.',
      acceptanceCriteria: ['Appears as an overdue decision in Project health.'],
      labels: ['risk'],
      workType: 'standard-feature',
    },
  });
  assert.equal(started.status, 202);

  await until(
    async () => (await request(`/api/dashboard/queue?project=${projectKey}`)).body,
    (body) => Array.isArray(body.items) && body.items.some((item) => item.jiraKey === overdueKey),
  );

  // Backdate the pending plan by 26 hours so it crosses the 24h overdue threshold
  await composeSql(`
    UPDATE task_plans
    SET created_at = NOW() - INTERVAL '26 hours'
    WHERE jira_key = ${sqlLiteral(overdueKey)} AND run = 1;
    UPDATE human_decision_requests
    SET requested_at = NOW() - INTERVAL '26 hours'
    WHERE jira_key = ${sqlLiteral(overdueKey)} AND run = 1 AND gate = 'plan-approval';
  `);

  // Seed an active stalled workflow incident for the same project
  await composeSql(`
    INSERT INTO stuck_work_incidents (
      incident_id, jira_key, run, workflow_id, execution_id, step, activity_id, activity_type,
      status, reason, last_heartbeat_at, activity_started_at, heartbeat_age_ms, elapsed_ms,
      first_detected_at, last_evaluated_at, last_alerted_at, alert_count, suppressed_count, detail
    ) VALUES (
      ${sqlLiteral(incidentId)}, ${sqlLiteral(stalledKey)}, 1, ${sqlLiteral(`lead/${stalledKey}/1`)},
      ${sqlLiteral(randomUUID())}, 'implement', 'implement-1', 'runImplementation',
      'alerting', 'delayed-heartbeat', NOW() - INTERVAL '15 minutes', NOW() - INTERVAL '45 minutes',
      900000, 2700000, NOW() - INTERVAL '15 minutes', NOW(), NOW() - INTERVAL '15 minutes',
      2, 0, 'Synthetic stalled workflow for health compose test'
    );
  `);

  t.after(async () => {
    await composeSql(`
      DELETE FROM stuck_work_incidents WHERE incident_id = ${sqlLiteral(incidentId)};
    `).catch(() => undefined);
  });

  const healthRes = await request(`/api/dashboard/health?project=${projectKey}`);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.body.selectedProject, projectKey);
  assert.equal(healthRes.body.waitingDecisions.length, 1);
  assert.equal(healthRes.body.waitingDecisions[0].jiraKey, overdueKey);
  assert.equal(healthRes.body.waitingDecisions[0].overdue, true);
  assert.equal(healthRes.body.stalledRuns.length, 1);
  assert.equal(healthRes.body.stalledRuns[0].jiraKey, stalledKey);

  const page = await launchAuthenticatedPage();
  t.after(() => page.close());
  await page.setViewport(1440, 1000);
  await page.navigate(`${baseUrl}/dashboard/health?project=${projectKey}`);

  await untilBrowser(page, `Boolean(document.body?.innerText?.includes('Project health & WIP'))`, 'health heading');
  await untilBrowser(page, `Boolean(document.body?.innerText?.includes(${JSON.stringify(overdueKey)}) && document.body?.innerText?.includes('Overdue'))`, 'overdue decision rendered');
  await untilBrowser(page, `Boolean(document.body?.innerText?.includes(${JSON.stringify(stalledKey)}) && document.body?.innerText?.includes('Delayed heartbeat'))`, 'stalled workflow rendered');

  await page.evaluate(`document.querySelector(${JSON.stringify(`a[aria-label="Open Task ${overdueKey} run 1"]`)})?.click()`);
  await delay(150);
  await untilBrowser(page, `window.location.pathname === ${JSON.stringify(`/dashboard/tasks/${overdueKey}/1`)}`, 'opened Task detail route');
  await untilBrowser(page, `Boolean(document.body?.innerText?.includes('Health overview overdue plan test') || document.body?.innerText?.includes(${JSON.stringify(overdueKey)}))`, 'Task detail loaded');
});

test('budgets and provider quotas screen renders real Fastify spend, measured vs estimated quota, and timed wait vs approval', async (t) => {
  const projectKey = `BUDG${String(suffix).slice(0, 6)}`;
  const globalAccountId = `global:compose-${suffix}`;
  const projectAccountId = `project:${projectKey}`;
  const taskJiraKey = `${projectKey}-101`;
  const waitJiraKey = `${projectKey}-102`;
  const taskAccountId = `task:${taskJiraKey}`;
  const reservationId = `res-compose-${suffix}`;
  const measuredProvider = `compose-claude-${suffix}`;
  const estimatedProvider = `compose-codex-${suffix}`;
  const stepCheckId = `cap-compose-${suffix}`;
  const currentPeriod = new Date().toISOString().slice(0, 7);

  t.after(async () => {
    await composeSql(`
      DELETE FROM provider_capacity_steps WHERE step_check_id = ${sqlLiteral(stepCheckId)};
      DELETE FROM provider_capacity_notifications WHERE provider IN (${sqlLiteral(measuredProvider)}, ${sqlLiteral(estimatedProvider)});
      DELETE FROM provider_capacity_policies WHERE provider IN (${sqlLiteral(measuredProvider)}, ${sqlLiteral(estimatedProvider)});
      DELETE FROM human_decision_requests WHERE jira_key = ${sqlLiteral(taskJiraKey)};
      DELETE FROM budget_events WHERE account_id = ${sqlLiteral(taskAccountId)};
      DELETE FROM step_budget_reservations WHERE reservation_id = ${sqlLiteral(reservationId)};
      DELETE FROM budget_accounts WHERE account_id IN (${sqlLiteral(taskAccountId)}, ${sqlLiteral(projectAccountId)}, ${sqlLiteral(globalAccountId)});
    `).catch(() => undefined);
  });

  await composeSql(`
    INSERT INTO budget_accounts (
      account_id, scope, parent_account_id, initial_ceiling_micros, ceiling_micros, buffer_percent,
      current_period, reserved_micros, spent_micros, subscription_spent_micros, api_spent_micros
    ) VALUES
      (${sqlLiteral(globalAccountId)}, 'global', NULL, 200000000, 200000000, 10, ${sqlLiteral(currentPeriod)}, 5000000, 80000000, 65000000, 15000000),
      (${sqlLiteral(projectAccountId)}, 'project', ${sqlLiteral(globalAccountId)}, 90000000, 90000000, 10, ${sqlLiteral(currentPeriod)}, 3000000, 42000000, 32000000, 10000000),
      (${sqlLiteral(taskAccountId)}, 'task', ${sqlLiteral(projectAccountId)}, 10000000, 10000000, 0, ${sqlLiteral(currentPeriod)}, 1000000, 9000000, 9000000, 0);

    INSERT INTO step_budget_reservations (
      reservation_id, jira_key, run, step_number, step, task_account_id,
      estimated_cost_micros, reserved_cost_micros, actual_cost_micros,
      status, terminal_outcome, settled_at, billing_mode, provider, period_month
    ) VALUES (
      ${sqlLiteral(reservationId)}, ${sqlLiteral(taskJiraKey)}, 1, 3, 'implement', ${sqlLiteral(taskAccountId)},
      4000000, 4000000, 4500000, 'settled', 'succeeded', NOW(), 'subscription', ${sqlLiteral(measuredProvider)}, ${sqlLiteral(currentPeriod)}
    );

    INSERT INTO budget_events (
      account_id, jira_key, run, step_number, event_type, amount_micros, detail
    ) VALUES (
      ${sqlLiteral(taskAccountId)}, ${sqlLiteral(taskJiraKey)}, 1, 4, 'approval-required', 2500000,
      '{"step":"implement","provider":"claude-code","billingMode":"subscription","requiredIncreaseMicros":2500000,"committedMicros":10000000,"ceilingMicros":10000000}'::jsonb
    );

    INSERT INTO human_decision_requests (
      jira_key, run, execution_id, gate, revision, decision_round
    ) VALUES (
      ${sqlLiteral(taskJiraKey)}, 1, '6f341c33-ff90-4ece-9382-d3efb39d4f49', 'task-budget', '4-2500000-10000000', 1
    );

    INSERT INTO provider_capacity_policies (
      provider, billing_choice, quota_source,
      five_hour_limit_tokens, five_hour_used_tokens, five_hour_window_started_at, five_hour_reset_at, five_hour_full_until,
      weekly_limit_tokens, weekly_used_tokens, week_started_at, weekly_reset_at,
      pace_buffer_percent, pace_status, last_reading_at
    ) VALUES
      (
        ${sqlLiteral(measuredProvider)}, 'subscription', 'provider-reading',
        500000, 350000, NOW() - INTERVAL '2 hours', NOW() + INTERVAL '3 hours', NULL,
        2000000, 1300000, NOW() - INTERVAL '3 days', NOW() + INTERVAL '4 days',
        5, 'awaiting-decision', NOW() - INTERVAL '1 minute'
      ),
      (
        ${sqlLiteral(estimatedProvider)}, 'subscription', 'token-estimate',
        300000, 300000, NOW() - INTERVAL '2 hours', NOW() + INTERVAL '3 hours', NOW() + INTERVAL '3 hours',
        1500000, 500000, NOW() - INTERVAL '3 days', NOW() + INTERVAL '4 days',
        5, 'within-pace', NULL
      );

    INSERT INTO provider_capacity_steps (
      step_check_id, budget_reservation_id, jira_key, run, step_number,
      requested_provider, assigned_provider, billing_choice, priority,
      estimated_tokens, decision_status, lifecycle_status
    ) VALUES (
      ${sqlLiteral(stepCheckId)}, ${sqlLiteral(`cap-res-${suffix}`)}, ${sqlLiteral(waitJiraKey)}, 1, 6,
      ${sqlLiteral(estimatedProvider)}, ${sqlLiteral(estimatedProvider)}, 'subscription', 'normal',
      50000, 'wait', 'blocked'
    );
  `);

  const budgetsRes = await request(`/api/dashboard/budgets?project=${projectKey}`);
  assert.equal(budgetsRes.status, 200);
  assert.equal(budgetsRes.body.selectedProject, projectKey);
  assert.equal(budgetsRes.body.spendSummary.dailySpendMicros, 4_500_000);
  assert.equal(budgetsRes.body.spendSummary.monthlySpendMicros, 42_000_000);
  assert.equal(budgetsRes.body.spendSummary.remainingProjectMicros, 45_000_000);
  assert.ok(budgetsRes.body.providerQuotas.some((p) => p.provider === measuredProvider && p.quotaSource === 'provider-reading'));
  assert.ok(budgetsRes.body.providerQuotas.some((p) => p.provider === estimatedProvider && p.quotaSource === 'token-estimate'));
  assert.ok(budgetsRes.body.blockedReservations.some((b) => b.jiraKey === taskJiraKey && b.waitKind === 'human-approval'));
  assert.ok(budgetsRes.body.blockedReservations.some((b) => b.jiraKey === waitJiraKey && b.waitKind === 'timed-wait'));

  const page = await launchAuthenticatedPage();
  t.after(() => page.close());
  await page.setViewport(1440, 1000);
  await page.navigate(`${baseUrl}/dashboard/budgets?project=${projectKey}`);

  await untilBrowser(page, `Boolean(document.body?.innerText?.includes('Budgets & Provider Quotas'))`, 'budgets heading');
  await untilBrowser(page, `Boolean(document.body?.innerText?.includes('$4.50') && document.body?.innerText?.includes('$42.00'))`, 'daily and monthly spend rendered');
  await untilBrowser(page, `Boolean(document.body?.innerText?.includes('Measured') && document.body?.innerText?.includes('Estimated'))`, 'measured vs estimated rendered');
  await page.evaluate(`Array.from(document.querySelectorAll('[role="tab"]')).find((el) => el.textContent?.includes('Blocked Waits'))?.click()`);
  await untilBrowser(page, `Boolean(document.querySelector('[data-testid="budgets-view-waits"]'))`, 'blocked waits tab rendered');
  await untilBrowser(page, `Boolean(document.body?.innerText?.includes(${JSON.stringify(taskJiraKey)}) && document.body?.innerText?.includes('Approval required'))`, 'approval block rendered');
  await untilBrowser(page, `Boolean(document.body?.innerText?.includes(${JSON.stringify(waitJiraKey)}) && document.body?.innerText?.includes('Timed wait'))`, 'timed wait rendered');
});

test('run reports and role scorecards endpoint and browser screen serve real PostgreSQL reporting and scorecard evidence', async (t) => {
  const projectKey = `DASHRPT${suffix}`;
  const jiraKey = `${projectKey}-1`;
  const executionId = randomUUID();
  const workflowId = `lead/${jiraKey}/1`;
  const proposalId = randomUUID();
  const month = '2099-11';
  const reservationId = `rpt-res-${suffix}`;
  const taskAccountId = `task:${jiraKey}`;
  const headSha = 'abcdef0123456789abcdef0123456789abcdef01';

  const scorecardReport = {
    schemaVersion: 1,
    executionPolicy: 'rule-based',
    month,
    period: { start: '2099-11-01T00:00:00.000Z', end: '2099-12-01T00:00:00.000Z' },
    runs: [`${jiraKey}#1`],
    totals: { runCount: 1, mergedPullRequests: 1, excludedSimulatedRuns: 0 },
    rows: [
      {
        role: 'implementer',
        tier: 'top',
        model: 'Opus',
        provider: 'claude-code',
        runs: [`${jiraKey}#1`],
        runCount: 1,
        mergedPullRequests: 1,
        costMicros: 7_500_000,
        costMeasuredRuns: 1,
        costPerMergedPrMicros: 7_500_000,
        firstPassCi: { passed: 1, measured: 1, rate: 1 },
        rework: { totalRounds: 2, averagePerRun: 2 },
        findingsBySeverity: { critical: 0, major: 1, minor: 0, note: 0, total: 1 },
        escalations: { total: 0, averagePerRun: 0 },
        modelEscalations: 0,
      },
    ],
    routingReview: [
      {
        role: 'implementer',
        status: 'change-recommended',
        current: { agent: 'claude-code', model: 'Opus', accountAlias: 'claude-team' },
        proposed: { agent: 'claude-code', model: 'Sonnet', accountAlias: 'claude-team' },
        reasons: ['Lower cost per merged PR with equivalent quality.'],
        evidence: { current: null, proposed: null },
      },
    ],
    stage1Agreement: [],
  };

  t.after(async () => {
    await composeSql(`
      DELETE FROM routing_update_proposals WHERE proposal_id = ${sqlLiteral(proposalId)};
      DELETE FROM role_scorecards WHERE month = ${sqlLiteral(month)};
      DELETE FROM post_merge_runs WHERE jira_key = ${sqlLiteral(jiraKey)};
      DELETE FROM independent_review_runs WHERE jira_key = ${sqlLiteral(jiraKey)};
      DELETE FROM human_decisions WHERE jira_key = ${sqlLiteral(jiraKey)};
      DELETE FROM human_decision_requests WHERE jira_key = ${sqlLiteral(jiraKey)};
      DELETE FROM step_budget_reservations WHERE reservation_id = ${sqlLiteral(reservationId)};
      DELETE FROM budget_accounts WHERE account_id = ${sqlLiteral(taskAccountId)};
      DELETE FROM lead_events WHERE execution_id = ${sqlLiteral(executionId)};
    `);
  });

  await composeSql(`
    INSERT INTO lead_events (jira_key, run, workflow_id, execution_id, step_number, step, outcome, occurred_at, duration_ms, simulated, detail)
    VALUES
      (${sqlLiteral(jiraKey)}, 1, ${sqlLiteral(workflowId)}, ${sqlLiteral(executionId)}, 1, 'intake', 'succeeded', '2099-11-10T08:00:00.000Z', 1000, false, 'Intake'),
      (${sqlLiteral(jiraKey)}, 1, ${sqlLiteral(workflowId)}, ${sqlLiteral(executionId)}, 5, 'implement', 'succeeded', '2099-11-10T09:00:00.000Z', 1800000, false, 'Implemented'),
      (${sqlLiteral(jiraKey)}, 1, ${sqlLiteral(workflowId)}, ${sqlLiteral(executionId)}, 11, 'close', 'succeeded', '2099-11-10T11:30:00.000Z', 5000, false, 'Closed');

    INSERT INTO budget_accounts (
      account_id, scope, parent_account_id, initial_ceiling_micros, ceiling_micros, buffer_percent,
      current_period, reserved_micros, spent_micros, subscription_spent_micros, api_spent_micros
    ) VALUES (
      ${sqlLiteral(taskAccountId)}, 'task', NULL, 20000000, 20000000, 0, ${sqlLiteral(month)}, 0, 7500000, 7500000, 0
    );

    INSERT INTO step_budget_reservations (
      reservation_id, jira_key, run, step_number, step, task_account_id,
      estimated_cost_micros, reserved_cost_micros, actual_cost_micros,
      status, terminal_outcome, settled_at, billing_mode,
      provider, model, input_tokens, output_tokens, period_month
    ) VALUES (
      ${sqlLiteral(reservationId)}, ${sqlLiteral(jiraKey)}, 1, 5, 'implement', ${sqlLiteral(taskAccountId)},
      10000000, 10000000, 7500000,
      'settled', 'succeeded', '2099-11-10T09:20:00.000Z', 'subscription',
      'claude-code', 'Opus', 250000, 80000, ${sqlLiteral(month)}
    );

    INSERT INTO human_decision_requests (jira_key, run, execution_id, gate, revision, decision_round, requested_at)
    VALUES (${sqlLiteral(jiraKey)}, 1, ${sqlLiteral(executionId)}, 'pr-approval', ${sqlLiteral(headSha)}, 1, '2099-11-10T09:30:00.000Z');

    INSERT INTO human_decisions (jira_key, run, execution_id, gate, revision, decision_round, actor, action, decided_at)
    VALUES (${sqlLiteral(jiraKey)}, 1, ${sqlLiteral(executionId)}, 'pr-approval', ${sqlLiteral(headSha)}, 1, 'supervisor', 'approve', '2099-11-10T11:00:00.000Z');

    INSERT INTO independent_review_runs (
      jira_key, run, workflow_id, execution_id, mode, status, current_round,
      implementation_provider, implementation_tier, reviewer_provider, reviewer_tier,
      pull_request, rounds, detail
    ) VALUES (
      ${sqlLiteral(jiraKey)}, 1, ${sqlLiteral(workflowId)}, ${sqlLiteral(executionId)}, 'native', 'approved', 2,
      'claude-code', 'top', 'codex', 'top',
      ${sqlLiteral(JSON.stringify({
        number: 91,
        url: 'https://github.example.test/acme/dashrpt/pull/91',
        title: 'Compose report verification PR',
        branch: 'pc-erwin/dashrpt-1/run-1',
        headSha,
      }))}::jsonb,
      ${sqlLiteral(JSON.stringify([
        { round: 1, review: { status: 'changes-requested', findings: [{ severity: 'major', detail: 'Tighten guard' }] } },
        { round: 2, review: { status: 'approved', findings: [] } },
      ]))}::jsonb,
      'Approved on round 2'
    );

    INSERT INTO post_merge_runs (
      jira_key, run, workflow_id, execution_id, status, merge_event,
      deployment, metrics, documentation_changes, retro_proposals, links,
      summary, report_sha256, jira_sync, detail
    ) VALUES (
      ${sqlLiteral(jiraKey)}, 1, ${sqlLiteral(workflowId)}, ${sqlLiteral(executionId)}, 'closed',
      ${sqlLiteral(JSON.stringify({
        pullRequest: {
          number: 91,
          url: 'https://github.example.test/acme/dashrpt/pull/91',
          title: 'Compose report verification PR',
          branch: 'pc-erwin/dashrpt-1/run-1',
          headSha,
        },
        mergedAt: '2099-11-10T11:25:00.000Z',
      }))}::jsonb,
      '{}'::jsonb,
      ${sqlLiteral(JSON.stringify({ changedFiles: ['src/report.ts'], linesAdded: 80, linesDeleted: 12, outcome: 'merged' }))}::jsonb,
      '[]'::jsonb, '[]'::jsonb, '{}'::jsonb,
      'Compose report verification PR merged cleanly.',
      ${sqlLiteral('a'.repeat(64))},
      '{}'::jsonb,
      'Merged cleanly'
    );

    INSERT INTO role_scorecards (month, report, generated_by)
    VALUES (${sqlLiteral(month)}, ${sqlLiteral(JSON.stringify(scorecardReport))}::jsonb, 'compose-test');

    INSERT INTO routing_update_proposals (
      proposal_id, month, baseline_version_id, baseline_assignments, assignments, changes, summary
    ) VALUES (
      ${sqlLiteral(proposalId)}, ${sqlLiteral(month)}, NULL, '{}'::jsonb, '{}'::jsonb,
      ${sqlLiteral(JSON.stringify(scorecardReport.routingReview))}::jsonb,
      'Switch implementer from Opus to Sonnet for cost efficiency'
    );
  `);

  const reportsRes = await request(`/api/dashboard/reports?project=${projectKey}&month=${month}`);
  assert.equal(reportsRes.status, 200);
  assert.equal(reportsRes.body.selectedProject, projectKey);
  assert.equal(reportsRes.body.selectedMonth, month);
  assert.equal(reportsRes.body.runs.length, 1);
  assert.equal(reportsRes.body.runs[0].jiraKey, jiraKey);
  assert.equal(reportsRes.body.runs[0].costMicros, 7_500_000);
  assert.equal(reportsRes.body.runs[0].humanWaitingTimeMs, 90 * 60 * 1000);
  assert.equal(reportsRes.body.runs[0].reviewRounds, 2);
  assert.equal(reportsRes.body.runs[0].pullRequest.number, 91);
  assert.equal(reportsRes.body.scorecard.month, month);
  assert.equal(reportsRes.body.scorecard.proposal.proposalId, proposalId);

  const page = await launchAuthenticatedPage();
  t.after(() => page.close());
  await page.setViewport(1440, 1000);
  await page.navigate(`${baseUrl}/dashboard/reports?project=${projectKey}&month=${month}`);

  await untilBrowser(page, `Boolean(document.body?.innerText?.includes('Run reports & role scorecards'))`, 'reports heading');
  await untilBrowser(page, `Boolean(document.body?.innerText?.includes('$7.50') && document.body?.innerText?.includes('1h 30m'))`, 'cost and human wait rendered');
  await untilBrowser(page, `Boolean(document.body?.innerText?.includes('PR #91') && document.body?.innerText?.includes('2 rounds'))`, 'PR evidence and review rounds rendered');
  await untilBrowser(page, `Boolean(document.body?.innerText?.includes('Proposed routing change'))`, 'routing proposal rendered');
});

test('real PostgreSQL queue drops superseded and already-answered revisions before prioritizing rollback', async t => {
  const project = `QUEUE${String(suffix).slice(0, 6)}`;
  const key = `${project}-1`;
  const execution = randomUUID();
  const rollbackKey = `${project}-2`;
  const rollbackExecution = randomUUID();
  const cancelledKey = `${project}-3`;
  const cancelledExecution = randomUUID();
  t.after(async () => {
    await composeSql(`
      DELETE FROM human_decisions WHERE jira_key IN (${sqlLiteral(key)},${sqlLiteral(rollbackKey)});
      DELETE FROM human_decision_requests WHERE jira_key IN (${sqlLiteral(key)},${sqlLiteral(rollbackKey)},${sqlLiteral(cancelledKey)});
      DELETE FROM run_cancellations WHERE jira_key = ${sqlLiteral(cancelledKey)};
    `).catch(() => undefined);
  });
  await composeSql(`
    INSERT INTO human_decision_requests
      (jira_key,run,execution_id,gate,revision,decision_round,requested_at,workflow_id,reason,actions)
    VALUES
      ('${key}',1,'${execution}','dependency-approval','dep-old',1,now()-interval '2 minutes','jira-lead/${key}/1','Old dependency',ARRAY['approve','reject']),
      ('${key}',1,'${execution}','dependency-approval','dep-current',2,now()-interval '1 minute','jira-lead/${key}/1','New dependency',ARRAY['approve','reject']),
      ('${rollbackKey}',1,'${rollbackExecution}','rollback-approval','rollback-current',1,now(),'jira-lead/${rollbackKey}/1','Rollback required',ARRAY['approve','reject']),
      ('${cancelledKey}',1,'${cancelledExecution}','clarity-gate','cancelled-clarity',1,now(),'jira-lead/${cancelledKey}/1','Cancelled gate',ARRAY['grill','start-as-is']);
    INSERT INTO run_cancellations (jira_key,run,execution_id,workflow_id,actor,scope)
    VALUES ('${cancelledKey}',1,'${cancelledExecution}','jira-lead/${cancelledKey}/1','fixture@example.test','run');
  `);
  const read = () => request(`/api/dashboard/queue?project=${project}`);
  const before = await read();
  assert.equal(before.status, 200, before.text);
  assert.deepEqual(before.body.items.map(item => item.revision), ['rollback-current', 'dep-current']);
  assert.equal(before.body.items[1].workflowId, `jira-lead/${key}/1`);
  assert.equal(before.body.items[1].decisionRound, 2);
  await composeSql(`
    INSERT INTO human_decisions
      (jira_key,run,execution_id,gate,revision,decision_round,actor,action,decided_at,channel)
    VALUES ('${key}',1,'${execution}','dependency-approval','dep-current',2,'fixture@example.test','approve',now(),'dashboard');
  `);
  const after = await read();
  assert.deepEqual(after.body.items.map(item => item.revision), ['rollback-current'],
    'answering the newest revision must not resurrect an older pending request');
});

test('browser answers a real clarity gate using the verified operator while Slack is unconfigured', async t => {
  const jiraKey = `CLARUI-${suffix}`;
  const started = await request('/simulated-runs', {
    jiraKey, run: 1, supervisor: 'dashboard-supervisor',
    task: {title: 'Synthetic missing-information decision', workType: 'standard-feature'},
  });
  assert.equal(started.status, 202);
  const pending = await until(async () => (await request('/api/dashboard/queue?project=CLARUI')).body,
    body => body.items?.some(item => item.jiraKey === jiraKey && item.gate === 'clarity-gate'));
  const item = pending.items.find(item => item.jiraKey === jiraKey);
  assert.deepEqual(item.actions, ['grill','start-as-is']);
  const page = await launchAuthenticatedPage();
  t.after(() => page.close());
  await page.navigate(`${baseUrl}/dashboard/tasks/${jiraKey}/1`);
  await untilBrowser(page, `document.body.innerText.includes('Missing information') && !!document.querySelector('input[value="grill"]')`, 'Clarity decision action controls');
  assert.equal(await page.evaluate(`!!document.querySelector('input[value="approve"]')`), false);
  await page.evaluate(`
    (() => {
      const reason = document.querySelector('.decision-form textarea');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(reason, 'Add a test to prove the readiness queue.');
      reason.dispatchEvent(new Event('input', {bubbles:true}));
    })()
  `);
  await page.evaluate(`[...document.querySelectorAll('button')].find(button => button.textContent.includes('Submit answers')).click()`);
  await untilBrowser(page, `document.body.innerText.toLowerCase().includes('decision recorded')`, 'Readiness answer accepted');
  await until(async () => (await request(`/runs/${jiraKey}/1/plan`)).body,
    plan => plan.clarity?.answer === 'Add a test to prove the readiness queue.');
});
