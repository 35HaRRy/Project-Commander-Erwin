import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

function compose(...args) {
  return execFileSync('docker', ['compose', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 60_000,
  });
}

function psql(sql) {
  return compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-Atc', sql).trim();
}

function sqlString(value) {
  return `'${value.replace(/'/g, "''")}'`;
}

test('rerunning migration 014 removes only unexecutable roles from active assignments', (t) => {
  const globalVersionId = randomUUID();
  const projectVersionId = randomUUID();
  const projectKey = `M${randomInt(100_000, 999_999)}`;
  const globalAssignments = {
    planner: { agent: 'claude-code', model: 'Opus', accountAlias: 'legacy-planner@example.test' },
    implementer: { agent: 'codex', model: 'gpt-5.1-codex', accountAlias: 'legacy-implementer@example.test' },
    reviewer: { agent: 'codex', model: 'gpt-5.1-codex', accountAlias: 'legacy-reviewer@example.test' },
  };
  const projectAssignments = {
    implementer: { agent: 'claude-code', model: 'Sonnet', accountAlias: 'project-implementer@example.test' },
    reviewer: { agent: 'codex', model: 'gpt-5.1-codex', accountAlias: 'project-reviewer@example.test' },
  };
  const pullRequest = { url: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/1', number: 1 };
  const projectPolicy = { confidential: false, permittedProviders: ['anthropic', 'openai'] };

  t.after(() => {
    psql(`UPDATE agent_assignment_versions SET status = 'superseded', superseded_at = clock_timestamp()
      WHERE (version_id IN ('${globalVersionId}', '${projectVersionId}')
        OR pull_request->'migration'->>'sourceVersionId' IN ('${globalVersionId}', '${projectVersionId}'))
        AND status = 'active'`);
  });

  psql(`INSERT INTO agent_assignment_decision_options (decision_key, role, agent, model, model_provider, tier, default_rank, execution) VALUES
    ('implementer-codex-gpt-5-1', 'implementer', 'codex', 'gpt-5.1-codex', 'openai', 'top', 90, '{"protocol":"acp","modelConfigId":"model"}'),
    ('reviewer-claude-sonnet', 'reviewer', 'claude-code', 'Sonnet', 'anthropic', 'mid', 90, '{"protocol":"acp","modelConfigId":"model"}')
  ON CONFLICT (decision_key) DO NOTHING`);
  psql(`INSERT INTO agent_assignment_versions (
    version_id, scope_type, project_key, status, assignments, project_policy, pull_request,
    summary, created_by, approved_by, approved_at, activated_at, activated_by
  ) VALUES (
    '${globalVersionId}', 'global', NULL, 'active', ${sqlString(JSON.stringify(globalAssignments))}::jsonb,
    NULL, ${sqlString(JSON.stringify(pullRequest))}::jsonb,
    'legacy reverse pair migration test', 'migration-test', 'reviewer', clock_timestamp(), clock_timestamp(), 'operator'
  )`);
  psql(`INSERT INTO agent_assignment_versions (
    version_id, scope_type, project_key, status, assignments, project_policy, pull_request,
    summary, created_by, approved_by, approved_at, activated_at, activated_by
  ) VALUES (
    '${projectVersionId}', 'project', '${projectKey}', 'active', ${sqlString(JSON.stringify(projectAssignments))}::jsonb,
    ${sqlString(JSON.stringify(projectPolicy))}::jsonb, ${sqlString(JSON.stringify(pullRequest))}::jsonb,
    'project override migration test', 'migration-test', 'reviewer', clock_timestamp(), clock_timestamp(), 'operator'
  )`);

  execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-v', 'ON_ERROR_STOP=1', '--single-transaction'], {
    input: readFileSync('db/014-agent-assignments.sql'), stdio: ['pipe', 'pipe', 'inherit'], timeout: 60_000,
  });

  const originalGlobal = JSON.parse(psql(`SELECT jsonb_build_object(
    'status', status,
    'assignments', assignments
  ) FROM agent_assignment_versions WHERE version_id = '${globalVersionId}'`));
  assert.equal(originalGlobal.status, 'superseded');
  assert.deepEqual(originalGlobal.assignments, globalAssignments);

  const migratedGlobal = JSON.parse(psql(`SELECT jsonb_build_object(
    'status', status,
    'assignments', assignments,
    'approvedBy', approved_by,
    'approvedAt', approved_at
  ) FROM agent_assignment_versions
  WHERE scope_type = 'global' AND status = 'active'
    AND pull_request->'migration'->>'sourceVersionId' = '${globalVersionId}'`));
  assert.equal(migratedGlobal.status, 'active');
  assert.deepEqual(migratedGlobal.assignments, {
    planner: globalAssignments.planner,
    reviewer: globalAssignments.reviewer,
  });
  assert.equal(migratedGlobal.approvedBy, null);
  assert.equal(migratedGlobal.approvedAt, null);

  const migratedProject = JSON.parse(psql(`SELECT jsonb_build_object(
    'status', status,
    'assignments', assignments
  ) FROM agent_assignment_versions WHERE version_id = '${projectVersionId}'`));
  assert.equal(migratedProject.status, 'active');
  assert.deepEqual(migratedProject.assignments, projectAssignments);
  assert.equal(psql("SELECT count(*) FROM agent_assignment_decision_options WHERE decision_key IN ('implementer-codex-gpt-5-1', 'reviewer-claude-sonnet')"), '0');
});
