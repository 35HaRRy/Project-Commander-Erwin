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

async function waitForHealth(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) return;
    } catch {
      // retry while restarting
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('Timed out waiting for API health check after restart');
}

test('charges API-equivalent usage across subscription and API modes with configurable 10-15% buffer, 80% warning and step ceiling', async () => {
  const suffix = randomInt(1, 1_000_000_000);
  const globalAccountId = `global:shared-mode-${suffix}`;
  const projectA = `project:shared-mode-a-${suffix}`;
  const price = { inputMicrosPerMillionTokens: 3_000_000, outputMicrosPerMillionTokens: 15_000_000 };

  const badLowBuffer = await api(`/budgets/accounts/${globalAccountId}`, {
    method: 'PUT',
    body: JSON.stringify({ scope: 'global', ceilingMicros: 20_000, bufferPercent: 9 }),
  });
  assert.equal(badLowBuffer.status, 400);

  const badHighBuffer = await api(`/budgets/accounts/${globalAccountId}`, {
    method: 'PUT',
    body: JSON.stringify({ scope: 'global', ceilingMicros: 20_000, bufferPercent: 16 }),
  });
  assert.equal(badHighBuffer.status, 400);

  const globalAccount = await api(`/budgets/accounts/${globalAccountId}`, {
    method: 'PUT',
    body: JSON.stringify({
      scope: 'global',
      ceilingMicros: 20_000,
      bufferPercent: 15,
      stepCeilingMicros: 9_000,
      currentPeriod: '2026-12',
    }),
  });
  assert.equal(globalAccount.status, 200);
  assert.equal(globalAccount.body.initialCeilingMicros, 20_000);
  assert.equal(globalAccount.body.bufferReserveMicros, 3_000);
  assert.equal(globalAccount.body.newWorkLimitMicros, 17_000);

  const projectAccount = await api(`/budgets/accounts/${projectA}`, {
    method: 'PUT',
    body: JSON.stringify({
      scope: 'project',
      parentAccountId: globalAccountId,
      ceilingMicros: 10_000,
      bufferPercent: 15,
      currentPeriod: '2026-12',
    }),
  });
  assert.equal(projectAccount.status, 200);
  assert.equal(projectAccount.body.newWorkLimitMicros, 8_500);

  const stepBlocked = await api('/budgets/reservations', {
    method: 'POST',
    body: JSON.stringify({
      jiraKey: `STP-${suffix}`,
      run: 1,
      stepNumber: 1,
      step: 'implement',
      globalAccountId,
      projectAccountId: projectA,
      taskCeilingMicros: 10_000,
      estimatedCostMicros: 9_001,
    }),
  });
  assert.equal(stepBlocked.status, 409);
  assert.equal(stepBlocked.body.status, 'blocked');
  assert.equal(stepBlocked.body.blockedScope, 'step');
  assert.equal(stepBlocked.body.reason, 'step-ceiling-exceeded');

  const reserveUsage = { inputTokens: 1_000, outputTokens: 100 };
  const settleUsage = { inputTokens: 1_000, outputTokens: 60 };
  const subReserve = await api('/budgets/reservations', {
    method: 'POST',
    body: JSON.stringify({
      jiraKey: `SUB-${suffix}`,
      run: 1,
      stepNumber: 1,
      step: 'plan',
      globalAccountId,
      projectAccountId: projectA,
      taskCeilingMicros: 10_000,
      billingMode: 'subscription',
      provider: 'claude-code',
      model: 'claude-sonnet-4-6',
      usage: reserveUsage,
      price,
    }),
  });
  assert.equal(subReserve.status, 201);
  assert.equal(subReserve.body.reservation.reservedCostMicros, 4_500);
  assert.equal(subReserve.body.reservation.billingMode, 'subscription');

  const subSettle = await api(`/budgets/reservations/${subReserve.body.reservation.reservationId}/settle`, {
    method: 'POST',
    body: JSON.stringify({ usage: settleUsage, price, terminalOutcome: 'succeeded' }),
  });
  assert.equal(subSettle.status, 200);
  assert.equal(subSettle.body.actualCostMicros, 3_900);
  assert.equal(subSettle.body.releasedCostMicros, 600);

  // Identical usage over API access charges identical 3,900 + brings project to 8,400 reserved -> crosses 80% warning (8,000) while still <= 8,500 buffer limit!
  const apiReserve = await api('/budgets/reservations', {
    method: 'POST',
    body: JSON.stringify({
      jiraKey: `API-${suffix}`,
      run: 1,
      stepNumber: 1,
      step: 'implement',
      globalAccountId,
      projectAccountId: projectA,
      taskCeilingMicros: 10_000,
      billingMode: 'api',
      provider: 'anthropic-api',
      model: 'claude-sonnet-4-6',
      usage: reserveUsage,
      price,
    }),
  });
  assert.equal(apiReserve.status, 201);
  assert.equal(apiReserve.body.reservation.reservedCostMicros, 4_500);
  assert.equal(apiReserve.body.reservation.billingMode, 'api');
  assert.equal(apiReserve.body.warning, true);
  assert.ok(apiReserve.body.warnings.some((w) => w.scope === 'project' && w.accountId === projectA));

  // New Task in Project A trying to exceed the 15% buffer (8,400 + 200 = 8,600 > 8,500) is blocked!
  const bufferBlocked = await api('/budgets/reservations', {
    method: 'POST',
    body: JSON.stringify({
      jiraKey: `BUF-${suffix}`,
      run: 1,
      stepNumber: 1,
      step: 'intake',
      globalAccountId,
      projectAccountId: projectA,
      taskCeilingMicros: 1_000,
      estimatedCostMicros: 200,
    }),
  });
  assert.equal(bufferBlocked.status, 409);
  assert.equal(bufferBlocked.body.status, 'blocked');
  assert.equal(bufferBlocked.body.blockedScope, 'project');
  assert.equal(bufferBlocked.body.reason, 'buffer-reached');

  // Omit price on settle to verify the reserved custom price is reused
  const apiSettle = await api(`/budgets/reservations/${apiReserve.body.reservation.reservationId}/settle`, {
    method: 'POST',
    body: JSON.stringify({ usage: settleUsage, terminalOutcome: 'succeeded' }),
  });
  assert.equal(apiSettle.status, 200);
  assert.equal(apiSettle.body.actualCostMicros, 3_900);

  const overview = await api(`/budgets/overview?globalAccountId=${encodeURIComponent(globalAccountId)}`);
  assert.equal(overview.status, 200);
  assert.equal(overview.body.global.subscriptionSpentMicros, 3_900);
  assert.equal(overview.body.global.apiSpentMicros, 3_900);
  assert.equal(overview.body.global.spentMicros, 7_800);
  assert.equal(overview.body.projects[0].subscriptionSpentMicros, 3_900);
  assert.equal(overview.body.projects[0].apiSpentMicros, 3_900);
});

test('exhausted project stops its new Tasks only, global limit stops new work, running steps finish under concurrency', async () => {
  const suffix = randomInt(1, 1_000_000_000);
  const globalAccountId = `global:shared-iso-${suffix}`;
  const projectA = `project:iso-a-${suffix}`;
  const projectB = `project:iso-b-${suffix}`;
  const projectC = `project:iso-c-${suffix}`;

  await api(`/budgets/accounts/${globalAccountId}`, {
    method: 'PUT',
    body: JSON.stringify({ scope: 'global', ceilingMicros: 12_000, bufferPercent: 10, currentPeriod: '2026-12' }),
  });
  await api(`/budgets/accounts/${projectA}`, {
    method: 'PUT',
    body: JSON.stringify({ scope: 'project', parentAccountId: globalAccountId, ceilingMicros: 6_000, bufferPercent: 10, currentPeriod: '2026-12' }),
  });
  await api(`/budgets/accounts/${projectB}`, {
    method: 'PUT',
    body: JSON.stringify({ scope: 'project', parentAccountId: globalAccountId, ceilingMicros: 10_000, bufferPercent: 10, currentPeriod: '2026-12' }),
  });
  await api(`/budgets/accounts/${projectC}`, {
    method: 'PUT',
    body: JSON.stringify({ scope: 'project', parentAccountId: globalAccountId, ceilingMicros: 10_000, bufferPercent: 10, currentPeriod: '2026-12' }),
  });

  // Running step in Project A reaches Project A's 10% buffer limit (5,400 / 6,000)
  const runningA = await api('/budgets/reservations', {
    method: 'POST',
    body: JSON.stringify({
      jiraKey: `ISOA-${suffix}`,
      run: 1,
      stepNumber: 1,
      step: 'implement',
      globalAccountId,
      projectAccountId: projectA,
      taskCeilingMicros: 6_000,
      estimatedCostMicros: 5_400,
    }),
  });
  assert.equal(runningA.status, 201);

  // Concurrently try a new Task in Project A (must be blocked by project) and a new Task in Project B (must succeed; global stays under 10,800)
  const [newTaskA, runningB1] = await Promise.all([
    api('/budgets/reservations', {
      method: 'POST',
      body: JSON.stringify({
        jiraKey: `ISOA2-${suffix}`,
        run: 1,
        stepNumber: 1,
        step: 'intake',
        globalAccountId,
        projectAccountId: projectA,
        taskCeilingMicros: 1_000,
        estimatedCostMicros: 100,
      }),
    }),
    api('/budgets/reservations', {
      method: 'POST',
      body: JSON.stringify({
        jiraKey: `ISOB-${suffix}`,
        run: 1,
        stepNumber: 1,
        step: 'implement',
        globalAccountId,
        projectAccountId: projectB,
        taskCeilingMicros: 6_000,
        estimatedCostMicros: 2_400,
      }),
    }),
  ]);
  assert.equal(newTaskA.status, 409);
  assert.equal(newTaskA.body.blockedScope, 'project');
  assert.equal(newTaskA.body.reason, 'buffer-reached');
  assert.equal(runningB1.status, 201);

  // Fill remaining global capacity up to the 10% global buffer (5,400 + 2,400 + 3,000 = 10,800)
  const runningB = await api('/budgets/reservations', {
    method: 'POST',
    body: JSON.stringify({
      jiraKey: `ISOB-${suffix}`,
      run: 1,
      stepNumber: 2,
      step: 'verify',
      globalAccountId,
      projectAccountId: projectB,
      taskCeilingMicros: 6_000,
      estimatedCostMicros: 3_000,
    }),
  });
  assert.equal(runningB.status, 201);

  // Global is now at 10,800 / 12,000 (10% global buffer reached). New work in ANY project (including a next step on an existing Task) stops!
  const [blockedExistingNextStep, blockedB, blockedC] = await Promise.all([
    api('/budgets/reservations', {
      method: 'POST',
      body: JSON.stringify({
        jiraKey: `ISOB-${suffix}`,
        run: 1,
        stepNumber: 3,
        step: 'independent-review',
        globalAccountId,
        projectAccountId: projectB,
        taskCeilingMicros: 6_000,
        estimatedCostMicros: 100,
      }),
    }),
    api('/budgets/reservations', {
      method: 'POST',
      body: JSON.stringify({
        jiraKey: `ISOB2-${suffix}`,
        run: 1,
        stepNumber: 1,
        step: 'intake',
        globalAccountId,
        projectAccountId: projectB,
        taskCeilingMicros: 1_000,
        estimatedCostMicros: 100,
      }),
    }),
    api('/budgets/reservations', {
      method: 'POST',
      body: JSON.stringify({
        jiraKey: `ISOC-${suffix}`,
        run: 1,
        stepNumber: 1,
        step: 'intake',
        globalAccountId,
        projectAccountId: projectC,
        taskCeilingMicros: 1_000,
        estimatedCostMicros: 100,
      }),
    }),
  ]);
  assert.equal(blockedExistingNextStep.status, 409);
  assert.equal(blockedExistingNextStep.body.blockedScope, 'global');
  assert.equal(blockedExistingNextStep.body.reason, 'buffer-reached');
  assert.equal(blockedB.status, 409);
  assert.equal(blockedB.body.blockedScope, 'global');
  assert.equal(blockedB.body.reason, 'buffer-reached');
  assert.equal(blockedC.status, 409);
  assert.equal(blockedC.body.blockedScope, 'global');
  assert.equal(blockedC.body.reason, 'buffer-reached');

  // Running steps finish and settle even while project/global limits are reached
  const [settledA, settledB1, settledB2] = await Promise.all([
    api(`/budgets/reservations/${runningA.body.reservation.reservationId}/settle`, {
      method: 'POST',
      body: JSON.stringify({ actualCostMicros: 5_000, terminalOutcome: 'succeeded' }),
    }),
    api(`/budgets/reservations/${runningB1.body.reservation.reservationId}/settle`, {
      method: 'POST',
      body: JSON.stringify({ actualCostMicros: 2_000, terminalOutcome: 'succeeded' }),
    }),
    api(`/budgets/reservations/${runningB.body.reservation.reservationId}/settle`, {
      method: 'POST',
      body: JSON.stringify({ actualCostMicros: 3_000, terminalOutcome: 'succeeded' }),
    }),
  ]);
  assert.equal(settledA.status, 200);
  assert.equal(settledA.body.status, 'settled');
  assert.equal(settledB1.status, 200);
  assert.equal(settledB1.body.status, 'settled');
  assert.equal(settledB2.status, 200);
  assert.equal(settledB2.body.status, 'settled');

  // Reopened Task (Run 2) in Project A is treated as a new Run and blocked by Project A's 10% buffer (5,000 + 500 > 5,400)
  const reopenedTaskRun2 = await api('/budgets/reservations', {
    method: 'POST',
    body: JSON.stringify({
      jiraKey: `ISOA-${suffix}`,
      run: 2,
      stepNumber: 1,
      step: 'intake',
      globalAccountId,
      projectAccountId: projectA,
      taskCeilingMicros: 6_000,
      estimatedCostMicros: 500,
    }),
  });
  assert.equal(reopenedTaskRun2.status, 409);
  assert.equal(reopenedTaskRun2.body.blockedScope, 'project');
  assert.equal(reopenedTaskRun2.body.reason, 'buffer-reached');

  // Concurrent race across Project B and Project C for the remaining 800 micro-USD under global new-work limit (10,800)
  const raceResults = await Promise.all([
    api('/budgets/reservations', {
      method: 'POST',
      body: JSON.stringify({
        jiraKey: `RACEB-${suffix}`,
        run: 1,
        stepNumber: 1,
        step: 'intake',
        globalAccountId,
        projectAccountId: projectB,
        taskCeilingMicros: 1_000,
        estimatedCostMicros: 600,
      }),
    }),
    api('/budgets/reservations', {
      method: 'POST',
      body: JSON.stringify({
        jiraKey: `RACEC-${suffix}`,
        run: 1,
        stepNumber: 1,
        step: 'intake',
        globalAccountId,
        projectAccountId: projectC,
        taskCeilingMicros: 1_000,
        estimatedCostMicros: 600,
      }),
    }),
  ]);
  assert.deepEqual(raceResults.map((r) => r.body.status).sort(), ['blocked', 'reserved']);
});

test('verifies once-only release, observable monthly reset across restarts, and tuning records', async () => {
  const suffix = randomInt(1, 1_000_000_000);
  const globalAccountId = `global:shared-reset-${suffix}`;
  const projectA = `project:reset-a-${suffix}`;

  await api(`/budgets/accounts/${globalAccountId}`, {
    method: 'PUT',
    body: JSON.stringify({ scope: 'global', ceilingMicros: 10_000, bufferPercent: 10, currentPeriod: '2026-12' }),
  });
  await api(`/budgets/accounts/${projectA}`, {
    method: 'PUT',
    body: JSON.stringify({ scope: 'project', parentAccountId: globalAccountId, ceilingMicros: 5_000, bufferPercent: 10, currentPeriod: '2026-12' }),
  });

  // Update ceiling later and verify initialCeilingMicros remains 5,000 for tuning baseline
  const tunedProject = await api(`/budgets/accounts/${projectA}`, {
    method: 'PUT',
    body: JSON.stringify({ scope: 'project', parentAccountId: globalAccountId, ceilingMicros: 6_000, bufferPercent: 12 }),
  });
  assert.equal(tunedProject.status, 200);
  assert.equal(tunedProject.body.initialCeilingMicros, 5_000);
  assert.equal(tunedProject.body.ceilingMicros, 6_000);

  const step1 = await api('/budgets/reservations', {
    method: 'POST',
    body: JSON.stringify({
      jiraKey: `RST-${suffix}`,
      run: 1,
      stepNumber: 1,
      step: 'plan',
      globalAccountId,
      projectAccountId: projectA,
      taskCeilingMicros: 5_000,
      billingMode: 'subscription',
      estimatedCostMicros: 1_000,
    }),
  });
  assert.equal(step1.status, 201);
  const settle1 = await api(`/budgets/reservations/${step1.body.reservation.reservationId}/settle`, {
    method: 'POST',
    body: JSON.stringify({ actualCostMicros: 600, terminalOutcome: 'succeeded' }),
  });
  assert.equal(settle1.status, 200);
  assert.equal(settle1.body.releasedCostMicros, 400);

  // Leave step 2 running across the monthly reset
  const step2 = await api('/budgets/reservations', {
    method: 'POST',
    body: JSON.stringify({
      jiraKey: `RST-${suffix}`,
      run: 1,
      stepNumber: 2,
      step: 'implement',
      globalAccountId,
      projectAccountId: projectA,
      taskCeilingMicros: 5_000,
      billingMode: 'api',
      estimatedCostMicros: 1_500,
    }),
  });
  assert.equal(step2.status, 201);

  const reset = await api('/budgets/resets', {
    method: 'POST',
    body: JSON.stringify({
      globalAccountId,
      nextPeriod: '2027-01',
      trigger: 'scheduled-monthly',
      actor: 'temporal-schedule',
    }),
  });
  assert.equal(reset.status, 201);
  assert.equal(reset.body.status, 'reset');
  assert.equal(reset.body.duplicate, false);
  assert.equal(reset.body.reset.closedPeriod, '2026-12');
  assert.equal(reset.body.reset.nextPeriod, '2027-01');
  assert.equal(reset.body.reset.preservedReservedMicros, 1_500);
  assert.equal(reset.body.snapshots.length, 2);

  // Restart the API container to verify durability, once-only release, and idempotent reset across restarts
  await execFileAsync('docker', ['compose', 'restart', 'api']);
  await waitForHealth();

  const duplicateSettle1 = await api(`/budgets/reservations/${step1.body.reservation.reservationId}/settle`, {
    method: 'POST',
    body: JSON.stringify({ actualCostMicros: 100, terminalOutcome: 'succeeded' }),
  });
  assert.equal(duplicateSettle1.status, 200);
  assert.equal(duplicateSettle1.body.status, 'duplicate');
  assert.equal(duplicateSettle1.body.duplicate, true);
  assert.equal(duplicateSettle1.body.actualCostMicros, 600);
  assert.equal(duplicateSettle1.body.releasedCostMicros, 400);

  const duplicateReset = await api('/budgets/resets', {
    method: 'POST',
    body: JSON.stringify({
      globalAccountId,
      nextPeriod: '2027-01',
      trigger: 'scheduled-monthly',
      actor: 'temporal-schedule',
    }),
  });
  assert.equal(duplicateReset.status, 200);
  assert.equal(duplicateReset.body.status, 'duplicate');
  assert.equal(duplicateReset.body.duplicate, true);

  // Missing nextPeriod and past months are rejected so retries cannot clear another month or reopen old periods
  const missingPeriodReset = await api('/budgets/resets', {
    method: 'POST',
    body: JSON.stringify({ globalAccountId, trigger: 'manual' }),
  });
  assert.equal(missingPeriodReset.status, 400);

  const pastPeriodReset = await api('/budgets/resets', {
    method: 'POST',
    body: JSON.stringify({ globalAccountId, nextPeriod: '2026-11', trigger: 'manual' }),
  });
  assert.equal(pastPeriodReset.status, 400);

  // Running step 2 finishes after monthly reset and restart
  const settle2 = await api(`/budgets/reservations/${step2.body.reservation.reservationId}/settle`, {
    method: 'POST',
    body: JSON.stringify({ actualCostMicros: 1_200, terminalOutcome: 'succeeded' }),
  });
  assert.equal(settle2.status, 200);
  assert.equal(settle2.body.status, 'settled');
  assert.equal(settle2.body.releasedCostMicros, 300);

  const duplicateSettle2 = await api(`/budgets/reservations/${step2.body.reservation.reservationId}/settle`, {
    method: 'POST',
    body: JSON.stringify({ actualCostMicros: 1_200, terminalOutcome: 'succeeded' }),
  });
  assert.equal(duplicateSettle2.status, 200);
  assert.equal(duplicateSettle2.body.duplicate, true);

  const overview = await api(`/budgets/overview?globalAccountId=${encodeURIComponent(globalAccountId)}`);
  assert.equal(overview.status, 200);
  assert.equal(overview.body.global.currentPeriod, '2027-01');
  assert.equal(overview.body.global.reservedMicros, 0);
  assert.equal(overview.body.global.spentMicros, 1_200);
  assert.equal(overview.body.global.apiSpentMicros, 1_200);
  assert.equal(overview.body.global.subscriptionSpentMicros, 0);
  assert.equal(overview.body.resets.length, 1);
  assert.equal(overview.body.tuningSnapshots.length, 2);

  const projectSnapshot = overview.body.tuningSnapshots.find((s) => s.accountId === projectA);
  assert.ok(projectSnapshot);
  assert.equal(projectSnapshot.periodMonth, '2026-12');
  assert.equal(projectSnapshot.initialCeilingMicros, 5_000);
  assert.equal(projectSnapshot.ceilingMicros, 6_000);
  assert.equal(projectSnapshot.spentMicros, 600);
  assert.equal(projectSnapshot.subscriptionSpentMicros, 600);
  assert.equal(projectSnapshot.reservedMicros, 1_500);
});

test('late verified cost reconciles one settlement across parent reset without restoring Task ceiling or double charging', async () => {
  const suffix = randomInt(1, 1_000_000_000);
  const globalAccountId = `global:reconcile-${suffix}`;
  const projectAccountId = `project:reconcile-${suffix}`;
  const jiraKey = `COST-${suffix}`;
  const send = (path, method, body) => api(path, {method, body: JSON.stringify(body)});
  assert.equal((await send(`/budgets/accounts/${globalAccountId}`, 'PUT', {scope: 'global', ceilingMicros: 10000, currentPeriod: '2026-12'})).status, 200);
  assert.equal((await send(`/budgets/accounts/${projectAccountId}`, 'PUT', {scope: 'project', parentAccountId: globalAccountId, ceilingMicros: 5000, currentPeriod: '2026-12'})).status, 200);
  const reserve = await send('/budgets/reservations', 'POST', {
    jiraKey, run: 1, stepNumber: 4, step: 'plan', globalAccountId, projectAccountId, taskCeilingMicros: 1200,
    estimatedCostMicros: 1000, billingMode: 'api',
  });
  assert.equal(reserve.status, 201);
  const path = `/budgets/reservations/${reserve.body.reservation.reservationId}/settle`;
  const initial = await send(path, 'POST', {evidenceSource: 'reservation'});
  assert.equal(initial.status, 200);
  assert.equal(initial.body.actualCostMicros, 1000);
  assert.equal(initial.body.reservation.costSource, 'reservation');
  assert.equal(initial.body.reservation.additionalPaidMicros, 1000);
  const reset = await send('/budgets/resets', 'POST', {globalAccountId, nextPeriod: '2027-01', trigger: 'scheduled-monthly', actor: 'fixture'});
  assert.equal(reset.status, 201);
  const corrected = await send(path, 'POST', {evidenceSource: 'provider-cost', actualCostMicros: 700});
  assert.equal(corrected.status, 200);
  assert.equal(corrected.body.status, 'reconciled');
  assert.equal(corrected.body.actualCostMicros, 700);
  assert.equal(corrected.body.reservation.additionalPaidMicros, 700);
  const duplicate = await send(path, 'POST', {evidenceSource: 'provider-cost', actualCostMicros: 700});
  assert.equal(duplicate.body.status, 'duplicate');
  const lower = await send(path, 'POST', {evidenceSource: 'reservation'});
  assert.equal(lower.body.status, 'duplicate');
  const overview = await api(`/budgets/overview?globalAccountId=${encodeURIComponent(globalAccountId)}`);
  assert.equal(overview.body.global.spentMicros, 0);
  assert.equal(overview.body.global.reservedMicros, 0);
  assert.equal(overview.body.tuningSnapshots.find(snapshot => snapshot.accountId === globalAccountId).spentMicros, 700);
  const blocked = await send('/budgets/reservations', 'POST', {
    jiraKey, run: 1, stepNumber: 5, step: 'implement', globalAccountId, projectAccountId, taskCeilingMicros: 1200, estimatedCostMicros: 501,
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.status, 'approval-required');
  assert.equal(blocked.body.requiredIncreaseMicros, 1);
});

test('per-call late evidence reconciles mixed subscription and API usage without adding duplicate costs', async () => {
  const suffix = randomInt(1, 1_000_000_000);
  const globalAccountId = `global:call-cost-${suffix}`;
  const projectAccountId = `project:call-cost-${suffix}`;
  const jiraKey = `CALL-${suffix}`;
  const send = (path, method, body) => api(path, {method, body: JSON.stringify(body)});
  assert.equal((await send(`/budgets/accounts/${globalAccountId}`, 'PUT', {scope:'global', ceilingMicros:10000})).status, 200);
  assert.equal((await send(`/budgets/accounts/${projectAccountId}`, 'PUT', {scope:'project', parentAccountId:globalAccountId, ceilingMicros:5000})).status, 200);
  const reserve = await send('/budgets/reservations', 'POST', {jiraKey, run:1, stepNumber:4, step:'plan',
    globalAccountId, projectAccountId, taskCeilingMicros:1200, estimatedCostMicros:1000});
  assert.equal(reserve.status, 201);
  const reservation = reserve.body.reservation.reservationId;
  const callA = randomUUID(), callB = randomUUID();
  await execFileAsync('docker', ['compose','exec','-T','postgres','psql','-U','erwin','-d','erwin','-v','ON_ERROR_STOP=1','-c',
    `INSERT INTO model_call_costs (call_id,reservation_id,execution_id,activity_id,role,billing_mode,model,adapter,input_rate,output_rate)
       VALUES ('${callA}', '${reservation}', 'synthetic-run', 'activity-1', 'planner', 'subscription','fixture','fixture',1000000,1000000),
              ('${callB}', '${reservation}', 'synthetic-run', 'activity-2', 'planner', 'api','fixture','fixture',1000000,1000000)`]);
  const root = `/budgets/reservations/${reservation}`;
  assert.equal((await send(root+'/settle', 'POST', {evidenceSource:'reservation'})).status,200);
  const first = await send(root+`/model-calls/${callA}/evidence`, 'POST', {evidenceSource:'actual-tokens', usage:{inputTokens:100, outputTokens:100}});
  assert.equal(first.status,200,JSON.stringify(first.body));
  assert.equal(first.body.actualCostMicros,1000);
  assert.equal(first.body.reservation.additionalPaidMicros,800);
  const second = await send(root+`/model-calls/${callB}/evidence`, 'POST', {evidenceSource:'provider-cost', actualCostMicros:300});
  assert.equal(second.status,200,JSON.stringify(second.body));
  assert.equal(second.body.actualCostMicros,500);
  assert.equal(second.body.reservation.additionalPaidMicros,300);
  const duplicate = await send(root+`/model-calls/${callB}/evidence`, 'POST', {evidenceSource:'provider-cost', actualCostMicros:300});
  assert.equal(duplicate.body.status,'duplicate');
  const snapshot = await api(`/tasks/${jiraKey}/budget`);
  assert.equal(snapshot.body.task.spentMicros,500);
  assert.equal(snapshot.body.task.subscriptionSpentMicros,200);
  assert.equal(snapshot.body.task.apiSpentMicros,300);
  assert.equal(snapshot.body.modelCalls.length,2);
});
