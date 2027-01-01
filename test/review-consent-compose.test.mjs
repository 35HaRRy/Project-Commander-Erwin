import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const baseUrl = process.env.SIMULATION_URL ?? 'http://127.0.0.1:3000';
const suffix = randomInt(100_000, 999_999_999);
const projectKey = `V${suffix}`;
const consentPath = `/agent-assignments/review-consent/${projectKey}`;

async function request(path, body, method = body === undefined ? 'GET' : 'POST', headers = {}) {
  const response = await fetch(baseUrl + path, {
    method,
    signal: AbortSignal.timeout(20_000),
    headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

function compose(...args) {
  return execFileSync('docker', ['compose', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 120_000,
  });
}

function psql(sql) {
  return compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc', sql).trim();
}

async function until(read, description) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const value = await read();
    if (value) return value;
    await delay(500);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

async function startRun(number) {
  const jiraKey = `${projectKey}-${number}`;
  const started = await request('/simulated-runs', {
    jiraKey,
    run: 1,
    task: {
      title: 'Check review consent',
      description: 'Verify that a Run is held until review is permitted.',
      acceptanceCriteria: ['The Run waits for a permitted reviewer'],
      workType: 'standard-feature',
      affectedPaths: ['src/feature.ts'],
    },
    plan: { subtasks: [{ id: 's1', files: ['src/feature.ts'] }] },
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  return jiraKey;
}

function setPolicy(policy) {
  psql(`UPDATE project_lifecycle SET settings = settings || '${JSON.stringify(policy)}'::jsonb WHERE project_key = '${projectKey}'`);
}

function setOpenAiHealth(state) {
  psql(`INSERT INTO provider_routing_health (provider, state) VALUES ('openai', '${state}')
        ON CONFLICT (provider) DO UPDATE SET state = EXCLUDED.state`);
}

const held = (jiraKey) => until(async () =>
  (await request(consentPath)).body.holds.find((hold) => hold.jiraKey === jiraKey), `${jiraKey} to be held`);
const pinned = (jiraKey) => until(async () => {
  const pins = await request(`/runs/${jiraKey}/1/agent-assignments`);
  return pins.status === 200 && pins.body.assignments;
}, `${jiraKey} pins`);

test('review consent survives restart and ends on revocation, restoration and the end of an outage', async (t) => {
  execFileSync(process.execPath, ['test/fixtures/bootstrap-test-accounts.mjs'], { stdio: 'inherit' });
  t.after(async () => {
    setOpenAiHealth('healthy');
    for (const number of [1, 2, 3, 4, 5]) {
      await request(`/runs/${projectKey}-${number}/1/cancel`, { actor: 'operator@example.test' }).catch(() => undefined);
    }
    psql(`DELETE FROM project_lifecycle WHERE project_key = '${projectKey}'`);
  });
  setOpenAiHealth('healthy');

  const unregistered = await request(consentPath);
  assert.equal(unregistered.status, 200, JSON.stringify(unregistered.body));
  assert.equal(unregistered.body.policyMissing, true);
  assert.equal((await request(consentPath, undefined, 'POST')).body.code, 'consent-not-eligible');

  psql(`INSERT INTO project_lifecycle (project_key, repository, lifecycle_status, intake_enabled, settings, workspace_root, credential_namespace)
        VALUES ('${projectKey}', 'example/${projectKey}', 'ready', true, '{"confidential":true,"permittedProviders":["anthropic"],"operations":{}}', '/w/${projectKey}', 'ns-${projectKey}')`);

  const first = await startRun(1);
  assert.equal((await held(first)).stage, 'intake');
  assert.equal(psql(`SELECT count(*) FROM review_policy_notices WHERE project_key = '${projectKey}' AND kind = 'hold'`), '1');
  assert.equal((await request(consentPath, undefined, 'POST', { 'x-erwin-no-auth': '1' })).status, 401);

  compose('restart', 'worker');
  assert.equal((await request(`/runs/${first}/1/agent-assignments`)).status, 404);

  const granted = await request(consentPath, undefined, 'POST');
  assert.equal(granted.status, 201, JSON.stringify(granted.body));
  assert.equal(granted.body.activeConsent.kind, 'standing');
  assert.notEqual(granted.body.activeConsent.grantedBy, '');
  const firstPins = await pinned(first);
  assert.equal(firstPins.reviewer.modelProvider, 'anthropic');
  assert.notEqual(firstPins.reviewer.model, firstPins.implementer.model);
  assert.equal(psql(`SELECT assignment->'configured'->>'agent' FROM run_agent_assignment_pins WHERE jira_key = '${first}' AND role = 'reviewer'`), 'codex');
  assert.equal(psql(`SELECT confidential || ' ' || array_to_string(permitted_providers, ',') FROM run_policy_pins WHERE jira_key = '${first}'`), 'true anthropic');

  await pinned(await startRun(2));
  assert.equal(psql(`SELECT count(*) FROM review_policy_notices WHERE project_key = '${projectKey}' AND kind = 'hold'`), '1');

  // Widening the allowlist is not restoration if the validated account cannot execute the
  // reviewer model, or if its billing is not authorized. Keep all fixture mutations rolled back.
  const ineligible = psql(`BEGIN;
    UPDATE subscription_accounts SET capabilities = jsonb_set(capabilities, '{acp,availableModels}', '[{"value":"not-the-reviewer"}]'::jsonb) WHERE provider = 'codex';
    UPDATE project_lifecycle SET settings = settings || '{"permittedProviders":["anthropic","openai"]}'::jsonb WHERE project_key = '${projectKey}';
    SELECT status FROM project_review_consents WHERE project_key = '${projectKey}' AND consent_id = '${granted.body.activeConsent.consentId}';
    ROLLBACK;`);
  assert.ok(ineligible.split(/\r?\n/).includes('active'), ineligible);
  const unapprovedBilling = psql(`BEGIN;
    UPDATE subscription_accounts SET billing = '{"choice":"paid-api","paidApiOptIn":false}'::jsonb WHERE provider = 'codex';
    UPDATE project_lifecycle SET settings = settings || '{"permittedProviders":["anthropic","openai"]}'::jsonb WHERE project_key = '${projectKey}';
    SELECT status FROM project_review_consents WHERE project_key = '${projectKey}' AND consent_id = '${granted.body.activeConsent.consentId}';
    ROLLBACK;`);
  assert.ok(unapprovedBilling.split(/\r?\n/).includes('active'), unapprovedBilling);
  setPolicy({ permittedProviders: ['anthropic', 'openai'] });
  setPolicy({ permittedProviders: ['anthropic'] });
  const widened = await request(consentPath);
  assert.equal(widened.body.activeConsent, null);
  assert.equal(widened.body.history[0].endReason, 'second-provider-available');
  assert.equal((await request(consentPath, undefined, 'POST')).status, 201);

  const revoked = await request(consentPath, undefined, 'DELETE');
  assert.equal(revoked.body.activeConsent, null);
  assert.equal(revoked.body.history[0].endReason, 'revoked');
  const third = await startRun(3);
  await held(third);

  setPolicy({ confidential: true, permittedProviders: ['anthropic', 'openai'] });
  assert.equal((await request(consentPath, undefined, 'POST')).body.code, 'consent-not-needed');
  assert.equal((await pinned(third)).reviewer.modelProvider, 'openai');

  setOpenAiHealth('outage');
  const fourth = await startRun(4);
  assert.equal((await held(fourth)).reason, 'provider-outage');
  const outage = await request(consentPath, undefined, 'POST');
  assert.equal(outage.body.activeConsent.kind, 'outage');
  assert.equal((await pinned(fourth)).reviewer.modelProvider, 'anthropic');

  setPolicy({ permittedProviders: ['anthropic'] });
  setOpenAiHealth('healthy');
  assert.equal((await request(consentPath)).body.activeConsent.kind, 'outage');
  setPolicy({ permittedProviders: ['anthropic', 'openai'] });
  const restored = await request(consentPath);
  assert.equal(restored.body.activeConsent, null);
  assert.equal(restored.body.history[0].endReason, 'second-provider-available');

  setOpenAiHealth('outage');
  const fifth = await startRun(5);
  assert.equal((await held(fifth)).reason, 'provider-outage');

  const control = (action) => request(`/api/emergency-controls/${action}`, {
    scope: 'project', projectKey, actor: 'operator@example.test', confirmation: `${action}:${projectKey}`,
  });
  const paused = await control('emergency-pause');
  assert.ok(paused.status < 300, JSON.stringify(paused.body));
  await until(() => psql(`SELECT status FROM paused_runs WHERE jira_key = '${fifth}'`) === 'paused', `${fifth} to pause while held`);
  assert.equal((await request(consentPath, undefined, 'POST')).status, 201);
  await delay(3_000);
  assert.equal((await request(`/runs/${fifth}/1/agent-assignments`)).status, 404);
  const resumed = await control('resume');
  assert.ok(resumed.status < 300, JSON.stringify(resumed.body));
  assert.equal((await pinned(fifth)).reviewer.modelProvider, 'anthropic');
});

test('account interruption and paid default eligibility preserve consent and provider scope', () => {
  assert.match(psql(readFileSync(new URL('./fixtures/reviewer-account-interruption.sql', import.meta.url), 'utf8')), /REVIEW_ACCOUNT_SCOPE_OK/);
});

test('each retained review session keeps immutable Project-specific authorization', () => {
  assert.match(psql(readFileSync(new URL('./fixtures/review-round-authorization.sql', import.meta.url), 'utf8')), /REVIEW_ROUND_AUTHORIZATION_OK/);
});

test('granted unavailable accounts preserve outage consent; revoked and disconnected accounts never become executable or interruption evidence',()=>{
  const project=`OUTAGE${suffix}`;
  const script=`
    import assert from 'node:assert/strict';
    import {createRequire} from 'node:module';
    const require=createRequire(import.meta.url);
    const {Pool}=require('pg');
    const {readReviewerCandidates,evaluateRunReviewer,grantReviewConsent,readActiveReviewConsent,listReviewConsents}=require('./dist/review-consent-store.js');
    const pool=new Pool({connectionString:process.env.DATABASE_URL});
    const project=${JSON.stringify(project)};
    const run={jiraKey:project+'-1',run:1};
    const input={implementer:{agent:'claude-code',model:'Sonnet',modelProvider:'anthropic',accountAlias:'test-bootstrap-claude-code@example.test'},preferred:null,policy:{missing:false,confidential:false,permittedProviders:['anthropic','openai']},minimumTier:'mid'};
    const {rows:original}=await pool.query("SELECT account_id,connection_state,disconnected_at,project_access_mode,project_access_keys FROM subscription_accounts WHERE provider='codex' AND connection_state<>'disconnected' AND subscription_project_granted(account_id,$1)",[project]);
    assert.ok(original.length,'verified synthetic second provider fixture required');const ids=original.map(row=>row.account_id);
    try{
      await pool.query("UPDATE subscription_accounts SET connection_state='unavailable' WHERE account_id=ANY($1::uuid[])",[ids]);
      const candidates=await readReviewerCandidates(pool,project);
      const interrupted=candidates.filter(candidate=>candidate.modelProvider==='openai');assert.ok(interrupted.length);assert.ok(interrupted.every(candidate=>candidate.interrupted&&!candidate.executable));
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM subscription_accounts WHERE account_id=ANY($1::uuid[]) AND subscription_project_authorized(account_id,$2)",[ids,project])).rows[0].n,0);
      const held=await evaluateRunReviewer(pool,{...input,run});assert.equal(held.status,'held');assert.equal(held.reason,'provider-outage');assert.equal(held.continueAvailable,true);
      const consent=await grantReviewConsent(pool,project,'synthetic-outage-reviewer',input);assert.equal(consent.status,'granted');assert.equal(consent.consent.kind,'outage');
      const continued=await evaluateRunReviewer(pool,{...input,run});assert.equal(continued.status,'selected');assert.equal(continued.candidate.modelProvider,'anthropic');assert.equal((await readActiveReviewConsent(pool,project)).consentId,consent.consent.consentId);
      await pool.query("UPDATE subscription_accounts SET project_access_mode='no-project-access',project_access_keys='{}',connection_state='available' WHERE account_id=ANY($1::uuid[])",[ids]);
      assert.ok(!(await readReviewerCandidates(pool,project)).some(candidate=>candidate.modelProvider==='openai'));
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM subscription_accounts WHERE account_id=ANY($1::uuid[]) AND subscription_project_authorized(account_id,$2)",[ids,project])).rows[0].n,0,'revocation denies even available accounts');
      const afterRevocation=await evaluateRunReviewer(pool,{...input,run});assert.equal(afterRevocation.status,'held');assert.equal(afterRevocation.reason,'no-second-provider');assert.equal(await readActiveReviewConsent(pool,project),null);assert.equal((await listReviewConsents(pool,project))[0].endReason,'interruption-ended');
      for(const row of original)await pool.query("UPDATE subscription_accounts SET project_access_mode=$2,project_access_keys=$3,connection_state='disconnected',disconnected_at=clock_timestamp() WHERE account_id=$1",[row.account_id,row.project_access_mode,row.project_access_keys]);
      assert.ok(!(await readReviewerCandidates(pool,project)).some(candidate=>candidate.modelProvider==='openai'));
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM subscription_accounts WHERE account_id=ANY($1::uuid[]) AND subscription_project_authorized(account_id,$2)",[ids,project])).rows[0].n,0);
      console.log('synthetic granted interruption, revocation, and execution denial verified');
    }finally{
      for(const row of original)await pool.query('UPDATE subscription_accounts SET connection_state=$2,disconnected_at=$3,project_access_mode=$4,project_access_keys=$5 WHERE account_id=$1',[row.account_id,row.connection_state,row.disconnected_at,row.project_access_mode,row.project_access_keys]);
      await pool.end();
    }
  `;
  const result=execFileSync('docker',['compose','exec','-T','api','node','--input-type=module','-'],{input:script,encoding:'utf8',timeout:60000});
  assert.match(result,/synthetic granted interruption, revocation, and execution denial verified/);
});
