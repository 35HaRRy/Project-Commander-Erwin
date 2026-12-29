import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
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

async function psql(sql, user = 'erwin') {
  const { stdout } = await execFileAsync('docker', [
    'compose', 'exec', '-T', 'postgres',
    'psql', '-U', user, '-d', 'erwin', '-v', 'ON_ERROR_STOP=1', '-tA', '-c', sql,
  ]);
  return stdout.trim();
}

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

test('Compose API and Postgres expose durable deployment records, enforce idempotency index, and surface operator interventions', async () => {
  const health = await api('/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.status, 'ok');

  const id = randomInt(1000, 9_999_999);
  const sha = 'a'.repeat(40);
  const prevSha = 'b'.repeat(40);

  // Missing deployment record returns 404
  const missingKey = `DEP-${id}`;
  const missing = await api(`/runs/${missingKey}/1/deployment`);
  assert.equal(missing.status, 404);

  // Persist skipped (unlabelled), succeeded (labelled), rolled-back (approved), and intervention-required (rejected) via event_writer role
  const skippedKey = `DEP-${id + 1}`;
  const okKey = `DEP-${id + 2}`;
  const rolledBackKey = `DEP-${id + 3}`;
  const rejectedKey = `DEP-${id + 4}`;
  const okIdempotencyKey = `deploy:${okKey}:1:staging:${sha}`;

  await psql(`
    INSERT INTO deployment_runs
      (jira_key, run, workflow_id, execution_id, status, deploy_required, target, merge_commit_sha, detail)
    VALUES
      (${sqlLiteral(skippedKey)}, 1, ${sqlLiteral(`pc-erwin-${skippedKey.toLowerCase()}-run-1`)}, ${sqlLiteral(randomUUID())}, 'skipped', FALSE, NULL, ${sqlLiteral(sha)}, 'Task does not carry the deploy label');

    INSERT INTO deployment_runs
      (jira_key, run, workflow_id, execution_id, status, deploy_required, target, merge_commit_sha, idempotency_key, deployment, smoke_check, detail)
    VALUES
      (${sqlLiteral(okKey)}, 1, ${sqlLiteral(`pc-erwin-${okKey.toLowerCase()}-run-1`)}, ${sqlLiteral(randomUUID())}, 'succeeded', TRUE, 'staging', ${sqlLiteral(sha)}, ${sqlLiteral(okIdempotencyKey)},
       '{"status":"succeeded","deploymentId":"dep-1","previousRevision":"${prevSha}","detail":"Deployed"}'::jsonb,
       '{"status":"passed","httpStatus":200,"detail":"Healthy","checkedAt":"2026-12-21T15:00:00Z"}'::jsonb,
       'Deployment to staging succeeded and passed smoke checks');

    INSERT INTO deployment_runs
      (jira_key, run, workflow_id, execution_id, status, deploy_required, target, merge_commit_sha, idempotency_key, smoke_check, rollback_proposal, rollback_decision, rollback_execution, recovery_check, intervention_required, detail)
    VALUES
      (${sqlLiteral(rolledBackKey)}, 1, ${sqlLiteral(`pc-erwin-${rolledBackKey.toLowerCase()}-run-1`)}, ${sqlLiteral(randomUUID())}, 'rolled-back', TRUE, 'staging', ${sqlLiteral(sha)}, ${sqlLiteral(`deploy:${rolledBackKey}:1:staging:${sha}`)},
       '{"status":"failed","httpStatus":503,"detail":"HTTP 503","checkedAt":"2026-12-21T15:01:00Z"}'::jsonb,
       '{"revision":"rollback-1","target":"staging","failedRevision":"${sha}","rollbackToRevision":"${prevSha}","reason":"Smoke failed","evidenceUrl":"http://127.0.0.1:3000/runs/${rolledBackKey}/1/deployment","proposedAt":"2026-12-21T15:01:01Z"}'::jsonb,
       '{"gate":"rollback-approval","revision":"rollback-1","decisionRound":1,"action":"approve","actor":"U_SUPERVISOR","reason":"Approved rollback","decidedAt":"2026-12-21T15:02:00Z"}'::jsonb,
       '{"status":"succeeded","rollbackId":"rb-1","rolledBackToRevision":"${prevSha}","detail":"Rolled back"}'::jsonb,
       '{"status":"passed","httpStatus":200,"detail":"Recovered","checkedAt":"2026-12-21T15:02:05Z"}'::jsonb,
       FALSE,
       'Rollback succeeded and recovery verified');

    INSERT INTO deployment_runs
      (jira_key, run, workflow_id, execution_id, status, deploy_required, target, merge_commit_sha, idempotency_key, smoke_check, rollback_proposal, rollback_decision, intervention_required, intervention_detail, detail)
    VALUES
      (${sqlLiteral(rejectedKey)}, 1, ${sqlLiteral(`pc-erwin-${rejectedKey.toLowerCase()}-run-1`)}, ${sqlLiteral(randomUUID())}, 'intervention-required', TRUE, 'staging', ${sqlLiteral(sha)}, ${sqlLiteral(`deploy:${rejectedKey}:1:staging:${sha}`)},
       '{"status":"failed","httpStatus":503,"detail":"HTTP 503","checkedAt":"2026-12-21T15:03:00Z"}'::jsonb,
       '{"revision":"rollback-1","target":"staging","failedRevision":"${sha}","rollbackToRevision":"${prevSha}","reason":"Smoke failed","evidenceUrl":"http://127.0.0.1:3000/runs/${rejectedKey}/1/deployment","proposedAt":"2026-12-21T15:03:01Z"}'::jsonb,
       '{"gate":"rollback-approval","revision":"rollback-1","decisionRound":1,"action":"reject","actor":"U_SUPERVISOR","reason":"Inspect crash dump","decidedAt":"2026-12-21T15:04:00Z"}'::jsonb,
       TRUE,
       'Rollback rejected by U_SUPERVISOR: Inspect crash dump',
       'Rollback rejected by U_SUPERVISOR: Inspect crash dump');
  `, 'event_writer');

  // Verify unique idempotency index prevents duplicate idempotency keys across Runs
  await assert.rejects(
    psql(`
      INSERT INTO deployment_runs
        (jira_key, run, workflow_id, execution_id, status, deploy_required, target, merge_commit_sha, idempotency_key, detail)
      VALUES
        (${sqlLiteral(`DEP-${id + 5}`)}, 1, ${sqlLiteral(`pc-erwin-dep-${id + 5}-run-1`)}, ${sqlLiteral(randomUUID())}, 'deploying', TRUE, 'staging', ${sqlLiteral(sha)}, ${sqlLiteral(okIdempotencyKey)}, 'duplicate');
    `, 'event_writer'),
    /deployment_runs_idempotency_key_once|duplicate key/i,
  );

  // Verify event_reader role can read deployment_runs
  const count = await psql(`SELECT count(*) FROM deployment_runs WHERE jira_key = ${sqlLiteral(okKey)}`, 'event_reader');
  assert.equal(count, '1');

  // Verify API GET /runs/:jiraKey/:run/deployment for each path
  const skippedApi = await api(`/runs/${skippedKey}/1/deployment`);
  assert.equal(skippedApi.status, 200);
  assert.equal(skippedApi.body.status, 'skipped');
  assert.equal(skippedApi.body.deployRequired, false);

  const okApi = await api(`/runs/${okKey}/1/deployment`);
  assert.equal(okApi.status, 200);
  assert.equal(okApi.body.status, 'succeeded');
  assert.equal(okApi.body.idempotencyKey, okIdempotencyKey);
  assert.equal(okApi.body.smokeCheck.status, 'passed');

  const rbApi = await api(`/runs/${rolledBackKey}/1/deployment`);
  assert.equal(rbApi.status, 200);
  assert.equal(rbApi.body.status, 'rolled-back');
  assert.equal(rbApi.body.recoveryCheck.status, 'passed');
  assert.equal(rbApi.body.interventionRequired, false);

  // Verify API GET /deployments/interventions surfaces rejected rollback and excludes healthy/recovered runs
  const interventions = await api('/deployments/interventions?limit=50');
  assert.equal(interventions.status, 200);
  const keys = interventions.body.interventions.map((item) => item.jiraKey);
  assert.ok(keys.includes(rejectedKey), 'rejected rollback must be surfaced in /deployments/interventions');
  assert.ok(!keys.includes(okKey), 'succeeded deployment must not appear in interventions');
  assert.ok(!keys.includes(rolledBackKey), 'recovered rollback must not appear in interventions');
});
