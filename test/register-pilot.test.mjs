import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const pilot = {
  repository: 'example/pilot',
  jira: { baseUrl: 'https://pilot.atlassian.net', projectKey: 'PILOT' },
  confidential: true,
  permittedProviders: ['anthropic', 'openai'],
  budget: { monthlyUsd: 100, perTaskUsd: 10 },
  deploy: { enabled: false, target: null },
};

function operator(t) {
  const directory = mkdtempSync(join(tmpdir(), 'erwin-pilot-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = join(directory, 'config.json');
  const record = join(directory, 'record.json');
  return (scenario, project = pilot) => {
    writeFileSync(config, JSON.stringify(project));
    const run = spawnSync(process.execPath, [
      '--import', fileURLToPath(new URL('./fixtures/pilot-apis.mjs', import.meta.url)),
      fileURLToPath(new URL('../dist/register-pilot.js', import.meta.url)), config, record,
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PILOT_TEST_SCENARIO: scenario,
        GH_TOKEN: 'fixture-github',
        JIRA_EMAIL: 'pilot@example.test',
        JIRA_API_TOKEN: 'fixture-jira',
      },
    });
    assert.equal(run.stderr, '');
    const result = JSON.parse(run.stdout);
    const saved = readFileSync(record, 'utf8');
    assert.doesNotMatch(saved, /fixture-github|fixture-jira|pilot@example.test/);
    assert.deepEqual(JSON.parse(saved), result.record);
    if (process.env.PILOT_EVIDENCE === '1') {
      console.log(`${scenario} (exit ${run.status}): ${run.stdout.trim()}`);
    }
    return { ...result, exit: run.status };
  };
}

test('registers a ready pilot using serialized merges when GitHub Merge Queue is ineligible', (t) => {
  const result = operator(t)('personal');
  assert.equal(result.exit, 0);
  assert.equal(result.registration, 'registered');
  assert.deepEqual(result.record.project, pilot);
  assert.equal(result.record.readiness.canAcceptWork, true);
  assert.equal(result.record.readiness.mergeQueue.eligibility, 'ineligible');
  assert.equal(result.record.readiness.mergeQueue.path, 'serialized');
});

test('re-registers the same pilot and replaces its settings and readiness in place', (t) => {
  const run = operator(t);
  assert.equal(run('personal').registration, 'registered');
  const changed = { ...pilot, budget: { monthlyUsd: 200, perTaskUsd: 20 } };
  const result = run('personal', changed);
  assert.equal(result.exit, 0);
  assert.equal(result.registration, 're-registered');
  assert.deepEqual(result.record.project, changed);
  assert.equal(result.record.readiness.canAcceptWork, true);
});

test('a failed recheck replaces a ready record and blocks work when required checks are missing', (t) => {
  const run = operator(t);
  assert.equal(run('personal').record.readiness.canAcceptWork, true);
  const result = run('missing-required-checks');
  assert.equal(result.exit, 1);
  assert.equal(result.registration, 're-registered');
  assert.equal(result.record.readiness.canAcceptWork, false);
  assert.equal(result.record.readiness.mergeQueue.eligibility, 'ineligible');
  assert.ok(result.record.readiness.issues.some(({ code }) => code === 'required-checks-missing'));
});

test('uses a configured native queue for an eligible repository', (t) => {
  const result = operator(t)('native');
  assert.equal(result.exit, 0);
  assert.equal(result.record.readiness.mergeQueue.eligibility, 'eligible');
  assert.equal(result.record.readiness.mergeQueue.path, 'native');
});

test('an eligible repository without queue configuration does not fall back', (t) => {
  const result = operator(t)('queue-not-configured');
  assert.equal(result.exit, 1);
  assert.equal(result.record.readiness.mergeQueue.eligibility, 'eligible');
  assert.equal(result.record.readiness.mergeQueue.path, null);
  assert.ok(result.record.readiness.issues.some(({ code }) => code === 'merge-queue-not-configured'));
});

test('recognizes the native queue configured through classic branch protection', (t) => {
  const result = operator(t)('classic-queue');
  assert.equal(result.exit, 0);
  assert.equal(result.record.readiness.canAcceptWork, true);
  assert.equal(result.record.readiness.mergeQueue.path, 'native');
});

test('verifies scoped Jira credentials through the API gateway of the configured site', (t) => {
  const result = operator(t)('scoped-jira');
  assert.equal(result.exit, 0);
  assert.equal(result.record.readiness.canAcceptWork, true);
  assert.deepEqual(result.record.project.jira, pilot.jira);
});

test('a temporary branch rules failure does not change known merge queue eligibility or allow work', (t) => {
  const result = operator(t)('outage');
  assert.equal(result.exit, 1);
  assert.equal(result.record.readiness.canAcceptWork, false);
  assert.equal(result.record.readiness.mergeQueue.eligibility, 'ineligible');
  assert.equal(result.record.readiness.mergeQueue.path, null);
  assert.ok(result.record.readiness.issues.some(({ category }) => category === 'temporary'));
});

test('serialized merges require up-to-date branches', (t) => {
  const result = operator(t)('not-strict');
  assert.equal(result.exit, 1);
  assert.ok(result.record.readiness.issues.some(({ code }) => code === 'strict-checks-missing'));
});

test('a passing check with the same name but from the wrong app does not satisfy required CI', (t) => {
  const result = operator(t)('wrong-ci-app');
  assert.equal(result.exit, 1);
  assert.ok(result.record.readiness.issues.some(({ code }) => code === 'required-ci-not-passing'));
});
