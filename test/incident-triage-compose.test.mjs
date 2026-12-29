import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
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

test('Compose API and Postgres persist read-only incident triage, deduplicate proposals, keep disengaged state, and deny production writes', async () => {
  const health = await api('/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.status, 'ok');

  const suffix = randomInt(1000, 9_999_999);
  const projectKey = `OPS${suffix}`;
  const signalBase = {
    projectKey,
    service: 'billing-worker',
    environment: 'production',
    severity: 'critical',
    urgent: true,
    errorType: 'RedisTimeoutError',
    message: `Connection timeout after 5000ms to redis-primary-${suffix}`,
    occurredAt: '2026-12-24T11:40:00.000Z',
    sourceUrl: `https://alerts.example.test/incidents/redis-${suffix}`,
    metadata: { deployRevision: 'deadbeef' },
  };

  // First live error signal creates an incident triage record with root-cause summary, evidence, and disengaged proposal state
  const created = await api('/incidents/triage', {
    method: 'POST',
    body: JSON.stringify({ ...signalBase, signalId: `sig-${suffix}-1` }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.status, 'proposed');
  assert.equal(created.body.proposalStatus, 'created');
  assert.equal(created.body.proposedTaskStatus, 'Awaiting Human');
  assert.ok(created.body.proposedTaskLabels.includes('disengaged'));
  assert.ok(created.body.proposedTaskLabels.includes('bug'));
  assert.match(created.body.rootCauseSummary, /RedisTimeoutError/);
  assert.ok(created.body.evidence.length >= 1);
  assert.equal(created.body.deniedWriteCount, 0);
  assert.ok(created.body.permissionAudit.every((entry) => entry.allowed === true));

  // Redelivered signalId returns the exact same record idempotently
  const redelivered = await api('/incidents/triage', {
    method: 'POST',
    body: JSON.stringify({ ...signalBase, signalId: `sig-${suffix}-1` }),
  });
  assert.equal(redelivered.status, 200);
  assert.equal(redelivered.body.incidentId, created.body.incidentId);

  // Second signalId with same underlying incident fingerprint avoids duplicate proposal
  const duplicate = await api('/incidents/triage', {
    method: 'POST',
    body: JSON.stringify({ ...signalBase, signalId: `sig-${suffix}-2` }),
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.status, 'duplicate');
  assert.equal(duplicate.body.proposalStatus, 'existing');
  assert.equal(duplicate.body.fingerprint, created.body.fingerprint);

  // Attempted production write via Ops-triage is denied with 403 and persisted in Postgres
  const denied = await api(`/incidents/triage/${created.body.incidentId}/actions`, {
    method: 'POST',
    body: JSON.stringify({ action: 'restart:service', target: 'production/billing-worker' }),
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'ops-triage-write-denied');
  assert.equal(denied.body.deniedWriteCount, 1);

  // Allowed read-only action succeeds and is recorded
  const allowedRead = await api(`/incidents/triage/${created.body.incidentId}/actions`, {
    method: 'POST',
    body: JSON.stringify({ action: 'read:logs', target: 'production/billing-worker' }),
  });
  assert.equal(allowedRead.status, 200);
  assert.equal(allowedRead.body.allowed, true);

  // Verify persisted state via GET endpoint and direct Postgres check via event_reader
  const fetched = await api(`/incidents/triage/${created.body.incidentId}`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.deniedWriteCount, 1);
  assert.ok(fetched.body.permissionAudit.some((entry) => entry.action === 'restart:service' && entry.allowed === false));

  const listed = await api(`/incidents/triage?projectKey=${encodeURIComponent(projectKey)}`);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.incidents.length, 2);

  const count = await psql(
    `SELECT count(*) FROM incident_triage_runs WHERE project_key = '${projectKey}'`,
    'event_reader',
  );
  assert.equal(count, '2');
});
