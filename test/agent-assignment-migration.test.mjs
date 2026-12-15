import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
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

test('rerunning migration 014 retires active assignments before removing unexecutable catalog rows', () => {
  const versionId = randomUUID();
  const projectKey = `M${randomInt(100_000, 999_999)}`;
  const assignments = {
    implementer: { agent: 'codex', model: 'gpt-5.1-codex', accountAlias: 'legacy@example.test' },
    reviewer: { agent: 'claude-code', model: 'Sonnet', accountAlias: 'legacy@example.test' },
  };
  const pullRequest = { url: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/1', number: 1 };
  const projectPolicy = { confidential: false, permittedProviders: ['anthropic', 'openai'] };

  psql(`INSERT INTO agent_assignment_decision_options (decision_key, role, agent, model, model_provider, tier, default_rank, execution) VALUES
    ('implementer-codex-gpt-5-1', 'implementer', 'codex', 'gpt-5.1-codex', 'openai', 'top', 90, '{"protocol":"acp","modelConfigId":"model"}'),
    ('reviewer-claude-sonnet', 'reviewer', 'claude-code', 'Sonnet', 'anthropic', 'mid', 90, '{"protocol":"acp","modelConfigId":"model"}')
  ON CONFLICT (decision_key) DO NOTHING`);
  psql(`INSERT INTO agent_assignment_versions (
    version_id, scope_type, project_key, status, assignments, project_policy, pull_request,
    summary, created_by, approved_by, approved_at, activated_at, activated_by
  ) VALUES (
    '${versionId}', 'project', '${projectKey}', 'active', ${sqlString(JSON.stringify(assignments))}::jsonb,
    ${sqlString(JSON.stringify(projectPolicy))}::jsonb, ${sqlString(JSON.stringify(pullRequest))}::jsonb,
    'legacy reverse pair', 'migration-test', 'reviewer', clock_timestamp(), clock_timestamp(), 'operator'
  )`);

  compose('exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin', '-v', 'ON_ERROR_STOP=1', '-f', '/docker-entrypoint-initdb.d/014-agent-assignments.sql');

  assert.equal(psql(`SELECT status FROM agent_assignment_versions WHERE version_id = '${versionId}'`), 'superseded');
  assert.equal(psql("SELECT count(*) FROM agent_assignment_decision_options WHERE decision_key IN ('implementer-codex-gpt-5-1', 'reviewer-claude-sonnet')"), '0');
});
