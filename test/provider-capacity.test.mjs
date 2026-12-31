import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  INTERACTIVE_RESERVE_PERCENT,
  ProviderCapacityInputError,
  agentWeeklyLimitTokens,
  allowedPaceTokens,
  elapsedWeekShare,
  evaluateProviderCapacity,
  interactiveReserveTokens,
  selectPermittedFallback,
} from '../dist/provider-capacity.js';

const weekStart = new Date('2026-12-14T00:00:00.000Z');
const weekReset = new Date('2026-12-21T00:00:00.000Z');
const fiveHourStart = new Date('2026-12-16T00:00:00.000Z');
const fiveHourReset = new Date('2026-12-16T05:00:00.000Z');

function basePolicy(overrides = {}) {
  return {
    provider: 'anthropic',
    billingChoice: 'subscription',
    quotaSource: 'token-estimate',
    fiveHourLimitTokens: 100_000,
    fiveHourUsedTokens: 0,
    fiveHourWindowStartedAt: fiveHourStart,
    fiveHourResetAt: fiveHourReset,
    fiveHourFullUntil: null,
    weeklyLimitTokens: 1_000_000,
    weeklyUsedTokens: 0,
    weekStartedAt: weekStart,
    weeklyResetAt: weekReset,
    weeklyFullUntil: null,
    paceBufferPercent: 5,
    paceStatus: 'within-pace',
    activePaceDecision: null,
    ...overrides,
  };
}

test('reserves 20% of weekly quota for interactive sessions and calculates weekly pace', () => {
  assert.equal(INTERACTIVE_RESERVE_PERCENT, 20);
  assert.equal(interactiveReserveTokens(1_000_000), 200_000);
  assert.equal(agentWeeklyLimitTokens(1_000_000), 800_000);
  // Rounds reserve up so agents never cross the 20% line
  assert.equal(interactiveReserveTokens(101), 21);
  assert.equal(agentWeeklyLimitTokens(101), 80);

  // Midweek: 3.5 days elapsed = 50% of week
  const midWeek = new Date('2026-12-17T12:00:00.000Z');
  assert.equal(elapsedWeekShare(weekStart, midWeek, weekReset), 0.5);
  // 50% elapsed + 5% buffer = 55% of 800,000 = 440,000
  assert.equal(allowedPaceTokens(1_000_000, weekStart, midWeek, 5, weekReset), 440_000);

  assert.throws(() => interactiveReserveTokens(-1), ProviderCapacityInputError);
  assert.throws(() => allowedPaceTokens(1_000_000, weekStart, midWeek, 26, weekReset), ProviderCapacityInputError);
});

test('honors five-hour windows, reset times, limit errors, and the 20% weekly interactive reserve', () => {
  const midWindow = new Date('2026-12-16T02:00:00.000Z');

  // Five-hour window full
  const fullWindow = evaluateProviderCapacity({
    policy: basePolicy({ fiveHourUsedTokens: 90_000 }),
    estimatedTokens: 20_000,
    priority: 'normal',
    now: midWindow,
  });
  assert.equal(fullWindow.status, 'limit-blocked');
  assert.equal(fullWindow.reason, 'five-hour-window-full');
  assert.equal(fullWindow.resetAt.toISOString(), fiveHourReset.toISOString());

  // After five-hour reset time, window resets and work is allowed
  const afterFiveHourReset = new Date('2026-12-16T05:00:01.000Z');
  const afterReset = evaluateProviderCapacity({
    policy: basePolicy({ fiveHourUsedTokens: 95_000 }),
    estimatedTokens: 20_000,
    priority: 'normal',
    now: afterFiveHourReset,
  });
  assert.equal(afterReset.status, 'allowed');
  assert.equal(afterReset.effectiveFiveHourUsedTokens, 0);

  // Provider limit error marks provider full until reset even if token counter is low
  const limitError = evaluateProviderCapacity({
    policy: basePolicy({ fiveHourUsedTokens: 1_000, fiveHourFullUntil: fiveHourReset }),
    estimatedTokens: 5_000,
    priority: 'normal',
    now: midWindow,
  });
  assert.equal(limitError.status, 'limit-blocked');
  assert.equal(limitError.reason, 'provider-limit-error');
  assert.equal(limitError.resetAt.toISOString(), fiveHourReset.toISOString());

  // 20% interactive reserve is enforced even when continue-past-pace is active
  const nearEndOfWeek = new Date('2026-12-20T20:00:00.000Z');
  const reserveBlocked = evaluateProviderCapacity({
    policy: basePolicy({
      weeklyUsedTokens: 790_000,
      paceStatus: 'decided',
      activePaceDecision: 'continue-past-pace',
    }),
    estimatedTokens: 15_000,
    priority: 'high',
    now: nearEndOfWeek,
  });
  assert.equal(reserveBlocked.status, 'limit-blocked');
  assert.equal(reserveBlocked.reason, 'interactive-reserve-reached');
  assert.equal(reserveBlocked.resetAt.toISOString(), weekReset.toISOString());
});

test('evaluates weekly pace exceeded and all four weekly pace decisions', () => {
  // 2 days into 7-day week => ~28.57% + 5% buffer => ~268,571 tokens allowed
  const dayTwo = new Date('2026-12-16T00:00:00.000Z');

  // Exceeding pace pauses new starts for operator decision
  const exceeded = evaluateProviderCapacity({
    policy: basePolicy({ weeklyUsedTokens: 265_000 }),
    estimatedTokens: 10_000,
    priority: 'normal',
    now: dayTwo,
  });
  assert.equal(exceeded.status, 'paused-for-pace-decision');
  assert.equal(exceeded.reason, 'weekly-pace-exceeded');

  // Already awaiting decision pauses even small new starts
  const awaiting = evaluateProviderCapacity({
    policy: basePolicy({ weeklyUsedTokens: 100_000, paceStatus: 'awaiting-decision' }),
    estimatedTokens: 1_000,
    priority: 'high',
    now: dayTwo,
  });
  assert.equal(awaiting.status, 'paused-for-pace-decision');

  // Decision 1: move-to-fallback
  const moveToFallback = evaluateProviderCapacity({
    policy: basePolicy({
      weeklyUsedTokens: 300_000,
      paceStatus: 'decided',
      activePaceDecision: 'move-to-fallback',
    }),
    estimatedTokens: 10_000,
    priority: 'normal',
    now: dayTwo,
  });
  assert.equal(moveToFallback.status, 'fallback-required');

  // Decision 2: postpone-low-priority
  const lowPostponed = evaluateProviderCapacity({
    policy: basePolicy({
      weeklyUsedTokens: 300_000,
      paceStatus: 'decided',
      activePaceDecision: 'postpone-low-priority',
    }),
    estimatedTokens: 10_000,
    priority: 'low',
    now: dayTwo,
  });
  assert.equal(lowPostponed.status, 'postponed-low-priority');

  const highAllowed = evaluateProviderCapacity({
    policy: basePolicy({
      weeklyUsedTokens: 300_000,
      paceStatus: 'decided',
      activePaceDecision: 'postpone-low-priority',
    }),
    estimatedTokens: 10_000,
    priority: 'high',
    now: dayTwo,
  });
  assert.equal(highAllowed.status, 'allowed');

  // Decision 3: continue-past-pace (within 80% agent limit)
  const continuePast = evaluateProviderCapacity({
    policy: basePolicy({
      weeklyUsedTokens: 300_000,
      paceStatus: 'decided',
      activePaceDecision: 'continue-past-pace',
    }),
    estimatedTokens: 10_000,
    priority: 'low',
    now: dayTwo,
  });
  assert.equal(continuePast.status, 'allowed');

  // Decision 4: stop-all-new-work
  const stopped = evaluateProviderCapacity({
    policy: basePolicy({
      weeklyUsedTokens: 300_000,
      paceStatus: 'decided',
      activePaceDecision: 'stop-all-new-work',
    }),
    estimatedTokens: 10_000,
    priority: 'critical',
    now: dayTwo,
  });
  assert.equal(stopped.status, 'stopped-by-pace-decision');

  // Quota exhaustion must not bypass active stop, pause, or low-priority postponement via fallback
  const stoppedWhileFiveHourFull = evaluateProviderCapacity({
    policy: basePolicy({
      fiveHourUsedTokens: 100_000,
      weeklyUsedTokens: 300_000,
      paceStatus: 'decided',
      activePaceDecision: 'stop-all-new-work',
    }),
    estimatedTokens: 10_000,
    priority: 'critical',
    now: dayTwo,
  });
  assert.equal(stoppedWhileFiveHourFull.status, 'stopped-by-pace-decision');

  const pausedWhileFiveHourFull = evaluateProviderCapacity({
    policy: basePolicy({
      fiveHourUsedTokens: 100_000,
      weeklyUsedTokens: 300_000,
      paceStatus: 'awaiting-decision',
      activePaceDecision: null,
    }),
    estimatedTokens: 10_000,
    priority: 'high',
    now: dayTwo,
  });
  assert.equal(pausedWhileFiveHourFull.status, 'paused-for-pace-decision');

  const lowPostponedWhileFiveHourFull = evaluateProviderCapacity({
    policy: basePolicy({
      fiveHourUsedTokens: 100_000,
      weeklyUsedTokens: 300_000,
      paceStatus: 'decided',
      activePaceDecision: 'postpone-low-priority',
    }),
    estimatedTokens: 10_000,
    priority: 'low',
    now: dayTwo,
  });
  assert.equal(lowPostponedWhileFiveHourFull.status, 'postponed-low-priority');
});

test('selects permitted fallback while keeping billing choices, confidentiality, allowlists, and reviewer independence intact', () => {
  const selection = selectPermittedFallback({
    primaryProvider: 'anthropic',
    requestedBillingChoice: 'subscription',
    permittedProviders: ['anthropic', 'openai', 'opencode'],
    confidential: true,
    role: 'reviewer',
    implementerProvider: 'anthropic',
    candidates: [
      { provider: 'openai', model: 'gpt-5.1-codex', billingChoice: 'paid-api', free: false },
      { provider: 'opencode', model: 'DeepSeek V4.1 Flash Free', billingChoice: 'subscription', free: true },
      { provider: 'google', model: 'gemini', billingChoice: 'subscription', free: false },
      { provider: 'openai', model: 'gpt-5.1-codex', billingChoice: 'subscription', free: false, accountAlias: 'codex-sub' },
    ],
  });

  assert.equal(selection.selected?.provider, 'openai');
  assert.equal(selection.selected?.billingChoice, 'subscription');
  assert.equal(selection.selected?.accountAlias, 'codex-sub');
  assert.deepEqual(
    selection.rejected.map((item) => item.reason),
    ['billing-choice-mismatch', 'confidential-free-model-disallowed', 'provider-not-permitted'],
  );

  // When only paid-api fallback exists for a subscription request, reject it instead of silently switching billing
  const noBillingSwitch = selectPermittedFallback({
    primaryProvider: 'anthropic',
    requestedBillingChoice: 'subscription',
    permittedProviders: ['anthropic', 'openai'],
    confidential: false,
    candidates: [
      { provider: 'openai', model: 'gpt-5.1-codex', billingChoice: 'paid-api', free: false },
    ],
  });
  assert.equal(noBillingSwitch.selected, null);
  assert.equal(noBillingSwitch.rejected[0].reason, 'billing-choice-mismatch');
});

test('old subscription provider receipt does not renew on reset/dashboard reads; genuine limit still wins', () => {
  const now = new Date('2026-12-16T02:00:00.000Z');
  let policy = basePolicy({ quotaSource:'provider-reading', lastReadingAt:new Date(+now-60*60000), reliableLocalUsage:false });
  const blocked = evaluateProviderCapacity({policy,estimatedTokens:1,now});
  assert.equal(blocked.reason,'quota-reading-unavailable');
  assert.equal(blocked.reading.state,'unavailable');
  const estimate = evaluateProviderCapacity({policy:{...policy,reliableLocalUsage:true},estimatedTokens:1,now});
  assert.equal(estimate.status,'allowed');
  assert.equal(estimate.reading.state,'estimate-warning');
  policy = {...policy, fiveHourFullUntil:fiveHourReset};
  assert.equal(evaluateProviderCapacity({policy,estimatedTokens:1,now}).reason,'provider-limit-error');
  assert.equal(evaluateProviderCapacity({policy:{...policy,paceStatus:'decided',activePaceDecision:'stop-all-new-work'},estimatedTokens:1,now}).status,'stopped-by-pace-decision');
});
