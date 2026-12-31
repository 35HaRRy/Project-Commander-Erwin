import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

const base = process.env.SIMULATION_URL ?? 'http://127.0.0.1:3000';
const endpoint = '/api/emergency-controls/steps';
async function request(path, body) {
  const response = await fetch(base + path, {
    signal: AbortSignal.timeout(10_000),
    headers: { connection: 'close', ...(body ? {'content-type':'application/json'} : {}) },
    ...(body ? { method:'POST', body:JSON.stringify(body) } : {}),
  });
  return { status:response.status, body:await response.json() };
}
async function change(scope, projectKey, step, disabled) {
  const response = await request(endpoint, {
    scope, ...(scope === 'project' ? {projectKey} : {}), step, disabled, actor:'untrusted-payload',
    confirmation:`${disabled ? 'disable' : 'enable'}-step:${projectKey}:${step}`,
    reason:'offline step hold regression',
  });
  assert.equal(response.status,200,JSON.stringify(response.body));
  assert.notEqual(response.body.actor,'untrusted-payload');
  return response.body;
}
function compose(...args) {
  return execFileSync('docker',['compose',...args],{encoding:'utf8',timeout:60_000}).trim();
}
async function until(read, predicate) {
  const deadline = Date.now() + 100_000;
  do {
    const value = await read();
    if (predicate(value)) return value;
    await delay(300);
  } while (Date.now() < deadline);
  assert.fail('Step control test timed out');
}

test('real durable workflow holds: project isolation, mandatory gates, step re-enable during worker outage, and once-only transitions', async () => {
  const suffix = randomInt(1,1_000_000_000);
  const project = `STEPHOLD${suffix}`;
  const jiraKey = `${project}-${suffix}`;
  const unrelated = `STEPOTHER-${suffix}`;
  const events = async key => {
    const response = await request(`/simulated-runs/${key}/1/events`);
    assert.equal(response.status,200);
    return response.body;
  };
  const waiting = async () => {
    const result = await request(endpoint + '?projectKey=' + project);
    assert.equal(result.status,200);
    return result.body.waiting.find(row => row.jiraKey === jiraKey);
  };
  const setReview = disabled => change('project',project,'independent-review',disabled);
  const setApproval = disabled => change('project',project,'human-approval',disabled);
  let workerStopped = false;
  try {
    assert.equal((await request(endpoint, {
      scope:'project',projectKey:project,step:'independent-review',disabled:true,actor:'someone',confirmation:'incorrect',
    })).status,400);
    assert.equal((await setReview(true)).changed,true);
    assert.equal((await setReview(true)).changed,false,'idempotent repeated control request');
    assert.equal((await setApproval(true)).changed,true);
    for (const key of [jiraKey,unrelated]) assert.equal((await request('/simulated-runs',{jiraKey:key,run:1,scenario:'success'})).status,202);
    const firstHold = await until(waiting, row => row?.step === 'independent-review');
    assert.ok(firstHold.reasons.some(r => r.step === 'independent-review'));
    assert.equal((await events(jiraKey)).some(row => row.step === 'independent-review'),false);
    assert.equal((await until(() => events(unrelated), rows => rows.length >= 22)).length,22);
    // Add a broader Project Emergency Pause independently while the step is held.
    const emergency = await request('/api/emergency-controls/emergency-pause',{
      scope:'project',projectKey:project,actor:'ignored',confirmation:'emergency-pause:' + project,
    });
    assert.equal(emergency.status,202);
    await until(async () => (await request('/api/emergency-controls/status?projectKey=' + project)).body.pausedRuns,
      rows => rows.some(row => row.jiraKey === jiraKey && row.status === 'paused'));
    // Hard kill means neither in-memory workflow state nor notification is available.
    compose('kill','--signal','SIGKILL','worker');
    workerStopped = true;
    assert.equal((await setReview(false)).changed,true);
    assert.equal((await setReview(false)).changed,false);
    compose('start','worker');
    workerStopped = false;
    const stillHeld = await request(endpoint + '?projectKey=' + project);
    assert.equal(stillHeld.body.effectiveProjects[0].steps.find(s => s.step === 'independent-review').reasons[0].type,'emergency-pause');
    assert.equal((await events(jiraKey)).some(row => row.step === 'independent-review'),false);
    const emergencyResume = await request('/api/emergency-controls/resume',{
      scope:'project',projectKey:project,actor:'ignored',confirmation:'resume:' + project,
    });
    assert.equal(emergencyResume.status,200);
    await until(waiting,row => row?.step === 'human-approval');
    const partial = await events(jiraKey);
    assert.equal(partial.filter(row => row.step === 'independent-review' && row.outcome === 'succeeded').length,1);
    assert.equal(partial.some(row => row.step === 'human-approval' || row.step === 'merge-and-deploy'),false);
    // Pause Intake blocks only new Runs, and must not keep this existing Run held.
    const paused = await request('/api/emergency-controls/pause-intake',{
      scope:'project',projectKey:project,actor:'ignored',confirmation:'pause-intake:' + project,
    });
    assert.equal(paused.status,200);
    await setApproval(false);
    const complete = await until(() => events(jiraKey),rows => rows.length >= 22);
    assert.equal(complete.length,22);
    for (const step of ['independent-review','human-approval','merge-and-deploy']) {
      assert.deepEqual(complete.filter(row => row.step === step).map(row => row.outcome),['started','succeeded']);
    }
    const audit = JSON.parse(compose('exec','-T','postgres','psql','-U','erwin','-d','erwin','-Atc',
      `SELECT json_agg(json_build_object('step',c.step,'reasons',e.reasons) ORDER BY e.event_id) FROM workflow_step_checkpoint_events e JOIN workflow_step_checkpoints c USING(execution_id,checkpoint) WHERE c.jira_key='${jiraKey}'`));
    const reviewAudit = audit.filter(row => row.step === 'independent-review');
    assert.ok(reviewAudit[0].reasons.some(r => r.type === 'step-disabled'));
    assert.equal(reviewAudit.filter(row => row.reasons.length === 0).length,1);
    assert.deepEqual(audit.filter(row => row.step === 'human-approval').map(row => row.reasons.length),[1,0]);
    const auditActors = compose('exec','-T','postgres','psql','-U','erwin','-d','erwin','-Atc',
      `SELECT count(*) FROM workflow_step_control_events WHERE scope_key='${project}' AND actor <> 'untrusted-payload'`);
    assert.equal(auditActors,'4');
    assert.equal(await waiting(),undefined);
    compose('exec','-T','temporal','temporal','workflow','result','--address','temporal:7233','--workflow-id',`lead/${jiraKey}/1`,'--command-timeout','15s');
    // Same-scope lower severity cannot replace Emergency Stop.
    const stop = await request('/api/emergency-controls/emergency-stop',{
      scope:'project',projectKey:project,actor:'ignored',confirmation:'emergency-stop:' + project,
    });
    assert.equal(stop.status,202);
    const downgrade = await request('/api/emergency-controls/emergency-pause',{
      scope:'project',projectKey:project,actor:'ignored',confirmation:'emergency-pause:' + project,
    });
    assert.equal(downgrade.status,409);
    assert.equal(downgrade.body.hold.holdType,'emergency-stop');
  } finally {
    if (workerStopped) compose('start','worker');
    await setReview(false);
    await setApproval(false);
    const resume = await request('/api/emergency-controls/resume',{
      scope:'project',projectKey:project,actor:'ignored',confirmation:'resume:' + project,
    });
    assert.ok([200,409].includes(resume.status));
  }
});
