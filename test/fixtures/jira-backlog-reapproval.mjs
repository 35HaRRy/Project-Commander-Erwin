import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { pgJiraReconciliationStore } from '/app/dist/jira-reconciliation-store.js';
import { chooseJiraIntakeRun } from '/app/dist/jira-run-allocation.js';

const projectKey = 'REAPP' + randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase();
const jiraKey = projectKey + '-1';
const admin = new Pool({ connectionString: 'postgresql://erwin:local-postgres@postgres:5432/erwin' });
const maintenance = new Pool({ connectionString: 'postgresql://maintenance_writer:local-maintenance-writer@postgres:5432/erwin' });
const control = new Pool({ connectionString: 'postgresql://control_writer:local-control-writer@postgres:5432/erwin' });
const reader = pgJiraReconciliationStore(maintenance);
const approver = pgJiraReconciliationStore(control);

try {
  const { rows: [project] } = await admin.query(
    `INSERT INTO project_lifecycle (project_key,repository,lifecycle_status,intake_enabled,settings,
       workspace_root,credential_namespace,readiness,created_at)
     VALUES ($1,$2,'ready',true,$3::jsonb,$4,$5,'{"canAcceptWork":true}'::jsonb,clock_timestamp() - interval '1 day')
     RETURNING created_at`,
    [projectKey, 'org/' + projectKey.toLowerCase(), JSON.stringify({ jira: { baseUrl: 'https://example.atlassian.net', projectKey } }),
      '/tmp/' + projectKey, projectKey.toLowerCase()],
  );
  const connectedAt = project.created_at.toISOString();
  async function observe(run) {
    const id = await reader.startRun({ trigger: 'synthetic-backlog-reapproval' });
    await reader.recordAction(id, {
      projectKey, jiraKey, run, action: 'skipped-ineligible',
      detail: { reason: 'Existing Ready backlog requires approval', connectionCreatedAt: connectedAt },
    });
    await reader.finishRun(id, 'succeeded', {});
  }
  const candidate = async () => (await approver.listBacklogCandidates(projectKey)).find(item => item.jiraKey === jiraKey);
  const eligible = run => reader.withAllocationLock(jiraKey, run, evidence => Promise.resolve(chooseJiraIntakeRun({
    status: 'Ready', labels: [], createdAt: '2020-01-01T00:00:00Z', run,
  }, evidence)));

  await observe(null);
  const first = await candidate();
  assert.equal(first.run, null);
  assert.equal((await approver.approveBacklogCandidates(projectKey, [first.actionId], 'first-admin@example.test'))[0].actionId, first.actionId);
  assert.deepEqual(await eligible(null), { action: 'use', run: 1, write: true });
  assert.deepEqual(await eligible(1), { action: 'use', run: 1, write: false });
  assert.equal(await candidate(), undefined);
  assert.equal((await eligible(2)).action, 'skip');

  // The same existing Task is now observed with a different manually assigned Run.
  await observe(2);
  const second = await candidate();
  assert.ok(second, 'A prior approval must not hide a freshly observed different Run');
  assert.equal(second.run, 2);
  assert.notEqual(second.actionId, first.actionId);
  await observe(2);
  const latest = await candidate();
  assert.notEqual(latest.actionId, second.actionId, 'New observation supersedes prior unapproved action');
  assert.deepEqual(await approver.approveBacklogCandidates(projectKey, [second.actionId], 'stale-admin@example.test'), []);
  assert.deepEqual(await approver.approveBacklogCandidates('OTHER', [latest.actionId], 'other-admin@example.test'), []);
  assert.equal((await eligible(2)).action, 'skip');
  assert.deepEqual(await approver.approveBacklogCandidates(projectKey, [first.actionId], 'stale-admin@example.test'), []);

  const approved = await approver.approveBacklogCandidates(projectKey, [latest.actionId], 'second-admin@example.test');
  assert.equal(approved.length, 1);
  assert.equal(approved[0].approvedBy, 'second-admin@example.test');
  assert.equal(await candidate(), undefined);
  assert.deepEqual(await eligible(2), { action: 'use', run: 2, write: false });
  assert.equal((await eligible(null)).action, 'skip');
  assert.equal((await eligible(1)).action, 'skip');
  assert.equal((await eligible(3)).action, 'skip');

  const repeat = await approver.approveBacklogCandidates(projectKey, [latest.actionId], 'retry@example.test');
  assert.equal(repeat[0].approvedBy, 'second-admin@example.test');
  // Repeating a superseded approval neither issues a current receipt nor reinstates it.
  assert.deepEqual(await approver.approveBacklogCandidates(projectKey, [first.actionId], 'retry@example.test'), []);
  assert.equal((await eligible(1)).action, 'skip');
  assert.deepEqual(await eligible(2), { action: 'use', run: 2, write: false });
  const { rows: audit } = await admin.query(
    'SELECT observed_action_id::text AS id, observed_run AS run, approved_by AS actor FROM jira_backlog_approvals WHERE jira_key = $1 ORDER BY observed_action_id',
    [jiraKey],
  );
  assert.deepEqual(audit, [
    { id: first.actionId, run: null, actor: 'first-admin@example.test' },
    { id: latest.actionId, run: 2, actor: 'second-admin@example.test' },
  ]);
  await assert.rejects(control.query('UPDATE jira_backlog_approvals SET approved_by=$1 WHERE jira_key=$2',
    ['forged@example.test', jiraKey]), error => error.code === '42501');
  await assert.rejects(control.query('DELETE FROM jira_backlog_approvals WHERE jira_key=$1',
    [jiraKey]), error => error.code === '42501');
  console.log('JIRA_BACKLOG_REAPPROVAL_OK');
} finally {
  await admin.query('DELETE FROM project_lifecycle WHERE project_key=$1', [projectKey]);
  await Promise.all([admin.end(), maintenance.end(), control.end()]);
}
