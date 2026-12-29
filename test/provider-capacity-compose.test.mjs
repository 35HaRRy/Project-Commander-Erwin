import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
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
