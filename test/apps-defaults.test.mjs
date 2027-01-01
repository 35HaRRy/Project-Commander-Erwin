import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAppsPolicy, parseAppsPolicy, applyAppsSchedulerPolicy, checkAppsBudgetCaps } from '../dist/apps-defaults.js';
import { buildSubagentExecutionSchedule, groupSubtasks } from '../dist/subagent-execution.js';
import { chooseEligibleTasks, defaultSchedulerLimits } from '../dist/task-scheduler.js';

test('restrictive inheritance and sources follow current global changes, not historical overrides', () => {
  const project = parseAppsPolicy({ projectWip: 4, taskBudgetMicros: 50, priorityFloor: 0, conflictPolicy: 'file-module' });
  const global = parseAppsPolicy({ projectWip: 2, taskBudgetMicros: 70, priorityFloor: 2, conflictPolicy: 'serialize-project' });
  const effective = resolveAppsPolicy(global, project);
  assert.equal(effective.projectWip.value, 2);
  assert.equal(effective.projectWip.source, 'global');
  assert.equal(effective.taskBudgetMicros.value, 50);
  assert.equal(effective.taskBudgetMicros.source, 'project');
  assert.equal(effective.priorityFloor.value, 2);
  assert.equal(effective.conflictPolicy.value, 'serialize-project');
  const restored = resolveAppsPolicy(parseAppsPolicy({ projectWip: 0 }), project);
  assert.equal(restored.projectWip.value, 0);
  assert.equal(resolveAppsPolicy(global, {}).taskBudgetMicros.value, 70);
});

test('rejects unknown fields, secrets, malformed and excessive settings', () => {
  for (const invalid of [{ secret: 'synthetic' }, { projectWip: '2' }, { maxChildren: 101 }, { conflictPolicy: 'ignore' }, { priorityFloor: 5 }, { taskBudgetMicros: -1 }]) {
    assert.throws(() => parseAppsPolicy(invalid));
  }
});

test('legacy cap and hold remain independent; global/project restrictions tighten scheduler, never expand', () => {
  const legacy = defaultSchedulerLimits();
  const policies = new Map([['TEST', resolveAppsPolicy({ projectWip: 10, priorityFloor: 2 }, { conflictPolicy: 'serialize-project' })]]);
  const limits = applyAppsSchedulerPolicy(legacy, policies);
  assert.equal(limits.projectLimits.TEST, 1);
  assert.equal(limits.globalLimit, legacy.globalLimit);
  const tasks = [
    { projectKey:'TEST', jiraKey:'TEST-1', run:1, status:'queued', priorityRank:0, readyAt:'2026-01-01', enqueuedAt:'2026-01-01', blockedBy:[], plannedFiles:[], modules:[] },
    { projectKey:'OTHER', jiraKey:'OTHER-1', run:1, status:'queued', priorityRank:1, readyAt:'2026-01-01', enqueuedAt:'2026-01-01', blockedBy:[], plannedFiles:[], modules:[] },
  ];
  const picked = chooseEligibleTasks(tasks, {}, limits, 1, new Date('2026-01-02'));
  assert.equal(picked.eligible[0].jiraKey, 'OTHER-1');
  assert.equal(chooseEligibleTasks(tasks, {}, limits, 2, new Date('2026-01-02'), new Set(['TEST'])).eligible.length, 1);
});

test('budget caps reject task aggregate or project aggregate, no extra task approval can widen them', () => {
  const effective = resolveAppsPolicy({ monthlyBudgetMicros: 100, taskBudgetMicros: 60 }, { taskBudgetMicros: 40 });
  assert.deepEqual(checkAppsBudgetCaps(effective, 70, 20, 25), { account:'task', committed:45, limit:40 });
  assert.deepEqual(checkAppsBudgetCaps(effective, 90, 10, 20), { account:'project', committed:110, limit:100 });
  assert.equal(checkAppsBudgetCaps(effective, 50, 20, 10), null);
});

test('child schedule enforces total cap and batches independent children under concurrency cap', () => {
  const children = [{id:'a', files:['a']},{id:'b', files:['b']},{id:'c', files:['c']}];
  assert.throws(() => buildSubagentExecutionSchedule(children, 30, false, { maxChildren:2, childConcurrency:2 }), /cap/i);
  const schedule = buildSubagentExecutionSchedule(children, 30, false, { maxChildren:3, childConcurrency:1 });
  assert.deepEqual(groupSubtasks(schedule).map(g => g.length), [1,1,1]);
  assert.equal(schedule.totalEstimatedCostMicros, 30);
});

test('child cap denial is recorded before any child begins and does not retry automatically', async () => {
  const { AppsChildCapError } = await import('../dist/subagent-execution.js');
  const { createSubagentExecutionActivityLogic } = await import('../dist/subagent-execution-activities.js');
  const run = {jiraKey:'TEST-1',run:1,workflowId:'lead/TEST-1/1',executionId:'fixture'};
  const evidence=[];
  const logic=createSubagentExecutionActivityLogic({
    startRun:async()=>{throw new AppsChildCapError();},
  },{
    recordImplementFailedBeforeStart:async (identity,index,detail)=>evidence.push({identity,index,detail}),
    recordImplementStarted:async()=>{throw Error('Must not start a child');},
  });
  await assert.rejects(()=>logic.prepareSubagentExecution(run,6,{
    record:{plan:{subtasks:[{id:'a',files:['a']}] }},reassessment:{mode:'subagent-driven',reasons:[]},
  },100,false),error=>error.type==='AppsChildCapExceeded'&&error.nonRetryable===true);
  assert.deepEqual(evidence,[{identity:run,index:6,detail:'Apps child cap prevents scheduling this plan.'}]);
});
