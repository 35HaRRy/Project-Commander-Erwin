import assert from 'node:assert/strict';
import { test } from 'node:test';

test('charges identical API-equivalent usage across subscription and API access', async () => {
  const { chargeApiEquivalentUsage } = await import('../dist/shared-budget.js');
  const price = { inputMicrosPerMillionTokens: 3_000_000, outputMicrosPerMillionTokens: 15_000_000 };
  const usage = { inputTokens: 100_000, outputTokens: 20_000 };

  const subscriptionCharge = chargeApiEquivalentUsage({
    billingMode: 'subscription',
    usage,
    price,
    provider: 'claude-code',
    model: 'claude-sonnet-4-6',
  });
  const apiCharge = chargeApiEquivalentUsage({
    billingMode: 'api',
    usage,
    price,
    provider: 'claude-code',
    model: 'claude-sonnet-4-6',
  });

  assert.equal(subscriptionCharge.costMicros, 600_000);
  assert.equal(apiCharge.costMicros, 600_000);
  assert.equal(subscriptionCharge.billingMode, 'subscription');
  assert.equal(apiCharge.billingMode, 'api');
  assert.equal(subscriptionCharge.inputTokens, 100_000);
  assert.equal(subscriptionCharge.outputTokens, 20_000);
});

test('enforces configurable 10-15% buffer range and computes reserve and new-work limits', async () => {
  const {
    validateBufferPercent,
    bufferReserveMicros,
    newWorkLimitMicros,
    warningThresholdMicros,
    isWarningReached,
    isBufferReached,
  } = await import('../dist/shared-budget.js');

  assert.equal(validateBufferPercent(10), 10);
  assert.equal(validateBufferPercent(12), 12);
  assert.equal(validateBufferPercent(15), 15);
  assert.throws(() => validateBufferPercent(9), /between 10 and 15/);
  assert.throws(() => validateBufferPercent(16), /between 10 and 15/);
  assert.throws(() => validateBufferPercent(12.5), /between 10 and 15/);

  assert.equal(bufferReserveMicros(10_000, 10), 1_000);
  assert.equal(newWorkLimitMicros(10_000, 10), 9_000);
  assert.equal(bufferReserveMicros(10_000, 15), 1_500);
  assert.equal(newWorkLimitMicros(10_000, 15), 8_500);
  assert.equal(warningThresholdMicros(10_000), 8_000);

  assert.equal(isWarningReached(7_999, 10_000), false);
  assert.equal(isWarningReached(8_000, 10_000), true);
  assert.equal(isBufferReached(8_500, 10_000, 15), false);
  assert.equal(isBufferReached(8_501, 10_000, 15), true);
  assert.equal(isBufferReached(9_999, 10_000, 0), false);
});

test('validates and advances YYYY-MM billing periods across year boundaries', async () => {
  const { validatePeriodMonth, nextPeriodMonth, currentUtcPeriodMonth } = await import('../dist/shared-budget.js');

  assert.equal(validatePeriodMonth('2026-12'), '2026-12');
  assert.equal(nextPeriodMonth('2026-11'), '2026-12');
  assert.equal(nextPeriodMonth('2026-12'), '2027-01');
  assert.equal(currentUtcPeriodMonth(new Date('2026-12-21T13:00:00.000Z')), '2026-12');
  assert.throws(() => validatePeriodMonth('2026-13'), /YYYY-MM/);
  assert.throws(() => validatePeriodMonth('2026-00'), /YYYY-MM/);
  assert.throws(() => validatePeriodMonth('2026-1'), /YYYY-MM/);
});
