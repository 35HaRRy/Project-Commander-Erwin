import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveModelCost, aggregateModelCosts, modelCostEvidenceRanks } from '../dist/model-cost.js';

const price = { inputMicrosPerMillionTokens: 3_000_000, outputMicrosPerMillionTokens: 15_000_000 };
test('model cost evidence is ranked and price is never implicitly supplied', () => {
  const input = { reservationMicros: 1000, usage: { inputTokens: 20, outputTokens: 10 }, localEstimate: { inputTokens: 15, outputTokens: 5 }, price };
  assert.deepEqual(resolveModelCost({...input, verifiedCostMicros: 200}), { costMicros: 200, source: 'provider-cost', usage: input.usage });
  assert.deepEqual(resolveModelCost(input), {costMicros: 210, source: 'actual-tokens', usage: input.usage});
  assert.deepEqual(resolveModelCost({...input, usage: undefined}), {costMicros: 120, source: 'local-estimate', usage: input.localEstimate});
  assert.deepEqual(resolveModelCost({...input, price: undefined}), {costMicros: 1000, source: 'reservation'});
  assert.ok(modelCostEvidenceRanks['provider-cost'] > modelCostEvidenceRanks['actual-tokens']);
  assert.throws(() => resolveModelCost({...input, verifiedCostMicros: -1}));
});
test('known distinct calls sum, duplicate call IDs cannot inflate expense, missing measurements consume the reservation once', () => {
  const measured = {callId: 'a', costMicros: 70, source: 'actual-tokens'};
  const unknown = {callId: 'b', costMicros: 0, source: 'reservation'};
  assert.deepEqual(aggregateModelCosts([measured, measured], 100), {costMicros: 70, source: 'actual-tokens'});
  assert.deepEqual(aggregateModelCosts([measured, unknown, unknown], 100), {costMicros: 100, source: 'reservation'});
  assert.deepEqual(aggregateModelCosts([measured, {...measured, callId: 'retry'}, unknown], 100), {costMicros: 140, source: 'reservation'});
  assert.deepEqual(aggregateModelCosts([measured, {...measured, costMicros: 80, source: 'provider-cost'}], 100), {costMicros: 80, source: 'provider-cost'});
});

test('hold actions do not inflate a task increase or claim fixed ceilings reset', async () => {
  const { budgetHoldActionOptions, validateBudgetHoldCommand } = await import('../dist/run-recovery.js');
  const task = { scope: 'task', ceilingMicros: 101, requiredIncreaseMicros: 40, resetAt: null };
  assert.equal(budgetHoldActionOptions(task).increase25Micros, 26);
  assert.equal(budgetHoldActionOptions(task).resetEnabled, false);
  assert.equal(validateBudgetHoldCommand(task, { command: 'continue', budgetAction: 'increase-25' }).increaseMicros, 26);
  assert.equal(validateBudgetHoldCommand(task, { command: 'continue', budgetAction: 'custom', extraBudgetMicros: 12 }).increaseMicros, 12);
  assert.match(validateBudgetHoldCommand(task, { command: 'continue', budgetAction: 'wait-reset' }).error, /do not reset/);
  const parent = {scope: 'project', ceilingMicros: 1000, requiredIncreaseMicros: null, resetAt: '2027-01-01T00:00:00.000Z'};
  assert.match(validateBudgetHoldCommand(parent, { command: 'continue', budgetAction: 'increase-25' }).error, /Task/);
  assert.equal(budgetHoldActionOptions(parent).resetEnabled, true);
});

test('only terminal directional token measurements count; cumulative context samples do not', async () => {
  const { terminalTokenUsage } = await import('../dist/model-call-accounting.js');
  assert.deepEqual(terminalTokenUsage({usage: {inputTokens: 25, outputTokens: 12}}), {inputTokens: 25, outputTokens: 12});
  assert.equal(terminalTokenUsage({usage: {used: 100, size: 200, cost: {amount: 0, currency: 'USD'}}}), undefined);
  assert.equal(terminalTokenUsage({usage: {inputTokens: -1, outputTokens: 2}}), undefined);
  assert.equal(terminalTokenUsage({usage: {inputTokens: 1.5, outputTokens: 2}}), undefined);
});
test('budget Slack offers precise actions but does not offer reset for fixed task limits', async () => {
  const { buildRecoverySlackMessage } = await import('../dist/run-recovery.js');
  const run = {jiraKey:'COST-1', run:1, workflowId:'wf', executionId:'4f341c33-ff90-4ece-9382-d3efb39d4f49'};
  const checkpoint = {checkpointId:'budget:4:1', kind:'budget-block', stepNumber:4, step:'plan', detail:'held', requiredBudgetIncreaseMicros:20,
    budgetHold:{scope:'task', ceilingMicros:100, requiredIncreaseMicros:20, resetAt:null}};
  const fixed = buildRecoverySlackMessage({run, checkpoint, supervisor:'U123'});
  assert.match(fixed.message.text, /do not reset/);
  assert.deepEqual(fixed.message.blocks[1].elements.map(item=>item.action_id), ['recovery:increase-25','recovery:custom','recovery:remind','recovery:restart-from-plan','recovery:cancel']);
  const renewable = buildRecoverySlackMessage({run, checkpoint: {...checkpoint, budgetHold:{scope:'project', ceilingMicros:100, requiredIncreaseMicros:null, resetAt:'2027-01-01T00:00:00.000Z'}}, supervisor:'U123'});
  assert.match(renewable.message.text, /estimated UTC.*2027-01-01/);
  assert.deepEqual(renewable.message.blocks[1].elements.map(item=>item.action_id), ['recovery:remind','recovery:wait-reset','recovery:restart-from-plan','recovery:cancel']);
});
