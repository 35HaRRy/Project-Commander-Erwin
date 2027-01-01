import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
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

async function createBudgetScope(suffix, jiraSuffix = 'CAP') {
  const globalAccountId = `global:pcap-${suffix}`;
  const projectAccountId = `project:pcap-${suffix}`;
  const jiraKey = `${jiraSuffix}-${suffix}`;
  await api(`/budgets/accounts/${globalAccountId}`, {
    method: 'PUT',
    body: JSON.stringify({ scope: 'global', ceilingMicros: 100_000_000, bufferPercent: 10, currentPeriod: '2026-12' }),
  });
  await api(`/budgets/accounts/${projectAccountId}`, {
    method: 'PUT',
    body: JSON.stringify({
      scope: 'project',
      parentAccountId: globalAccountId,
      ceilingMicros: 50_000_000,
      bufferPercent: 10,
      currentPeriod: '2026-12',
    }),
  });
  return {
    jiraKey,
    async reserve(stepNumber, run = 1) {
      const reservation = await api('/budgets/reservations', {
        method: 'POST',
        body: JSON.stringify({
          jiraKey,
          run,
          stepNumber,
          step: 'implement',
          globalAccountId,
          projectAccountId,
          taskCeilingMicros: 10_000_000,
          estimatedCostMicros: 10_000,
          billingMode: 'subscription',
        }),
      });
      assert.equal(reservation.status, 201);
      return reservation.body.reservation.reservationId;
    },
  };
}

test('enforces budget approval first, quota readings vs token estimates, five-hour resets, limit errors, and billing-preserving fallback', async () => {
  const suffix = randomInt(1, 1_000_000_000);
  const primary = `anthropic-cap-${suffix}`;
  const fallbackSub = `openai-sub-${suffix}`;
  const fallbackApi = `openai-api-${suffix}`;
  const fallbackFree = `opencode-free-${suffix}`;

  const weekStart = '2026-12-14T00:00:00.000Z';
  const weekReset = '2026-12-21T00:00:00.000Z';
  const fiveHourStart = '2026-12-18T00:00:00.000Z';
  const fiveHourReset = '2026-12-18T05:00:00.000Z';
  const midWindow = '2026-12-18T02:00:00.000Z';

  // Configure providers
  for (const [provider, billingChoice, quotaSource] of [
    [primary, 'subscription', 'provider-reading'],
    [fallbackSub, 'subscription', 'token-estimate'],
    [fallbackApi, 'paid-api', 'token-estimate'],
    [fallbackFree, 'subscription', 'token-estimate'],
  ]) {
    const res = await api(`/provider-capacity/providers/${provider}`, {
      method: 'PUT',
      body: JSON.stringify({
        billingChoice,
        quotaSource,
        reliableLocalUsage: true, // this fixture explicitly supplies reliable local counters across window reset
        fiveHourLimitTokens: 100_000,
        weeklyLimitTokens: 1_000_000,
        fiveHourWindowStartedAt: fiveHourStart,
        fiveHourResetAt: fiveHourReset,
        weekStartedAt: weekStart,
        weeklyResetAt: weekReset,
        paceBufferPercent: 5,
        now: midWindow,
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.interactiveReserveTokens, 200_000);
    assert.equal(res.body.agentWeeklyLimitTokens, 800_000);
  }

  // 1. Capacity check without approved budget reservation must fail with 409
  const unapproved = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: `missing-res-${suffix}`,
      jiraKey: `CAP-${suffix}`,
      run: 1,
      stepNumber: 1,
      provider: primary,
      estimatedTokens: 10_000,
      now: midWindow,
    }),
  });
  assert.equal(unapproved.status, 409);
  assert.equal(unapproved.body.status, 'budget-not-approved');

  // Create real approved budget scope and step 1 reservation
  const budget = await createBudgetScope(suffix);
  const { jiraKey } = budget;
  const step1ResId = await budget.reserve(1);

  // Mismatched stepNumber for step 1 reservation must be rejected
  const mismatchedStep = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: step1ResId,
      jiraKey,
      run: 1,
      stepNumber: 2,
      provider: primary,
      estimatedTokens: 10_000,
      now: midWindow,
    }),
  });
  assert.equal(mismatchedStep.status, 409);
  assert.equal(mismatchedStep.body.status, 'budget-not-approved');

  // 2. Supported quota reading reports five-hour window nearly full (only 5,000 remaining)
  const reading = await api(`/provider-capacity/providers/${primary}/quota-reading`, {
    method: 'POST',
    body: JSON.stringify({
      fiveHourRemainingTokens: 5_000,
      fiveHourResetAt: fiveHourReset,
      weeklyUsedTokens: 100_000,
      weeklyResetAt: weekReset,
      recordedAt: midWindow,
    }),
  });
  assert.equal(reading.status, 200);
  assert.equal(reading.body.quotaSource, 'provider-reading');
  assert.equal(reading.body.fiveHourUsedTokens, 95_000);

  // 3. Only paid-api fallback offered for subscription work => rejected, must wait and notify operator
  const waitRes = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: step1ResId,
      jiraKey,
      run: 1,
      stepNumber: 1,
      provider: primary,
      billingChoice: 'subscription',
      estimatedTokens: 20_000,
      permittedProviders: [primary, fallbackApi],
      fallbackCandidates: [
        { provider: fallbackApi, model: 'gpt-5.1-codex', billingChoice: 'paid-api' },
      ],
      now: midWindow,
    }),
  });
  assert.equal(waitRes.status, 409);
  assert.equal(waitRes.body.status, 'wait');
  assert.equal(waitRes.body.reason, 'five-hour-window-full');
  assert.equal(waitRes.body.retryAfter, fiveHourReset);
  assert.equal(waitRes.body.rejectedFallbacks[0].reason, 'billing-choice-mismatch');
  assert.ok(waitRes.body.notifications.some((n) => n.eventType === 'five-hour-window-full'));
  assert.ok(waitRes.body.notifications.some((n) => n.eventType === 'waiting-for-reset'));

  // 4. Permitted subscription fallback offered alongside paid-api and confidential-free => chooses subscription fallback
  const fallbackRes = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: step1ResId,
      jiraKey,
      run: 1,
      stepNumber: 1,
      provider: primary,
      billingChoice: 'subscription',
      estimatedTokens: 20_000,
      confidential: true,
      permittedProviders: [primary, fallbackApi, fallbackFree, fallbackSub],
      fallbackCandidates: [
        { provider: fallbackApi, model: 'gpt-5.1-codex', billingChoice: 'paid-api' },
        { provider: fallbackFree, model: 'DeepSeek V4.1 Flash Free', billingChoice: 'subscription', free: true },
        { provider: fallbackSub, model: 'gpt-5.1-codex', billingChoice: 'subscription', accountAlias: 'codex-sub' },
      ],
      now: midWindow,
    }),
  });
  assert.equal(fallbackRes.status, 200);
  assert.equal(fallbackRes.body.status, 'fallback');
  assert.equal(fallbackRes.body.assignedProvider, fallbackSub);
  assert.equal(fallbackRes.body.billingChoice, 'subscription');
  assert.deepEqual(
    fallbackRes.body.rejectedFallbacks.map((r) => r.reason),
    ['billing-choice-mismatch', 'confidential-free-model-disallowed'],
  );
  assert.ok(fallbackRes.body.notifications.some((n) => n.eventType === 'fallback-selected'));

  // Complete fallback step and verify token-estimate counter advances
  const completed = await api(`/provider-capacity/steps/${fallbackRes.body.stepCheckId}/complete`, {
    method: 'POST',
    body: JSON.stringify({ actualTokens: 18_000, now: midWindow }),
  });
  assert.equal(completed.status, 200);
  assert.equal(completed.body.provider.fiveHourUsedTokens, 18_000);
  assert.equal(completed.body.provider.weeklyUsedTokens, 18_000);

  // Reusing step 1's already-consumed budget reservation must be rejected
  const reusedReservation = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: step1ResId,
      jiraKey,
      run: 1,
      stepNumber: 1,
      provider: fallbackSub,
      estimatedTokens: 1_000,
      now: midWindow,
    }),
  });
  assert.equal(reusedReservation.status, 409);
  assert.equal(reusedReservation.body.status, 'budget-not-approved');

  // 5. After five-hour reset time, primary window resets and allows work again
  const afterFiveHour = '2026-12-18T05:00:05.000Z';
  const step2ResId = await budget.reserve(2);
  const afterResetCheck = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: step2ResId,
      jiraKey,
      run: 1,
      stepNumber: 2,
      provider: primary,
      estimatedTokens: 20_000,
      now: afterFiveHour,
    }),
  });
  assert.equal(afterResetCheck.status, 200);
  assert.equal(afterResetCheck.body.status, 'allowed');
  assert.equal(afterResetCheck.body.provider.fiveHourUsedTokens, 0);

  // 6. Provider limit error marks token-estimate provider full until reset and notifies operator
  const limitErr = await api(`/provider-capacity/providers/${fallbackSub}/limit-error`, {
    method: 'POST',
    body: JSON.stringify({
      scope: 'five-hour',
      resetAt: '2026-12-18T09:00:00.000Z',
      reason: '429 rate limit exceeded',
      now: afterFiveHour,
    }),
  });
  assert.equal(limitErr.status, 200);
  assert.equal(limitErr.body.notification.eventType, 'provider-limit-error');
  assert.equal(limitErr.body.provider.remainingFiveHourTokens, 0);

  const step3ResId = await budget.reserve(3);
  const blockedByErr = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: step3ResId,
      jiraKey,
      run: 1,
      stepNumber: 3,
      provider: fallbackSub,
      estimatedTokens: 1_000,
      now: afterFiveHour,
    }),
  });
  assert.equal(blockedByErr.status, 409);
  assert.equal(blockedByErr.body.status, 'wait');
  assert.equal(blockedByErr.body.reason, 'provider-limit-error');
  assert.equal(blockedByErr.body.retryAfter, '2026-12-18T09:00:00.000Z');
});

test('enforces all four weekly pace decisions, paused starts, ongoing work, 20% interactive reserve, and idempotent scheduled pace reset across restart', async () => {
  const suffix = randomInt(1, 1_000_000_000);
  const primary = `anthropic-pace-${suffix}`;
  const fallbackSub = `openai-pace-${suffix}`;

  const weekStart = '2026-12-14T00:00:00.000Z';
  const weekReset = '2026-12-21T00:00:00.000Z';
  const nextWeekStart = '2026-12-21T00:00:00.000Z';
  const nextWeekReset = '2026-12-28T00:00:00.000Z';
  // Day 1.5 => ~21.4% elapsed + 5% buffer => ~211,428 allowed pace tokens out of 800,000 agent limit
  const dayOneHalf = '2026-12-15T12:00:00.000Z';
  const fiveHourStart = '2026-12-15T10:00:00.000Z';
  const fiveHourReset = '2026-12-15T15:00:00.000Z';

  await api(`/provider-capacity/providers/${primary}`, {
    method: 'PUT',
    body: JSON.stringify({
      billingChoice: 'subscription',
      quotaSource: 'token-estimate',
      fiveHourLimitTokens: 500_000,
      weeklyLimitTokens: 1_000_000,
      weeklyUsedTokens: 180_000,
      fiveHourWindowStartedAt: fiveHourStart,
      fiveHourResetAt: fiveHourReset,
      weekStartedAt: weekStart,
      weeklyResetAt: weekReset,
      paceBufferPercent: 5,
      now: dayOneHalf,
    }),
  });
  await api(`/provider-capacity/providers/${fallbackSub}`, {
    method: 'PUT',
    body: JSON.stringify({
      billingChoice: 'subscription',
      quotaSource: 'token-estimate',
      fiveHourLimitTokens: 500_000,
      weeklyLimitTokens: 1_000_000,
      weeklyUsedTokens: 0,
      fiveHourWindowStartedAt: fiveHourStart,
      fiveHourResetAt: fiveHourReset,
      weekStartedAt: weekStart,
      weeklyResetAt: weekReset,
      paceBufferPercent: 5,
      now: dayOneHalf,
    }),
  });

  const budget = await createBudgetScope(suffix, 'PAC');
  const { jiraKey } = budget;
  const step1ResId = await budget.reserve(1);
  const step2ResId = await budget.reserve(2);
  const step3ResId = await budget.reserve(3);
  const step4ResId = await budget.reserve(4);
  const step5ResId = await budget.reserve(5);
  const step6ResId = await budget.reserve(6);

  // Start an ongoing step while still within pace (180k + 20k = 200k <= ~211k)
  const ongoingStart = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: step1ResId,
      jiraKey,
      run: 1,
      stepNumber: 1,
      provider: primary,
      estimatedTokens: 20_000,
      priority: 'normal',
      now: dayOneHalf,
    }),
  });
  assert.equal(ongoingStart.status, 200);
  assert.equal(ongoingStart.body.status, 'allowed');
  const ongoingStepId = ongoingStart.body.stepCheckId;

  // Next step exceeds weekly pace => pauses new starts and notifies operator with all 4 decisions
  const paceExceeded = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: step2ResId,
      jiraKey,
      run: 1,
      stepNumber: 2,
      provider: primary,
      estimatedTokens: 50_000,
      priority: 'high',
      now: dayOneHalf,
    }),
  });
  assert.equal(paceExceeded.status, 409);
  assert.equal(paceExceeded.body.status, 'paused-for-pace-decision');
  assert.deepEqual(paceExceeded.body.availableDecisions, [
    'move-to-fallback',
    'postpone-low-priority',
    'continue-past-pace',
    'stop-all-new-work',
  ]);
  assert.ok(paceExceeded.body.notifications.some((n) => n.eventType === 'weekly-pace-exceeded'));

  // Even a tiny new start is paused while awaiting operator decision
  const pausedAgain = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: step2ResId,
      jiraKey,
      run: 1,
      stepNumber: 2,
      provider: primary,
      estimatedTokens: 1_000,
      priority: 'critical',
      now: dayOneHalf,
    }),
  });
  assert.equal(pausedAgain.status, 409);
  assert.equal(pausedAgain.body.status, 'paused-for-pace-decision');

  // Ongoing step finishes cleanly while new starts are paused (never cut off!)
  const ongoingCompleted = await api(`/provider-capacity/steps/${ongoingStepId}/complete`, {
    method: 'POST',
    body: JSON.stringify({ actualTokens: 20_000, now: dayOneHalf }),
  });
  assert.equal(ongoingCompleted.status, 200);
  assert.equal(ongoingCompleted.body.status, 'completed');
  assert.equal(ongoingCompleted.body.provider.weeklyUsedTokens, 200_000);

  // Decision 1: move-to-fallback
  const dec1 = await api(`/provider-capacity/providers/${primary}/pace-decision`, {
    method: 'POST',
    body: JSON.stringify({ decision: 'move-to-fallback', actor: 'operator-1', now: dayOneHalf }),
  });
  assert.equal(dec1.status, 200);
  const movedStep = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: step2ResId,
      jiraKey,
      run: 1,
      stepNumber: 2,
      provider: primary,
      billingChoice: 'subscription',
      estimatedTokens: 25_000,
      permittedProviders: [primary, fallbackSub],
      fallbackCandidates: [
        { provider: fallbackSub, model: 'gpt-5.1-codex', billingChoice: 'subscription' },
      ],
      now: dayOneHalf,
    }),
  });
  assert.equal(movedStep.status, 200);
  assert.equal(movedStep.body.status, 'fallback');
  assert.equal(movedStep.body.assignedProvider, fallbackSub);

  // Decision 2: postpone-low-priority
  const dec2 = await api(`/provider-capacity/providers/${primary}/pace-decision`, {
    method: 'POST',
    body: JSON.stringify({ decision: 'postpone-low-priority', actor: 'operator-1', now: dayOneHalf }),
  });
  assert.equal(dec2.status, 200);
  const lowStep = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: step3ResId,
      jiraKey,
      run: 1,
      stepNumber: 3,
      provider: primary,
      estimatedTokens: 10_000,
      priority: 'low',
      now: dayOneHalf,
    }),
  });
  assert.equal(lowStep.status, 409);
  assert.equal(lowStep.body.status, 'postponed-low-priority');

  const highStep = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: step3ResId,
      jiraKey,
      run: 1,
      stepNumber: 3,
      provider: primary,
      estimatedTokens: 10_000,
      priority: 'high',
      now: dayOneHalf,
    }),
  });
  assert.equal(highStep.status, 200);
  assert.equal(highStep.body.status, 'allowed');

  // Decision 3: continue-past-pace (allows low priority past pace, but STILL enforces 20% interactive reserve)
  const dec3 = await api(`/provider-capacity/providers/${primary}/pace-decision`, {
    method: 'POST',
    body: JSON.stringify({ decision: 'continue-past-pace', actor: 'operator-1', now: dayOneHalf }),
  });
  assert.equal(dec3.status, 200);
  const lowPastPace = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: step4ResId,
      jiraKey,
      run: 1,
      stepNumber: 4,
      provider: primary,
      estimatedTokens: 50_000,
      priority: 'low',
      now: dayOneHalf,
    }),
  });
  assert.equal(lowPastPace.status, 200);
  assert.equal(lowPastPace.body.status, 'allowed');
  // Complete with 590,000 tokens => weeklyUsed = 790,000 (10k below 800k agent limit, 200k interactive reserve)
  await api(`/provider-capacity/steps/${lowPastPace.body.stepCheckId}/complete`, {
    method: 'POST',
    body: JSON.stringify({ actualTokens: 590_000, now: dayOneHalf }),
  });

  // Attempting 15,000 more tokens crosses the 20% interactive reserve (790k + 10k running + 15k > 800k) => blocked even under continue-past-pace!
  const reserveBlocked = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: step5ResId,
      jiraKey,
      run: 1,
      stepNumber: 5,
      provider: primary,
      estimatedTokens: 15_000,
      priority: 'critical',
      now: '2026-12-15T16:00:00.000Z', // after five-hour window resets so only interactive reserve applies
    }),
  });
  assert.equal(reserveBlocked.status, 409);
  assert.equal(reserveBlocked.body.status, 'wait');
  assert.equal(reserveBlocked.body.reason, 'interactive-reserve-reached');
  assert.ok(reserveBlocked.body.notifications.some((n) => n.eventType === 'interactive-reserve-reached'));

  // Decision 4: stop-all-new-work (blocks critical new starts, while already-running highStep still finishes)
  const dec4 = await api(`/provider-capacity/providers/${primary}/pace-decision`, {
    method: 'POST',
    body: JSON.stringify({ decision: 'stop-all-new-work', actor: 'operator-1', now: '2026-12-15T16:00:00.000Z' }),
  });
  assert.equal(dec4.status, 200);
  const stoppedStep = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: step5ResId,
      jiraKey,
      run: 1,
      stepNumber: 5,
      provider: primary,
      estimatedTokens: 5_000,
      priority: 'critical',
      now: '2026-12-15T16:00:00.000Z',
    }),
  });
  assert.equal(stoppedStep.status, 409);
  assert.equal(stoppedStep.body.status, 'stopped-by-pace-decision');

  // Scheduled weekly pace reset preserves running highStep, clears stop-all-new-work, and resets weekly usage
  const reset1 = await api('/provider-capacity/pace-resets', {
    method: 'POST',
    body: JSON.stringify({
      provider: primary,
      nextWeekStartedAt: nextWeekStart,
      nextWeeklyResetAt: nextWeekReset,
      trigger: 'temporal-weekly-pace-schedule',
      actor: 'temporal-schedule',
      now: nextWeekStart,
    }),
  });
  assert.equal(reset1.status, 201);
  assert.equal(reset1.body.duplicate, false);
  assert.equal(reset1.body.reset.preservedRunningSteps, 1);
  assert.equal(reset1.body.reset.clearedPaceDecision, 'stop-all-new-work');
  assert.equal(reset1.body.provider.weeklyUsedTokens, 0);
  assert.equal(reset1.body.provider.paceStatus, 'within-pace');
  assert.equal(reset1.body.provider.activePaceDecision, null);

  // Ongoing step from the previous week completes cleanly after reset without polluting the new week's counters
  const prevWeekCompleted = await api(`/provider-capacity/steps/${highStep.body.stepCheckId}/complete`, {
    method: 'POST',
    body: JSON.stringify({ actualTokens: 12_000, now: '2026-12-21T01:00:00.000Z' }),
  });
  assert.equal(prevWeekCompleted.status, 200);
  assert.equal(prevWeekCompleted.body.status, 'completed');
  assert.equal(prevWeekCompleted.body.provider.weeklyUsedTokens, 0);

  // New work starts cleanly in the new week and accrues usage
  const newWeekStep = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: step6ResId,
      jiraKey,
      run: 1,
      stepNumber: 6,
      provider: primary,
      estimatedTokens: 10_000,
      priority: 'normal',
      now: '2026-12-21T02:00:00.000Z',
    }),
  });
  assert.equal(newWeekStep.status, 200);
  assert.equal(newWeekStep.body.status, 'allowed');
  await api(`/provider-capacity/steps/${newWeekStep.body.stepCheckId}/complete`, {
    method: 'POST',
    body: JSON.stringify({ actualTokens: 9_000, now: '2026-12-21T02:05:00.000Z' }),
  });

  // Restart API container and verify idempotent duplicate pace reset does NOT wipe new-week usage
  await execFileAsync('docker', ['compose', 'restart', 'api']);
  await waitForHealth();

  const duplicateReset = await api('/provider-capacity/pace-resets', {
    method: 'POST',
    body: JSON.stringify({
      provider: primary,
      nextWeekStartedAt: nextWeekStart,
      nextWeeklyResetAt: nextWeekReset,
      trigger: 'temporal-weekly-pace-schedule',
      actor: 'temporal-schedule',
      now: '2026-12-21T02:10:00.000Z',
    }),
  });
  assert.equal(duplicateReset.status, 200);
  assert.equal(duplicateReset.body.duplicate, true);
  assert.equal(duplicateReset.body.provider.weeklyUsedTokens, 9_000);

  const overview = await api(`/provider-capacity/overview?provider=${primary}&now=2026-12-21T02:10:00.000Z`);
  assert.equal(overview.status, 200);
  assert.equal(overview.body.providers.length, 1);
  assert.equal(overview.body.providers[0].weeklyUsedTokens, 9_000);
  assert.equal(overview.body.paceResets.length, 1);
  assert.ok(overview.body.notifications.length >= 4);
});

test('reserves running-step estimates, handles mid-step snapshots, preserves state on config edits, and rolls over weeks automatically', async () => {
  const suffix = randomInt(1, 1_000_000_000);
  const provider = `anthropic-edge-${suffix}`;
  const weekStart = '2026-12-14T00:00:00.000Z';
  const weekReset = '2026-12-21T00:00:00.000Z';
  const fiveHourStart = '2026-12-18T00:00:00.000Z';
  const fiveHourReset = '2026-12-18T05:00:00.000Z';
  const t0 = '2026-12-18T01:00:00.000Z';
  const t1 = '2026-12-18T01:05:00.000Z';
  const t2 = '2026-12-18T01:10:00.000Z';

  await api(`/provider-capacity/providers/${provider}`, {
    method: 'PUT',
    body: JSON.stringify({
      billingChoice: 'subscription',
      quotaSource: 'provider-reading',
      reliableLocalUsage: true,
      fiveHourLimitTokens: 100_000,
      weeklyLimitTokens: 1_000_000,
      fiveHourWindowStartedAt: fiveHourStart,
      fiveHourResetAt: fiveHourReset,
      weekStartedAt: weekStart,
      weeklyResetAt: weekReset,
      paceBufferPercent: 5,
      now: t0,
    }),
  });

  const budget = await createBudgetScope(suffix, 'EDG');
  const { jiraKey } = budget;
  const s1 = await budget.reserve(1);
  const s2 = await budget.reserve(2);
  const s3 = await budget.reserve(3);

  // 1. Running step reserves its estimated tokens so overlapping admissions cannot exceed the five-hour limit
  const firstRun = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: s1,
      jiraKey,
      run: 1,
      stepNumber: 1,
      provider,
      estimatedTokens: 70_000,
      now: t0,
    }),
  });
  assert.equal(firstRun.status, 200);

  const overlappingRun = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: s2,
      jiraKey,
      run: 1,
      stepNumber: 2,
      provider,
      estimatedTokens: 40_000,
      now: t0,
    }),
  });
  assert.equal(overlappingRun.status, 409);
  assert.equal(overlappingRun.body.status, 'wait');
  assert.equal(overlappingRun.body.reason, 'five-hour-window-full');

  // 2. Mid-step quota snapshot (at t1) must NOT cause step completion (at t2) to drop its tokens
  await api(`/provider-capacity/providers/${provider}/quota-reading`, {
    method: 'POST',
    body: JSON.stringify({
      fiveHourUsedTokens: 10_000,
      fiveHourResetAt: fiveHourReset,
      weeklyUsedTokens: 10_000,
      weeklyResetAt: weekReset,
      recordedAt: t1,
    }),
  });
  const completedAfterSnapshot = await api(`/provider-capacity/steps/${firstRun.body.stepCheckId}/complete`, {
    method: 'POST',
    body: JSON.stringify({ actualTokens: 30_000, now: t2 }),
  });
  assert.equal(completedAfterSnapshot.status, 200);
  assert.equal(completedAfterSnapshot.body.provider.fiveHourUsedTokens, 40_000);
  assert.equal(completedAfterSnapshot.body.provider.weeklyUsedTokens, 40_000);

  // A newer-than-last-receipt but delayed remote snapshot cannot erase locally completed usage.
  const delayed = await api(`/provider-capacity/providers/${provider}/quota-reading`, {
    method: 'POST', body: JSON.stringify({fiveHourUsedTokens: 11_000, weeklyUsedTokens: 11_000,
      fiveHourResetAt: fiveHourReset, weeklyResetAt: weekReset, recordedAt: '2026-12-18T01:06:00.000Z'}),
  });
  assert.equal(delayed.status, 200);
  assert.equal(delayed.body.fiveHourUsedTokens, 40_000);
  assert.equal(delayed.body.weeklyUsedTokens,40_000);
  assert.equal(delayed.body.lastReadingAt,t1);

  // 3. Updating provider limits via PUT must preserve usage counters and active pace decisions
  await api(`/provider-capacity/providers/${provider}/pace-decision`, {
    method: 'POST',
    body: JSON.stringify({ decision: 'stop-all-new-work', actor: 'operator-1', now: t2 }),
  });
  const editedConfig = await api(`/provider-capacity/providers/${provider}`, {
    method: 'PUT',
    body: JSON.stringify({
      billingChoice: 'subscription',
      quotaSource: 'provider-reading',
      fiveHourLimitTokens: 120_000,
      weeklyLimitTokens: 1_200_000,
      now: t2,
    }),
  });
  assert.equal(editedConfig.status, 200);
  assert.equal(editedConfig.body.fiveHourUsedTokens, 40_000);
  assert.equal(editedConfig.body.weeklyUsedTokens, 40_000);
  assert.equal(editedConfig.body.activePaceDecision, 'stop-all-new-work');

  // 4. New-week quota reading clears prior-week stop-all-new-work decision
  const nextWeekReset = '2026-12-28T00:00:00.000Z';
  const nextWeekReading = await api(`/provider-capacity/providers/${provider}/quota-reading`, {
    method: 'POST',
    body: JSON.stringify({
      fiveHourUsedTokens: 0,
      fiveHourResetAt: '2026-12-21T06:00:00.000Z',
      weeklyUsedTokens: 0,
      weeklyResetAt: nextWeekReset,
      recordedAt: '2026-12-21T01:00:00.000Z',
    }),
  });
  assert.equal(nextWeekReading.status, 200);
  assert.equal(nextWeekReading.body.paceStatus, 'within-pace');
  assert.equal(nextWeekReading.body.activePaceDecision, null);

  // 5. Token-estimate provider automatically rolls over expired week and counts new-week usage without manual reset
  const estProvider = `codex-rollover-${suffix}`;
  await api(`/provider-capacity/providers/${estProvider}`, {
    method: 'PUT',
    body: JSON.stringify({
      billingChoice: 'subscription',
      quotaSource: 'token-estimate',
      fiveHourLimitTokens: 100_000,
      weeklyLimitTokens: 1_000_000,
      weeklyUsedTokens: 400_000,
      fiveHourWindowStartedAt: fiveHourStart,
      fiveHourResetAt: fiveHourReset,
      weekStartedAt: weekStart,
      weeklyResetAt: weekReset,
      now: t0,
    }),
  });
  const afterWeekRollover = '2026-12-22T01:00:00.000Z';
  const postRolloverCheck = await api('/provider-capacity/check', {
    method: 'POST',
    body: JSON.stringify({
      budgetReservationId: s3,
      jiraKey,
      run: 1,
      stepNumber: 3,
      provider: estProvider,
      estimatedTokens: 15_000,
      now: afterWeekRollover,
    }),
  });
  assert.equal(postRolloverCheck.status, 200);
  assert.equal(postRolloverCheck.body.provider.weeklyUsedTokens, 0);
  const postRolloverDone = await api(`/provider-capacity/steps/${postRolloverCheck.body.stepCheckId}/complete`, {
    method: 'POST',
    body: JSON.stringify({ actualTokens: 14_000, now: '2026-12-22T01:05:00.000Z' }),
  });
  assert.equal(postRolloverDone.status, 200);
  assert.equal(postRolloverDone.body.provider.weeklyUsedTokens, 14_000);
});

test('stale quota receipt holds new work at 60 minutes without reliable counters, and dashboard reads cannot renew it', async () => {
  const suffix=randomInt(100000,999999);
  const provider=`freshness-${suffix}`;
  const t0='2026-12-18T01:00:00.000Z', fiveHourReset='2026-12-18T05:00:00.000Z', weekReset='2026-12-21T00:00:00.000Z';
  const config=await api(`/provider-capacity/providers/${provider}`,{method:'PUT',body:JSON.stringify({billingChoice:'subscription',quotaSource:'provider-reading',reliableLocalUsage:false,
    fiveHourLimitTokens:100000,weeklyLimitTokens:1000000,fiveHourWindowStartedAt:'2026-12-18T00:00:00.000Z',fiveHourResetAt:fiveHourReset,
    weekStartedAt:'2026-12-14T00:00:00.000Z',weeklyResetAt:weekReset,now:t0})});
  assert.equal(config.status,200);
  const reading={fiveHourUsedTokens:10,weeklyUsedTokens:20,fiveHourResetAt:fiveHourReset,weeklyResetAt:weekReset,recordedAt:t0};
  const receipt=await api(`/provider-capacity/providers/${provider}/quota-reading`,{method:'POST',body:JSON.stringify(reading)});assert.equal(receipt.status,200);
  const budget=await createBudgetScope(suffix,'FRE');const budgetReservationId=await budget.reserve(1);
  const t60='2026-12-18T02:00:00.000Z';
  const overview=await api(`/provider-capacity/overview?provider=${provider}&now=${t60}`);assert.equal(overview.body.providers[0].reading.state,'unavailable');assert.equal(overview.body.providers[0].lastReadingAt,t0);
  const old=await api(`/provider-capacity/providers/${provider}/quota-reading`,{method:'POST',body:JSON.stringify({...reading,recordedAt:'2026-12-18T00:59:00.000Z'})});assert.equal(old.body.lastReadingAt,t0);
  const check=()=>api('/provider-capacity/check',{method:'POST',body:JSON.stringify({budgetReservationId,jiraKey:budget.jiraKey,run:1,stepNumber:1,provider,estimatedTokens:1,now:t60})});
  const blocked=await check();assert.equal(blocked.status,409);assert.equal(blocked.body.reason,'quota-reading-unavailable');
  const newReading=await api(`/provider-capacity/providers/${provider}/quota-reading`,{method:'POST',body:JSON.stringify({...reading,recordedAt:t60})});assert.equal(newReading.status,200);
  const allowed=await check();assert.equal(allowed.status,200);
  await api(`/provider-capacity/steps/${allowed.body.stepCheckId}/complete`,{method:'POST',body:JSON.stringify({actualTokens:1,now:t60})});
});

test('actual worker prompt admission and Task paid consent are atomic on PostgreSQL; no real provider is invoked', async () => {
  const suffix=randomInt(100000,999999);
  const projectKey='PA'+suffix;
  const budget=await createBudgetScope(suffix,projectKey); const reservationId=await budget.reserve(4);
  const deniedReservationId=await budget.reserve(4,2);
  const writerReservationId=await budget.reserve(5,3);
  const rolloverReservation=await budget.reserve(5,5), nextReservation=await budget.reserve(5,6);
  const {status} = await api('/provider-capacity/task-paid-consents',{method:'POST',body:JSON.stringify({jiraKey:budget.jiraKey,run:1,adapter:'codex',model:'gpt-5.1-codex',accountAlias:'forged',approvedAdditionalCostMicros:10000})});
  assert.equal(status,403,'service credential cannot grant paid consent');
  const script = `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    import { randomUUID } from 'node:crypto';
    import { mkdir, mkdtemp } from 'node:fs/promises';
    const require=createRequire(import.meta.url);
    const {Pool}=require('pg');
    const {pgProviderCapacityStore}=require('./dist/provider-capacity-store.js');
    const {grantTaskPaidConsent, previewTaskPaidCost, providerCapacityKey}=require('./dist/provider-capacity-admission.js');
    const {withModelCallAccounting}=require('./dist/model-call-accounting.js');
    const {pgBudgetStore}=require('./dist/budget-store.js');
    const {AcpClient}=require('./dist/acp-client.js');
    const {resolveConfiguredTestWriterExecution}=require('./dist/agent-execution.js');
    const {runClaudeCodeTestWriter}=require('./dist/claude-test-writer.js');
    const {pgTaskSchedulerStore}=require('./dist/task-scheduler-store.js');
    const {enqueueJiraRun}=require('./dist/jira-scheduler-intake.js');
    const writer=new Pool({connectionString:'postgresql://event_writer:local-event-writer@postgres:5432/erwin'});
    const control=new Pool({connectionString:'postgresql://control_writer:local-control-writer@postgres:5432/erwin'});
    const run={jiraKey:${JSON.stringify(budget.jiraKey)},run:1,workflowId:'fixture',executionId:randomUUID()};
    const reservationId=${JSON.stringify(reservationId)}, alias='zz-paid-capacity-${suffix}@example.test', accountId=randomUUID(), revision=randomUUID(), validationId=randomUUID();
    const writerAccountId=randomUUID(), writerRevision=randomUUID(), writerValidation=randomUUID(), writerAlias='zz-paid-writer-${suffix}@example.test';
    const maintenance=new Pool({connectionString:'postgresql://maintenance_writer:local-maintenance-writer@postgres:5432/erwin'});
    const scheduler=pgTaskSchedulerStore(control), maintenanceScheduler=pgTaskSchedulerStore(maintenance), paceVersionId=randomUUID(), paceRun={...run,run:4};
    let client;
    try {
      const source=(await control.query("SELECT * FROM subscription_accounts WHERE provider='codex' AND validation_status='available' AND account_alias LIKE 'test-bootstrap-%' LIMIT 1")).rows[0];
      assert.ok(source,'synthetic verified account bootstrap required');
      // Clone a synthetic fixture receipt, never credentials/API access. No provider is contacted.
      await control.query(\`INSERT INTO subscription_accounts (account_id,provider,account_alias,connection_state,connection_revision,validation_status,billing,connection_config,capabilities,validation_sample,unavailable_reasons,validation_id,validated_at,owner_user_id,project_access_mode,project_access_keys)
        VALUES ($1,'codex',$2,'available',$3,'available',$4,$5,$6,$7,'[]'::jsonb,$8,clock_timestamp(),'subscription-test-fixture-owner','selected-projects',$9::text[])\`,
        [accountId,alias,revision,JSON.stringify({choice:'paid-api',paidApiOptIn:true}),JSON.stringify({configHome:'/tmp/paid-capacity-${suffix}'}),source.capabilities,source.validation_sample,validationId,[${JSON.stringify(projectKey)}]]);
      await control.query(\`INSERT INTO subscription_account_validations(validation_id,account_id,status,report,validated_at) VALUES ($1,$2,'available','{}',clock_timestamp())\`,[validationId,accountId]);
      await writer.query(\`INSERT INTO run_policy_pins(jira_key,run,project_key,policy_missing,confidential,permitted_providers) VALUES ($1,1,$2,false,false,ARRAY['openai'])\`,[run.jiraKey,${JSON.stringify(projectKey)}]);
      const now=Date.now();const provider=providerCapacityKey('openai',accountId);
      await pgProviderCapacityStore(control).configureProvider({provider,billingChoice:'paid-api',quotaSource:'token-estimate',fiveHourLimitTokens:100000,weeklyLimitTokens:1000000,
        fiveHourWindowStartedAt:new Date(now-60*60000).toISOString(),fiveHourResetAt:new Date(now+240*60000).toISOString(),weekStartedAt:new Date(now-3*86400000).toISOString(),weeklyResetAt:new Date(now+4*86400000).toISOString()});
      const actor={kind:'user',actor:'synthetic-admin',userId:'fixture',globalRole:null,projectRoles:{[${JSON.stringify(projectKey)}]:'admin'},authenticatedAt:new Date().toISOString()};
      const input={jiraKey:run.jiraKey,run:1,adapter:'codex',model:'gpt-5.1-codex',accountAlias:alias};
      const quote=await previewTaskPaidCost(control,input,actor);assert.ok(quote?.estimatedAdditionalCostMicros>0);
      const fake=\"let prompts=0; require('readline').createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.method==='session/prompt')prompts++;process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:r.method==='session/prompt'?{stopReason:'end_turn',usage:{inputTokens:3,outputTokens:2}}:{prompts}})+'\\\\n')})\";
      client=AcpClient.start({command:process.execPath,args:['-e',fake],cwd:process.cwd(),env:{PATH:process.env.PATH},telemetryRole:'planner',telemetryProvider:'codex',model:'gpt-5.1-codex',costBillingMode:'api',capacityAccount:{accountAlias:alias,accountId,connectionRevision:revision,validationId}});
      const worker=withModelCallAccounting({async produceTaskPlan(){return client.request('session/prompt',{sessionId:'fixture',prompt:[]});}},writer,()=>({activityId:'fixture-paid'}),{ERWIN_DEPLOYMENT_MODE:'production'});
      await assert.rejects(()=>worker.produceTaskPlan(run,4),/task-paid-consent-required/);
      assert.equal((await client.request('fixture/count',{})).prompts,0);
      const amount=quote.estimatedAdditionalCostMicros;
      const invalid=await grantTaskPaidConsent(control,{...input,run:2,approvedAdditionalCostMicros:amount},actor);assert.equal(invalid,null);
      const otherRun={...run,run:2,executionId:randomUUID()};
      await writer.query(\`INSERT INTO run_policy_pins(jira_key,run,project_key,policy_missing,confidential,permitted_providers) VALUES ($1,2,$2,false,false,ARRAY['openai'])\`,[run.jiraKey,${JSON.stringify(projectKey)}]);
      await assert.rejects(()=>worker.produceTaskPlan(otherRun,4),/task-paid-consent-required/);
      const released=await pgBudgetStore(writer).settleStep({run:otherRun,stepNumber:4,step:'implement',terminalOutcome:'failed',actualCostMicros:10000,useModelCalls:true});assert.equal(released.actualCostMicros,0);assert.ok(released.releasedCostMicros>0);
      assert.equal((await writer.query('SELECT 1 FROM model_call_costs WHERE reservation_id=$1',[${JSON.stringify(deniedReservationId)}])).rowCount,0);

      const grant=await grantTaskPaidConsent(control,{...input,approvedAdditionalCostMicros:amount},actor);assert.ok(grant?.consentId);
      const result=await worker.produceTaskPlan(run,4);assert.equal(result.usage.inputTokens,3);assert.equal((await client.request('fixture/count',{})).prompts,1);
      // A second prompt would exceed the same Task-specific ceiling even after exact first-call usage.
      await assert.rejects(()=>worker.produceTaskPlan(run,4),/task-paid-consent-ceiling/);
      assert.equal((await client.request('fixture/count',{})).prompts,1);
      const evidence=await writer.query(\`SELECT cost_micros::text,billing_mode FROM model_call_costs WHERE reservation_id=$1\`,[reservationId]);
      assert.equal(evidence.rows.length,1);assert.equal(evidence.rows[0].billing_mode,'api');assert.equal(Number(evidence.rows[0].cost_micros),110);
      const quota=await pgProviderCapacityStore(writer).readOverview(provider);assert.equal(quota.providers[0].fiveHourUsedTokens,5);
      // An account reconnect invalidates the exact binding and prior Task consent.
      await control.query('UPDATE subscription_accounts SET connection_revision=$2 WHERE account_id=$1',[accountId,randomUUID()]);
      await assert.rejects(()=>worker.produceTaskPlan(run,4),/account-or-billing-changed/);
      assert.equal((await client.request('fixture/count',{})).prompts,1);
      // Native Test writer uses its independently configured, validated Sonnet account,
      // never the Implementer credentials. Exercise real synthetic ACP prompt and paid gate.
      const writerSource=(await control.query("SELECT * FROM subscription_accounts WHERE provider='claude-code' AND validation_status='available' AND account_alias LIKE 'test-bootstrap-%' LIMIT 1")).rows[0];
      assert.ok(writerSource);
      const writerHome='/tmp/paid-writer-capacity-${suffix}'; await mkdir(writerHome,{recursive:true,mode:0o700});
      await control.query(\`INSERT INTO subscription_accounts (account_id,provider,account_alias,connection_state,connection_revision,validation_status,billing,connection_config,capabilities,validation_sample,unavailable_reasons,validation_id,validated_at,owner_user_id,project_access_mode,project_access_keys)
        VALUES ($1,'claude-code',$2,'available',$3,'available',$4,$5,$6,$7,'[]'::jsonb,$8,clock_timestamp(),'subscription-test-fixture-owner','selected-projects',$9::text[])\`,
        [writerAccountId,writerAlias,writerRevision,JSON.stringify({choice:'paid-api',paidApiOptIn:true}),JSON.stringify({...writerSource.connection_config,configHome:writerHome}),writerSource.capabilities,writerSource.validation_sample,writerValidation,[${JSON.stringify(projectKey)}]]);
      await control.query(\`INSERT INTO subscription_account_validations(validation_id,account_id,status,report,validated_at) VALUES ($1,$2,'available','{}',clock_timestamp())\`,[writerValidation,writerAccountId]);
      await writer.query(\`INSERT INTO run_policy_pins(jira_key,run,project_key,policy_missing,confidential,permitted_providers) VALUES ($1,3,$2,false,false,ARRAY['anthropic'])\`,[run.jiraKey,${JSON.stringify(projectKey)}]);
      const writerProvider=providerCapacityKey('anthropic',writerAccountId);
      await pgProviderCapacityStore(control).configureProvider({provider:writerProvider,billingChoice:'paid-api',quotaSource:'token-estimate',fiveHourLimitTokens:100000,weeklyLimitTokens:1000000,
        fiveHourWindowStartedAt:new Date(now-60*60000).toISOString(),fiveHourResetAt:new Date(now+240*60000).toISOString(),weekStartedAt:new Date(now-3*86400000).toISOString(),weeklyResetAt:new Date(now+4*86400000).toISOString()});
      const writerRun={...run,run:3,executionId:randomUUID()};
      const writerEnv={...process.env,FAKE_ACP_PROFILE:'test-writer',FAKE_ACP_TEST_FILE:'test/acceptance/'+run.jiraKey+'/webhook.test.mjs',FAKE_ACP_TERMINAL_USAGE:JSON.stringify({inputTokens:3,outputTokens:2})};
      const configured=await resolveConfiguredTestWriterExecution(writer,writerRun,writerAlias,writerEnv);
      assert.equal(configured.capacityAccount.accountId,writerAccountId);
      assert.equal(configured.costBillingMode,'api');
      assert.equal(configured.env.CLAUDE_CONFIG_DIR,writerHome);
      const cwd=await mkdtemp('/tmp/erwin-paid-writer-');
      const writerWorker=withModelCallAccounting({async writeAcceptanceTests(){return runClaudeCodeTestWriter({...configured,cwd,jiraKey:run.jiraKey,prompt:'write acceptance tests',reservedCostMicros:10000});}},writer,()=>({activityId:'fixture-paid-writer'}),{ERWIN_DEPLOYMENT_MODE:'production'});
      await assert.rejects(()=>writerWorker.writeAcceptanceTests(writerRun,5),/task-paid-consent-required/);
      assert.equal((await writer.query('SELECT 1 FROM model_call_costs WHERE reservation_id=$1',[${JSON.stringify(writerReservationId)}])).rowCount,0);
      const writerInput={jiraKey:run.jiraKey,run:3,adapter:'claude-code',model:'Sonnet',accountAlias:writerAlias};
      const writerQuote=await previewTaskPaidCost(control,writerInput,actor);assert.ok(writerQuote?.estimatedAdditionalCostMicros>0);
      assert.ok(await grantTaskPaidConsent(control,{...writerInput,approvedAdditionalCostMicros:writerQuote.estimatedAdditionalCostMicros},actor));
      const writerOutput=await writerWorker.writeAcceptanceTests(writerRun,5);
      assert.equal(writerOutput.writes.length,1);assert.equal(writerOutput.writes[0].path,'test/acceptance/'+run.jiraKey+'/webhook.test.mjs');
      const writerQuota=await pgProviderCapacityStore(writer).readOverview(writerProvider);assert.equal(writerQuota.providers[0].fiveHourUsedTokens,5);
      assert.equal((await writer.query("SELECT 1 FROM model_call_costs WHERE reservation_id=$1 AND billing_mode='api' AND role='test-writer'",[${JSON.stringify(writerReservationId)}])).rowCount,1);
      const maintenancePrivileges=(await maintenance.query("SELECT has_column_privilege(current_user,'subscription_accounts','connection_config','SELECT') AS config,has_column_privilege(current_user,'provider_capacity_policies','billing_choice','UPDATE') AS billing,has_table_privilege(current_user,'provider_capacity_steps','INSERT') AS reserve")).rows[0];
      assert.deepEqual(maintenancePrivileges,{config:false,billing:false,reserve:false});
      // The actual scheduler must expose a pace decision even when the held Run
      // never reaches the worker's budget/capacity transaction. Two ticks = one notice.
      await control.query(\`INSERT INTO agent_assignment_versions (version_id,scope_type,project_key,status,assignments,project_policy,pull_request,created_by,activated_at,activated_by)
        VALUES ($1,'project',$2,'active',$3,$4,'{}','synthetic',clock_timestamp(),'synthetic')\`,
        [paceVersionId,${JSON.stringify(projectKey)},JSON.stringify({planner:{agent:'codex',model:'gpt-5.1-codex',accountAlias:alias}}),JSON.stringify({confidential:false,permittedProviders:['openai','anthropic']})]);
      await pgProviderCapacityStore(control).configureProvider({provider,billingChoice:'paid-api',quotaSource:'token-estimate',fiveHourLimitTokens:100000,weeklyLimitTokens:1000000,weeklyUsedTokens:500000,
        fiveHourWindowStartedAt:new Date(now-60*60000).toISOString(),fiveHourResetAt:new Date(now+240*60000).toISOString(),weekStartedAt:new Date(now-3*86400000).toISOString(),weeklyResetAt:new Date(now+4*86400000).toISOString()});
      await enqueueJiraRun(scheduler,{jiraKey:paceRun.jiraKey,run:4,projectKey:${JSON.stringify(projectKey)},priority:'highest',readyAt:new Date(now-1000).toISOString()});
      for(let tick=0;tick<2;tick++) {
        const leases=await maintenanceScheduler.leaseEligible({batchSize:5});
        assert.equal(leases.some(task=>task.jiraKey===paceRun.jiraKey && task.run===4),false);
      }
      let pace=await pgProviderCapacityStore(control).readOverview(provider);
      assert.equal(pace.providers[0].paceStatus,'awaiting-decision');
      assert.equal(pace.notifications.filter(n=>n.eventType==='weekly-pace-exceeded').length,1);
      assert.equal((await control.query('SELECT 1 FROM provider_capacity_steps WHERE jira_key=$1 AND run=4',[paceRun.jiraKey])).rowCount,0);
      assert.equal((await control.query('SELECT 1 FROM step_budget_reservations WHERE jira_key=$1 AND run=4',[paceRun.jiraKey])).rowCount,0);
      await pgProviderCapacityStore(control).recordPaceDecision({provider,decision:'continue-past-pace',actor:'synthetic-operator'});
      await scheduler.configureLimit({scope:'project',key:${JSON.stringify(projectKey)},limit:0,actor:'synthetic-operator'});
      assert.equal((await maintenanceScheduler.leaseEligible({batchSize:5})).some(task=>task.jiraKey===paceRun.jiraKey && task.run===4),false);
      await scheduler.configureLimit({scope:'project',key:${JSON.stringify(projectKey)},limit:1,actor:'synthetic-operator'});
      assert.ok((await maintenanceScheduler.leaseEligible({batchSize:5})).some(task=>task.jiraKey===paceRun.jiraKey && task.run===4));
      pace=await pgProviderCapacityStore(control).readOverview(provider);
      assert.equal(pace.providers[0].paceStatus,'decided');
      assert.equal(pace.notifications.filter(n=>n.eventType==='weekly-pace-exceeded').length,1);
      // An in-flight native prompt spanning both windows still consumes its estimate
      // from the new windows until completion replaces that reservation exactly once.
      const beforeReset=new Date(), resetAt=new Date(+beforeReset+60000), afterReset=new Date(+resetAt+60000);
      await pgProviderCapacityStore(control).configureProvider({provider:writerProvider,billingChoice:'paid-api',quotaSource:'token-estimate',
        fiveHourLimitTokens:100,fiveHourUsedTokens:0,weeklyLimitTokens:100,weeklyUsedTokens:0,
        fiveHourWindowStartedAt:new Date(+resetAt-5*3600000).toISOString(),fiveHourResetAt:resetAt.toISOString(),
        weekStartedAt:new Date(+resetAt-7*86400000).toISOString(),weeklyResetAt:resetAt.toISOString(),now:beforeReset.toISOString()});
      for(const n of [5,6]){
        await writer.query(\`INSERT INTO run_policy_pins(jira_key,run,project_key,policy_missing,confidential,permitted_providers) VALUES ($1,$2,$3,false,false,ARRAY['anthropic'])\`,[run.jiraKey,n,${JSON.stringify(projectKey)}]);
        const request={...writerInput,run:n};
        const estimate=await previewTaskPaidCost(control,request,actor);assert.ok(estimate?.estimatedAdditionalCostMicros>0);
        assert.ok(await grantTaskPaidConsent(control,{...request,approvedAdditionalCostMicros:estimate.estimatedAdditionalCostMicros},actor));
      }
      const capacityStore=pgProviderCapacityStore(writer);
      const native=()=>({callId:randomUUID(),adapter:'claude-code',accountId:writerAccountId,accountAlias:writerAlias,connectionRevision:writerRevision,validationId:writerValidation,estimatedAdditionalCostMicros:10000});
      const check=(reservationId,runNumber,estimatedTokens,at)=>capacityStore.checkStepCapacity({budgetReservationId:reservationId,jiraKey:run.jiraKey,run:runNumber,stepNumber:5,provider:writerProvider,model:'Sonnet',
        billingChoice:'paid-api',estimatedTokens,priority:'high',now:at.toISOString()},native());
      const inFlight=await check(${JSON.stringify(rolloverReservation)},5,60,beforeReset);assert.equal(inFlight.status,'allowed');
      const nextHour=await check(${JSON.stringify(nextReservation)},6,60,afterReset);assert.equal(nextHour.reason,'five-hour-window-full');
      const nextWeek=await check(${JSON.stringify(nextReservation)},6,30,afterReset);assert.equal(nextWeek.reason,'interactive-reserve-reached');
      const terminal=await capacityStore.completeStepUsage({stepCheckId:inFlight.stepCheckId,actualTokens:60,now:afterReset.toISOString()});
      assert.equal(terminal.provider.fiveHourUsedTokens,60);assert.equal(terminal.provider.weeklyUsedTokens,60);
      assert.equal((await check(${JSON.stringify(nextReservation)},6,30,afterReset)).reason,'interactive-reserve-reached');
      console.log('native paid admission fixture passed');
    } finally {
      await client?.shutdown();
      await scheduler.finish(paceRun,'cancelled','synthetic pace test cleanup').catch(()=>undefined);
      await control.query("UPDATE agent_assignment_versions SET status='superseded',superseded_at=clock_timestamp() WHERE version_id=$1",[paceVersionId]).catch(()=>undefined);
      await control.query("UPDATE subscription_accounts SET connection_state='disconnected', disconnected_at=clock_timestamp() WHERE account_id = ANY($1::uuid[])",[[accountId,writerAccountId]]).catch(()=>undefined);
      await writer.end();await control.end();await maintenance.end();
    }
  `;
  const result=execFileSync('docker',['compose','exec','-T','worker','node','--input-type=module','-'],{encoding:'utf8',timeout:60_000,input:script});
  assert.match(result,/native paid admission fixture passed/);
});

test('real PostgreSQL fallback settings are revision-bound and controlled/automatic rebinding is limited to verified pristine denial',async()=>{
  const suffix=randomInt(100000,999999), projectKey='FB'+suffix;
  const budget=await createBudgetScope(suffix,projectKey);
  for(let run=1;run<=6;run++)await budget.reserve(4,run);
  const script=`
    import assert from 'node:assert/strict';
    import {createRequire} from 'node:module';
    import {randomUUID} from 'node:crypto';
    import {mkdir} from 'node:fs/promises';
    const require=createRequire(import.meta.url);
    const {Pool}=require('pg');
    const {changeProviderFallbackSettings,readProviderFallbackSettings,prepareProviderFallback,applyProviderFallback}=require('./dist/provider-fallback-store.js');
    const {providerCapacityKey}=require('./dist/provider-capacity-admission.js');
    const {pgProviderCapacityStore}=require('./dist/provider-capacity-store.js');
    const {withModelCallAccounting}=require('./dist/model-call-accounting.js');
    const {fallbackDenialProof}=require('./dist/provider-fallback-policy.js');
    const {pgBudgetStore}=require('./dist/budget-store.js');
    const {AcpClient}=require('./dist/acp-client.js');
    const {decisionStore}=require('./dist/decision-store.js');
    const {resolvePinnedAgentExecution}=require('./dist/agent-execution.js');
    const writer=new Pool({connectionString:'postgresql://event_writer:local-event-writer@postgres:5432/erwin'});
    const control=new Pool({connectionString:'postgresql://control_writer:local-control-writer@postgres:5432/erwin'});
    const jiraKey=${JSON.stringify(budget.jiraKey)}, projectKey=${JSON.stringify(projectKey)};
    const actor={kind:'user',actor:'synthetic-fallback-admin-${suffix}@example.test',userId:'fallback-admin-${suffix}',globalRole:'admin',projectRoles:{},authenticatedAt:new Date().toISOString()};
    let client, targetClient,previousHealth;const aliases=[];
    try{
      await control.query("INSERT INTO auth_users(user_id,email,display_name,global_role) VALUES($1,$2,'Synthetic fallback admin','admin')",[actor.userId,actor.actor]);
      const seed=(await control.query("SELECT * FROM subscription_accounts WHERE provider='codex' AND validation_status='available' AND account_alias LIKE 'test-bootstrap-%' LIMIT 1")).rows[0];assert.ok(seed);
      async function account(label,full,adapter='codex'){
        const source=adapter==='codex'?seed:(await control.query("SELECT * FROM subscription_accounts WHERE provider='claude-code' AND validation_status='available' AND account_alias LIKE 'test-bootstrap-%' LIMIT 1")).rows[0];assert.ok(source);
        const accountId=randomUUID(),connectionRevision=randomUUID(),validationId=randomUUID(),accountAlias='fallback-'+label+'-${suffix}@example.test';aliases.push(accountId);const configHome='/tmp/fallback-'+label+'-${suffix}';await mkdir(configHome,{recursive:true,mode:0o700});
        await control.query(\`INSERT INTO subscription_accounts(account_id,provider,account_alias,connection_state,connection_revision,validation_status,billing,connection_config,capabilities,validation_sample,unavailable_reasons,validation_id,validated_at,owner_user_id,project_access_mode,project_access_keys)
          VALUES($1,$9,$2,'available',$3,'available',$4,$5,$6,$7,'[]'::jsonb,$8,clock_timestamp(),'subscription-test-fixture-owner','selected-projects',$10::text[])\`,[accountId,accountAlias,connectionRevision,JSON.stringify({choice:'subscription'}),JSON.stringify({...source.connection_config,configHome}),source.capabilities,source.validation_sample,validationId,adapter,[${JSON.stringify(projectKey)}]]);
        await control.query("INSERT INTO subscription_account_validations(validation_id,account_id,status,report,validated_at) VALUES($1,$2,'available','{}',clock_timestamp())",[validationId,accountId]);
        const now=Date.now();await pgProviderCapacityStore(control).configureProvider({provider:providerCapacityKey(adapter==='codex'?'openai':'anthropic',accountId),billingChoice:'subscription',quotaSource:'token-estimate',fiveHourLimitTokens:100000000,fiveHourUsedTokens:full?100000000:0,weeklyLimitTokens:1000000000,fiveHourWindowStartedAt:new Date(now-3600000).toISOString(),fiveHourResetAt:new Date(now+14400000).toISOString(),weekStartedAt:new Date(now-3*86400000).toISOString(),weeklyResetAt:new Date(now+4*86400000).toISOString()});
        return {accountAlias,accountId,connectionRevision,validationId};
      }
      const primary=await account('primary',true),target=await account('target',false),outageTarget=await account('outage-target',false,'claude-code');
      const fake=\"let prompts=0;require('readline').createInterface({input:process.stdin}).on('line',l=>{const r=JSON.parse(l);if(r.method==='session/prompt')prompts++;process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:r.method==='session/prompt'?{stopReason:'end_turn',usage:{inputTokens:2,outputTokens:3}}:{prompts}})+'\\\\n')})\";
      client=AcpClient.start({command:process.execPath,args:['-e',fake],cwd:process.cwd(),env:{PATH:process.env.PATH},telemetryRole:'planner',telemetryProvider:'codex',model:'gpt-5.1-codex',costBillingMode:'subscription',capacityAccount:primary});
      targetClient=AcpClient.start({command:process.execPath,args:['-e',fake],cwd:process.cwd(),env:{PATH:process.env.PATH},telemetryRole:'planner',telemetryProvider:'codex',model:'gpt-5.1-codex',costBillingMode:'subscription',capacityAccount:target});
      const worker=withModelCallAccounting({async produceTaskPlan(){return client.request('session/prompt',{sessionId:'fixture',prompt:[]});}},writer,()=>({activityId:'fallback-fixture'}),{ERWIN_DEPLOYMENT_MODE:'production'});
      const targetWorker=withModelCallAccounting({async produceTaskPlan(){return targetClient.request('session/prompt',{sessionId:'fixture',prompt:[]});}},writer,()=>({activityId:'fallback-target-fixture'}),{ERWIN_DEPLOYMENT_MODE:'production'});
      const alternative={role:'planner',adapter:'codex',model:'gpt-5.1-codex',accountAlias:target.accountAlias};
      async function setMode(mode,choice=alternative){const previous=await readProviderFallbackSettings(control);const result=await changeProviderFallbackSettings(control,{mode,candidates:[choice]},previous.revision,actor);assert.ok(result);assert.equal(await changeProviderFallbackSettings(control,{mode,candidates:[choice]},previous.revision,actor),null);return result;}
      async function denied(n){
        const run={jiraKey,run:n,executionId:randomUUID(),workflowId:'fallback-test'};
        await writer.query(\`INSERT INTO run_policy_pins(jira_key,run,project_key,policy_missing,confidential,permitted_providers) VALUES($1,$2,$3,false,false,ARRAY['openai','anthropic'])\`,[jiraKey,n,projectKey]);
        await writer.query(\`INSERT INTO run_agent_assignment_pins(jira_key,run,role,agent,model,account_alias,model_provider,source,assignment,validation) VALUES($1,$2,'planner','codex','gpt-5.1-codex',$3,'openai','default','{"roleContractVersion":"1.0.0"}','{}'),($1,$2,'reviewer','claude-code','Sonnet',NULL,'anthropic','default','{}','{}')\`,[jiraKey,n,primary.accountAlias]);
        let proof;try{await worker.produceTaskPlan(run,4);}catch(e){proof=fallbackDenialProof(e,'plan');}assert.ok(proof,'host verified capacity denial proof');
        await pgBudgetStore(writer).settleStep({run,stepNumber:4,step:'implement',terminalOutcome:'failed',actualCostMicros:10000,useModelCalls:true});
        return {run,proof};
      }
      await setMode('new-run');const a=await denied(1);assert.equal((await prepareProviderFallback(writer,a.run,a.proof,'http://127.0.0.1:3000/fixture')).proposal,null);assert.equal(await applyProviderFallback(writer,a.run,a.proof),false);
      await setMode('controlled');const b=await denied(2);const pending=(await prepareProviderFallback(writer,b.run,b.proof,'http://127.0.0.1:3000/fixture')).proposal;assert.equal(pending.mode,'controlled');assert.equal(await applyProviderFallback(writer,b.run,b.proof),false);
      await decisionStore(writer).recordHumanDecision(b.run,{gate:'provider-fallback',revision:b.proof.callId,decisionRound:1,actor:actor.actor,action:'approve',channel:'dashboard',decidedAt:new Date().toISOString()});
      const primaryPolicy=providerCapacityKey('openai',primary.accountId);
      await control.query("UPDATE provider_capacity_policies SET pace_status='awaiting-decision' WHERE provider=$1",[primaryPolicy]);
      assert.equal(await applyProviderFallback(writer,b.run,b.proof),false,'pending primary pace decision supersedes prior controlled approval');
      assert.equal((await prepareProviderFallback(writer,b.run,b.proof,'http://127.0.0.1:3000/fixture')).proposal,null,'pending primary pace decision suppresses stale proposal');
      await pgProviderCapacityStore(control).recordPaceDecision({provider:primaryPolicy,decision:'stop-all-new-work',actor:actor.actor});
      assert.equal(await applyProviderFallback(writer,b.run,b.proof),false,'stop-all supersedes prior controlled approval');
      assert.equal((await writer.query('SELECT 1 FROM run_provider_fallback_bindings WHERE denial_call_id=$1',[b.proof.callId])).rowCount,0);
      await pgProviderCapacityStore(control).recordPaceDecision({provider:primaryPolicy,decision:'continue-past-pace',actor:actor.actor});
      assert.deepEqual(await Promise.all([applyProviderFallback(writer,b.run,b.proof),applyProviderFallback(writer,b.run,b.proof)]),[true,true]);
      assert.equal((await writer.query("SELECT account_alias FROM run_agent_assignment_pins WHERE jira_key=$1 AND run=2 AND role='planner'",[jiraKey])).rows[0].account_alias,primary.accountAlias,'initial immutable pin retained');
      assert.equal((await writer.query("SELECT account_alias FROM effective_run_agent_assignment_pins WHERE jira_key=$1 AND run=2 AND role='planner'",[jiraKey])).rows[0].account_alias,target.accountAlias);
      const fresh=await pgBudgetStore(writer).reserveStep({run:b.run,stepNumber:4,attempt:2,step:'implement',estimatedCostMicros:10000,reservedCostMicros:10000,billingMode:'subscription',budget:{globalAccountId:'global:pcap-${suffix}',projectAccountId:'project:pcap-${suffix}',taskCeilingMicros:10000000}});assert.equal(fresh.status,'reserved');
      const resolved=await resolvePinnedAgentExecution(writer,b.run,'planner',process.env,undefined,4);assert.equal(resolved.capacityAccount.accountId,target.accountId);
      await targetWorker.produceTaskPlan(b.run,4);assert.equal((await targetClient.request('fixture/count',{})).prompts,1);
      await pgBudgetStore(writer).settleStep({run:b.run,stepNumber:4,attempt:2,step:'implement',terminalOutcome:'succeeded',actualCostMicros:10000,useModelCalls:true});
      await setMode('automatic');const c=await denied(3);assert.equal((await prepareProviderFallback(writer,c.run,c.proof,'http://127.0.0.1:3000/fixture')).proposal.mode,'automatic');assert.equal(await applyProviderFallback(writer,c.run,c.proof),true);
      const stale=await denied(4);assert.ok((await prepareProviderFallback(writer,stale.run,stale.proof,'http://127.0.0.1:3000/fixture')).proposal);await setMode('controlled');assert.equal(await applyProviderFallback(writer,stale.run,stale.proof),false,'changed settings invalidate pending fallback');
      const changed=await denied(5);assert.ok((await prepareProviderFallback(writer,changed.run,changed.proof,'http://127.0.0.1:3000/fixture')).proposal);await control.query('UPDATE subscription_accounts SET connection_revision=$2 WHERE account_id=$1',[target.accountId,randomUUID()]);
      await decisionStore(writer).recordHumanDecision(changed.run,{gate:'provider-fallback',revision:changed.proof.callId,actor:actor.actor,action:'approve',channel:'dashboard',decidedAt:new Date().toISOString()});assert.equal(await applyProviderFallback(writer,changed.run,changed.proof),false,'account reconnect invalidates approval');
      previousHealth=(await control.query("SELECT * FROM provider_routing_health WHERE provider='openai'")).rows[0]??null;
      await control.query(\`INSERT INTO provider_routing_health(provider,state,updated_by) VALUES('openai','outage',$1) ON CONFLICT(provider) DO UPDATE SET state='outage',updated_by=EXCLUDED.updated_by,updated_at=clock_timestamp()\`,[actor.actor]);
      await setMode('automatic',{role:'planner',adapter:'claude-code',model:'Sonnet',accountAlias:outageTarget.accountAlias});
      await pgProviderCapacityStore(control).recordPaceDecision({provider:primaryPolicy,decision:'stop-all-new-work',actor:actor.actor});
      const outage=await denied(6);assert.equal(outage.proof.reason,'verified-provider-outage');
      assert.equal((await prepareProviderFallback(writer,outage.run,outage.proof,'http://127.0.0.1:3000/fixture')).proposal,null,'preexisting primary stop-all supersedes automatic outage fallback');
      await pgProviderCapacityStore(control).recordPaceDecision({provider:primaryPolicy,decision:'continue-past-pace',actor:actor.actor});
      assert.equal((await prepareProviderFallback(writer,outage.run,outage.proof,'http://127.0.0.1:3000/fixture')).proposal.mode,'automatic');
      await pgProviderCapacityStore(control).recordPaceDecision({provider:primaryPolicy,decision:'stop-all-new-work',actor:actor.actor});
      assert.equal(await applyProviderFallback(writer,outage.run,outage.proof),false,'new primary stop-all supersedes automatic outage proposal');
      await pgProviderCapacityStore(control).recordPaceDecision({provider:primaryPolicy,decision:'continue-past-pace',actor:actor.actor});
      assert.equal(await applyProviderFallback(writer,outage.run,outage.proof),true);
      assert.equal((await client.request('fixture/count',{})).prompts,0);
    }finally{if(previousHealth!==undefined)await control.query("UPDATE provider_routing_health SET state=$1,reason=$2,updated_by=$3,updated_at=COALESCE($4,clock_timestamp()) WHERE provider='openai'",[previousHealth?.state??'healthy',previousHealth?.reason??null,previousHealth?.updated_by??'system',previousHealth?.updated_at??null]);const previous=await readProviderFallbackSettings(control);await changeProviderFallbackSettings(control,{mode:'controlled',candidates:[]},previous.revision,actor);await Promise.allSettled([client?.shutdown(),targetClient?.shutdown()]);await writer.end();await control.end();}
  `;
  await execFileAsync('docker',['compose','exec','-T','api','node','--input-type=module','-e',script],{timeout:120000,maxBuffer:1024*1024});
});

test('authoritative weekly reset earlier than local estimate releases old usage and pace at genuine reset',async()=>{
  const suffix=randomInt(100000,999999),provider='earlier-reset-'+suffix;
  const now='2026-12-18T01:00:00.000Z',reported='2026-12-18T03:00:00.000Z';
  const configured=await api('/provider-capacity/providers/'+provider,{method:'PUT',body:JSON.stringify({billingChoice:'subscription',quotaSource:'token-estimate',fiveHourLimitTokens:100000,weeklyLimitTokens:1000000,weeklyUsedTokens:800000,fiveHourWindowStartedAt:'2026-12-18T00:00:00.000Z',fiveHourResetAt:'2026-12-18T05:00:00.000Z',weekStartedAt:'2026-12-14T00:00:00.000Z',weeklyResetAt:'2026-12-21T00:00:00.000Z',now})});assert.equal(configured.status,200);
  const held=await api('/provider-capacity/providers/'+provider+'/limit-error',{method:'POST',body:JSON.stringify({scope:'weekly',resetAt:reported,now})});assert.equal(held.status,200);assert.equal(held.body.provider.weeklyResetAt,reported);
  const suffixBudget=await createBudgetScope(suffix,'RESET'),budgetReservationId=await suffixBudget.reserve(1);
  const admitted=await api('/provider-capacity/check',{method:'POST',body:JSON.stringify({budgetReservationId,jiraKey:suffixBudget.jiraKey,run:1,stepNumber:1,provider,estimatedTokens:1,now:reported})});
  assert.equal(admitted.status,200,JSON.stringify(admitted.body));assert.equal(admitted.body.provider.weeklyUsedTokens,0);assert.equal(admitted.body.provider.paceStatus,'within-pace');
});
