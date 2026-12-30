import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { test } from 'node:test';

function workerNode(script) {
  return execFileSync('docker', ['compose', 'exec', '-T', 'worker', 'node', '--input-type=module', '-'],
    { encoding: 'utf8', timeout: 20_000, input: script }).trim();
}

test('postgres lifecycle store enforces project isolation and intake state transitions', () => {
  const suffix = randomInt(100000, 1000000);
  const script = `
    import { createRequire } from 'node:module';
    import { execFileSync } from 'node:child_process';
    import { randomUUID } from 'node:crypto';
    const require = createRequire(import.meta.url);
    const { Pool } = require('pg');
    const { pgProjectLifecycleStore } = require('./dist/project-store.js');
    const { createProjectAdmissionReader } = require('./dist/project-intake.js');
    const { jiraRunStore } = require('./dist/jira-runs.js');
    const key = 'LC${suffix}';
    const settings = {
      repository: 'example/' + key.toLowerCase(),
      jira: { baseUrl: 'https://example.atlassian.net', projectKey: key },
      confidential: true,
      permittedProviders: ['anthropic'],
      budget: { monthlyUsd: 100, perTaskUsd: 10 },
      deploy: { enabled: false, target: null },
      operations: { workspaceRoot: '/tmp/' + key, credentialNamespace: 'ns-' + key.toLowerCase() },
    };
    const pool = new Pool({ connectionString: 'postgresql://control_writer:local-control-writer@postgres:5432/erwin' });
    try {
      const store = pgProjectLifecycleStore(pool);
      const first = await store.beginOnboarding(settings);
      if (!first.created) throw new Error('first insert was not created');
      const readBudgetReports = (...args) => execFileSync(process.execPath,
        ['dist/project-lifecycle-command.js', 'budgets', ...args], {
          encoding: 'utf8',
          env: { ...process.env, PROJECT_LIFECYCLE_DATABASE_URL: 'postgresql://control_writer:local-control-writer@postgres:5432/erwin' },
        }).trim().split('\\n').map(line => JSON.parse(line));
      const singleReport = readBudgetReports(key);
      if (singleReport.length !== 1 || singleReport[0].projectKey !== key || singleReport[0].status !== 'synchronized') {
        throw new Error('budget CLI did not report the selected Project');
      }
      if (!readBudgetReports().some(report => report.projectKey === key && report.status === 'synchronized')) {
        throw new Error('budget CLI did not enumerate managed Projects');
      }
      const repeat = await store.beginOnboarding(settings);
      if (repeat.created) throw new Error('repeat insert was not idempotent');
      const conflicting = {
        ...settings,
        repository: 'example/' + key.toLowerCase() + '-other',
        jira: { ...settings.jira, projectKey: key + 'X' },
      };
      let conflict = false;
      try { await store.beginOnboarding(conflicting); } catch (error) { conflict = error.code === 'ProjectIsolationConflict'; }
      if (!conflict) throw new Error('workspace isolation conflict was not rejected');
      await store.completeOnboarding(key, {
        status: 'ready', intakeEnabled: true, onboardingPr: null, readiness: { canAcceptWork: true },
      });
      const reonboarding = await store.beginOnboarding(settings);
      if (reonboarding.record.intakeEnabled || reonboarding.record.status !== 'scaffolding') {
        throw new Error('re-onboarding did not disable intake before readiness verification');
      }
      await store.completeOnboarding(key, {
        status: 'ready', intakeEnabled: true, onboardingPr: null, readiness: { canAcceptWork: true },
      });
      const admitted = await createProjectAdmissionReader(pool, async () => null)({ jiraKey: key + '-1', run: 1 });
      if (admitted?.project?.jira?.projectKey !== key) throw new Error('ready project was not admitted from lifecycle settings');
      const writer = new Pool({ connectionString: 'postgresql://event_writer:local-event-writer@postgres:5432/erwin' });
      const runs = jiraRunStore(writer);
      const readyClaim = await runs.claim({ jiraKey: key + '-1', run: 90, workflowId: 'jira-lead/' + key + '-1/90', executionId: randomUUID() });
      if (!readyClaim) throw new Error('ready lifecycle project could not claim intake');
      const offboarding = await store.beginOffboarding(key, 'owner@example.com', 'drain');
      if (!offboarding.started || offboarding.record.intakeEnabled) throw new Error('offboarding did not disable intake');
      const stopped = await createProjectAdmissionReader(pool, async () => null)({ jiraKey: key + '-2', run: 1 });
      if (stopped !== null) throw new Error('offboarding project was still admitted');
      const offboardClaim = await runs.claim({ jiraKey: key + '-2', run: 91, workflowId: 'jira-lead/' + key + '-2/91', executionId: randomUUID() });
      if (offboardClaim) throw new Error('offboarding project could still claim intake');
      await writer.end();
      const repeated = await store.beginOffboarding(key, 'owner@example.com', 'drain');
      if (repeated.started || repeated.record.offboarding.actor !== 'owner@example.com') {
        throw new Error('repeated offboarding was not idempotent');
      }
      let onboardingRaceRejected = false;
      try {
        await store.completeOnboarding(key, {
          status: 'ready', intakeEnabled: true, onboardingPr: null, readiness: { canAcceptWork: true },
        });
      } catch (error) {
        onboardingRaceRejected = /offboarding/.test(error.message);
      }
      if (!onboardingRaceRejected) throw new Error('offboarding did not win against a late onboarding completion');
      console.log('ok');
    } finally {
      await pool.end();
    }
  `;
  assert.equal(workerNode(script), 'ok');
});
