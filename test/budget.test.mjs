import assert from 'node:assert/strict';
import { test } from 'node:test';

test('API-equivalent cost is exact token usage multiplied by list price', async () => {
  const { apiEquivalentCostMicros } = await import('../dist/budget.js');
  const price = { inputMicrosPerMillionTokens: 3_000_000, outputMicrosPerMillionTokens: 15_000_000 };
  assert.equal(apiEquivalentCostMicros({ inputTokens: 250_000, outputTokens: 20_000 }, price), 1_050_000);
  assert.equal(apiEquivalentCostMicros({ inputTokens: 1, outputTokens: 0 }, price), 3);
  assert.equal(apiEquivalentCostMicros({ inputTokens: 0, outputTokens: 1 }, price), 15);
  assert.equal(apiEquivalentCostMicros({ inputTokens: 1, outputTokens: 1 }, { inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1 }), 1);
});

test('default simulated usage is deterministic and costs less than the estimate', async () => {
  const { costForStep, defaultBudgetInput } = await import('../dist/budget.js');
  const budget = defaultBudgetInput();
  const estimate = costForStep(budget, 'implement', 'estimate');
  const success = costForStep(budget, 'implement', 'actual', 'success', 'succeeded');
  const retried = costForStep(budget, 'implement', 'actual', 'retry', 'succeeded');
  const failed = costForStep(budget, 'implement', 'actual', 'fail', 'failed');
  assert.ok(estimate > success);
  assert.ok(success < retried && retried < estimate);
  assert.ok(failed < estimate);
});

test('configured token usage overrides the simulated actual usage exactly', async () => {
  const { costForStep, defaultBudgetInput } = await import('../dist/budget.js');
  const budget = defaultBudgetInput();
  budget.steps = [{
    step: 'implement',
    estimatedInputTokens: 1000,
    estimatedOutputTokens: 100,
    actualInputTokens: 250,
    actualOutputTokens: 25,
  }];
  assert.equal(costForStep(budget, 'implement', 'estimate'), 4500);
  assert.equal(costForStep(budget, 'implement', 'actual', 'success', 'succeeded'), 1125);
});

test('reservations cover configured actual usage above the estimate', async () => {
  const { reservationCostForStep, defaultBudgetInput } = await import('../dist/budget.js');
  const budget = defaultBudgetInput();
  budget.steps = [{
    step: 'intake',
    estimatedInputTokens: 1000,
    estimatedOutputTokens: 0,
    actualInputTokens: 2000,
    actualOutputTokens: 0,
  }];
  assert.equal(reservationCostForStep(budget, 'intake'), 6000);
  budget.steps[0].actualInputTokens = 500;
  assert.equal(reservationCostForStep(budget, 'intake'), 3000);
});
