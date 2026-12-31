import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveModelCost, aggregateModelCosts, modelCostEvidenceRanks } from '../dist/model-cost.js';

const price = { inputMicrosPerMillionTokens: 3_000_000, outputMicrosPerMillionTokens: 15_000_000 };
test('model cost evidence is ranked and price is never implicitly supplied', () => {
  const input = { reservationMicros: 1000, usage: { inputTokens: 20, outputTokens: 10 }, localEstimate: { inputTokens: 15, outputTokens: 5 }, price };
  assert.deepEqual(resolveModelCost({...input, verifiedCostMicros: 200}), { costMicros: 200, source: 'provider-cost', usage: input.usage });
  assert.deepEqual(resolveModelCost(input), {costMicros: 210, source: 'actual-tokens', usage: input.usage});
  assert.deepEqual(resolveModelCost({...input, usage: undefined}), {costMicros: 120, source: 'local-estimate', usage: input.localEstimate});
  assert.deepEqual(resolveModelCost({...input, price: undefined}), {costMicros: 1000, source: 'reservation', usage: input.usage});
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

test('model prompt accounting uses its bound reservation without telemetry, logs distinct real retries, and preserves missing measurements', async () => {
  const { withModelCallAccounting, beginModelCall } = await import('../dist/model-call-accounting.js');
  const inserts = [], updates = [];
  const pool = { async query(sql, values) {
    if (sql.includes('ORDER BY (status')) return {rows: [{reservation_id:'bound-reservation',step_number:4,status:'reserved'}]};
    if (sql.includes('FROM provider_routing_models')) return {rows: [{input_rate:'1000000', output_rate:'2000000'}]};
    if (sql.includes('INSERT INTO model_call_costs')) { inserts.push(values); return {rows:[{reservation_id:'bound-reservation'}]}; }
    if (sql.includes('UPDATE model_call_costs')) { updates.push(values); return {rowCount:1}; }
    if (sql.includes('SELECT status, attempt')) return {rows:[{status:'reserved'}]};
    throw new Error('Unexpected accounting query');
  }};
  const activities = withModelCallAccounting({
    async produceTaskPlan() {
      const finishFirst = await beginModelCall('planner','claude-code','Sonnet','subscription');
      await finishFirst(undefined);
      const finishRetry = await beginModelCall('planner','claude-code','Sonnet','subscription');
      await finishRetry({usage:{inputTokens:100,outputTokens:20}});
      return 'planned';
    },
  }, pool, () => ({activityId:'plan-1'}));
  assert.equal(await activities.produceTaskPlan({jiraKey:'COST-1',run:1,workflowId:'wf',executionId:'run-1'},4),'planned');
  assert.equal(inserts.length,2);
  assert.notEqual(inserts[0][0], inserts[1][0]);
  assert.equal(inserts[0][4],'bound-reservation');
  assert.equal(inserts[1][4],'bound-reservation');
  assert.equal(updates[0][1],'reservation');
  assert.equal(updates[1][1],'actual-tokens');
  assert.equal(updates[1][2],140);
});

test('correction and refreshed evidence model calls attach to the active enclosing reservation', async () => {
  const { withModelCallAccounting, beginModelCall } = await import('../dist/model-call-accounting.js');
  const inserts = [];
  const pool = {async query(sql, values) {
    if (sql.includes('ORDER BY (status')) return {rows:[{reservation_id:'merge-reservation',step_number:9,status:'reserved'},
      {reservation_id:'old-review',step_number:7,status:'settled'}]};
    if (sql.includes('provider_routing_models')) return {rows:[{input_rate:'1000000',output_rate:'1000000'}]};
    if (sql.includes('INSERT INTO model_call_costs')) {inserts.push(values); return {rows:[{reservation_id:'merge-reservation'}]};}
    throw new Error('Unexpected query');
  }};
  const prompt = async () => { await beginModelCall('implementer','codex','gpt-5.1-codex','api'); };
  const activities = withModelCallAccounting({correctHumanRejectedNativeChange:prompt,correctMergeQueueConflict:prompt,reviewNativeChange:prompt},
    pool, () => ({activityId:'correction-1'}));
  const run = {jiraKey:'COST-1',run:1,workflowId:'wf',executionId:'run-1'};
  await activities.correctHumanRejectedNativeChange(run,8);
  await activities.correctMergeQueueConflict(run,{});
  await activities.reviewNativeChange(run,7);
  assert.deepEqual(inserts.map(values=>[values[4],values[5],values[10]]),[
    ['merge-reservation','api',8],['merge-reservation','api',9],['merge-reservation','api',7],
  ]);
});

test('a 15-minute budget reminder does not cancel original 24-hour and weekly reminders', async () => {
  const { waitForBudgetHoldResolution } = await import('../dist/run-recovery.js');
  let now=0, manual=15*60*1000, resolved=false;
  const sent=[];
  await waitForBudgetHoldResolution({
    now:()=>now, isResolved:()=>resolved, manualReminderAt:()=>manual, clearManualReminder:()=>{manual=null;},
    periodic:true, waitForChange:async(_manual,delay)=>{assert.ok(delay>0);now+=delay;return false;},
    onReminder:async n=>{sent.push([n,now]);if(n===3)resolved=true;},
  });
  assert.deepEqual(sent,[[1,900000],[2,86400000],[3,691200000]]);
});

test('opaque reservation and model-call IDs cannot bypass verified Project scope', async () => {
  const {default:fastify} = await import('fastify');
  const {registerSharedBudgetApi} = await import('../dist/shared-budget-api.js');
  const app = fastify();
  let queries = 0;
  const pool = {async query(sql) {
    assert.match(sql,/SELECT jira_key FROM step_budget_reservations/);
    queries++;
    return {rows:[{jira_key:'COST-1'}]};
  }};
  app.addHook('preHandler',async request=>{
    request.auth={kind:'service',role:'operator',projectKeys:['OTHER'],actor:'scoped-operator'};
  });
  await registerSharedBudgetApi(app,{pool});
  try {
    const denied = await app.inject({method:'POST',url:'/budgets/reservations/opaque-id/settle',payload:{evidenceSource:'provider-cost',actualCostMicros:1}});
    assert.equal(denied.statusCode,404);
    const callDenied = await app.inject({method:'POST',url:'/budgets/reservations/opaque-id/model-calls/4f341c33-ff90-4ece-9382-d3efb39d4f49/evidence',payload:{evidenceSource:'provider-cost',actualCostMicros:1}});
    assert.equal(callDenied.statusCode,404);
    assert.equal(queries,2);
  } finally {
    await app.close();
  }
});
