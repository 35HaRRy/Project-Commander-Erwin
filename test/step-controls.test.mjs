import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effectiveStepRestrictions, stepConfirmation } from '../dist/step-controls.js';
import { canResumeScope } from '../dist/emergency-controls.js';
import { withWorkerTelemetry } from '../dist/worker-telemetry.js';
import { createActivities } from '../dist/activities.js';
import { TelemetryExporter } from '../dist/telemetry.js';

const hold = (scope, scopeKey, type, step = null) => ({ scope, scopeKey, type, step, reason: 'test' });
test('effective restrictions enforce Stop > Pause, retain independent overlapping holds, and ignore Pause Intake for an existing Run', () => {
  const active = [
    hold('global','global','pause-intake'),
    hold('global','global','step-disabled','verify'),
    hold('project','ALPHA','emergency-stop'),
    hold('project','BETA','step-disabled','verify'),
    hold('project','ALPHA','step-disabled','verify'),
    hold('global','global','emergency-pause'),
  ];
  assert.deepEqual(effectiveStepRestrictions('ALPHA','verify',active).map(r => [r.type, r.scope]), [
    ['emergency-stop','project'], ['emergency-pause','global'], ['step-disabled','global'], ['step-disabled','project'],
  ]);
  assert.deepEqual(effectiveStepRestrictions('ALPHA','plan',active).map(r => r.type), ['emergency-stop','emergency-pause']);
  assert.deepEqual(effectiveStepRestrictions('ALPHA','verify',active.filter(r => r.scope !== 'global')).map(r => r.type),
    ['emergency-stop','step-disabled']);
  assert.equal(effectiveStepRestrictions('GAMMA','verify',[active[0],active[2],active[3]]).length,0);
  assert.equal(canResumeScope('project','ALPHA',{holdType:'pause-intake',status:'active'},null,1).allowed,true);
});

test('disabled review or approval cannot allow merge, but unrelated steps remain available', () => {
  for (const mandatory of ['independent-review','human-approval']) {
    const active = [hold('project','ALPHA','step-disabled',mandatory)];
    assert.equal(effectiveStepRestrictions('ALPHA',mandatory,active).length,1);
    assert.equal(effectiveStepRestrictions('ALPHA','merge-and-deploy',active).length,1);
    assert.equal(effectiveStepRestrictions('ALPHA','implement',active).length,0);
    assert.equal(effectiveStepRestrictions('BETA','merge-and-deploy',active).length,0);
  }
  assert.equal(stepConfirmation('project','ALPHA','verify',true),'disable-step:ALPHA:verify');
  assert.equal(stepConfirmation('global','global','verify',false),'enable-step:global:verify');
});

test('checkpoint activities record step identity, retries and duration without charging cost or exposing reason and collector failure is harmless', async () => {
  let payload;
  const exporter = new TelemetryExporter('http://localhost:9999/v1/traces', async (_url, opts) => {
    payload = JSON.parse(opts.body);
    throw new Error('collector disconnected');
  });
  const identity = { jiraKey:'ALPHA-1', run:1, workflowId:'lead/ALPHA-1/1', executionId:'a' };
  let attempt = 1;
  const activities = withWorkerTelemetry({
    async checkWorkflowStep() {
      if (attempt === 1) throw Error('DB failure');
      return [hold('global','global','step-disabled','verify')];
    },
  }, exporter, () => ({ activityId:'checkpoint', attempt }));
  await assert.rejects(activities.checkWorkflowStep(identity,6,'verify',1));
  attempt++;
  assert.equal((await activities.checkWorkflowStep(identity,6,'verify',1)).length,1);
  await exporter.flush();
  const spans = payload.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans.length,2);
  for (const span of spans) {
    const attrs = Object.fromEntries(span.attributes.map(a => [a.key,Object.values(a.value)[0]]));
    assert.equal(attrs['erwin.step.number'],'6');
    assert.equal(attrs['erwin.task.reference'],'ALPHA-1');
    assert.equal(attrs['erwin.project.key'],'ALPHA');
    assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano));
    assert.equal(JSON.stringify(span).includes('DB failure'),false);
    assert.equal(JSON.stringify(span).includes('cost'),false);
  }
  assert.deepEqual(spans.map(span => span.status.code),[2,1]);
});

test('custom Lead workers receive real admission activities from the common activity factory', () => {
  const activities = createActivities({});
  assert.equal(typeof activities.checkWorkflowStep,'function');
  assert.equal(typeof activities.abandonWorkflowStep,'function');
});
