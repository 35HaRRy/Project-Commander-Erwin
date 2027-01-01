import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test('extractJiraTaskInput parses plain-text and ADF Jira issues into readiness-compatible TaskInput', async () => {
  const { extractJiraTaskInput, isValidJiraPilotBaseUrl } = await import('../dist/jira-task-input.js');

  assert.equal(extractJiraTaskInput(null), undefined);
  assert.equal(extractJiraTaskInput({ key: 'PILOT-1', fields: { labels: [] } }), undefined);
  assert.equal(extractJiraTaskInput({ key: 'PILOT-1', fields: { summary: '   ' } }), undefined);

  const plain = extractJiraTaskInput({
    key: 'PILOT-24',
    fields: {
      summary: 'Add pilot health greeting helper',
      description: [
        'Add a small greeting helper for the personal pilot repository.',
        '',
        '## Acceptance criteria',
        '- Export greetPilot() returning a non-empty greeting.',
        '- Cover greetPilot() with a unit test.',
      ].join('\n'),
      labels: ['pilot', 'low-risk'],
    },
  });
  assert.deepEqual(plain, {
    title: 'Add pilot health greeting helper',
    description: [
      'Add a small greeting helper for the personal pilot repository.',
      '',
      '## Acceptance criteria',
      '- Export greetPilot() returning a non-empty greeting.',
      '- Cover greetPilot() with a unit test.',
    ].join('\n'),
    acceptanceCriteria: [
      'Export greetPilot() returning a non-empty greeting.',
      'Cover greetPilot() with a unit test.',
    ],
    labels: ['pilot', 'low-risk'],
  });

  const adf = extractJiraTaskInput({
    key: 'PILOT-25',
    fields: {
      summary: 'Document pilot greeting',
      description: {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Update pilot module for operator verification.' }],
          },
          {
            type: 'heading',
            attrs: { level: 2 },
            content: [{ type: 'text', text: 'Acceptance Criteria' }],
          },
          {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'CI checks pass on the PR head.' }] }],
              },
              {
                type: 'listItem',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Jira issue transitions to Done after merge.' }] }],
              },
            ],
          },
        ],
      },
      labels: ['pilot'],
    },
  });
  assert.equal(adf?.title, 'Document pilot greeting');
  assert.match(adf?.description ?? '', /Update pilot module for operator verification/);
  assert.deepEqual(adf?.acceptanceCriteria, [
    'CI checks pass on the PR head.',
    'Jira issue transitions to Done after merge.',
  ]);
  assert.deepEqual(adf?.labels, ['pilot']);

  assert.equal(isValidJiraPilotBaseUrl('https://pilot.atlassian.net'), true);
  assert.equal(isValidJiraPilotBaseUrl('http://127.0.0.1:3110'), true);
  assert.equal(isValidJiraPilotBaseUrl('http://localhost:3110'), true);
  assert.equal(isValidJiraPilotBaseUrl('http://pilot.atlassian.net'), false);
  assert.equal(isValidJiraPilotBaseUrl('https://example.com'), false);
  assert.equal(isValidJiraPilotBaseUrl('https://user:pass@pilot.atlassian.net'), false);
  assert.equal(isValidJiraPilotBaseUrl('http://127.0.0.1:3110/path?x=1'), false);
});

test('buildPilotDeliveryEvidence and renderPilotDeliveryReport record setup, cost, timings, links and idempotency', async () => {
  const { buildPilotDeliveryEvidence, renderPilotDeliveryReport } = await import('../dist/pilot-delivery-evidence.js');

  const evidence = buildPilotDeliveryEvidence({
    jiraKey: 'PILOT-24',
    run: 1,
    workflowId: 'jira-lead/PILOT-24/1',
    executionId: 'exec-24',
    repository: 'pilot-owner/personal-pilot',
    baseBranch: 'main',
    mergePath: 'serialized-fallback',
    setupRequirements: [
      'Docker Compose local stack (compose.yaml + compose.jira.yaml + compose.slack.yaml + compose.native.yaml)',
      'Protected target branch with strict required status checks (ADR-0012)',
    ],
    jiraIssueUrl: 'https://pilot.atlassian.net/browse/PILOT-24',
    jiraFinalStatus: 'Done',
    pullRequestUrl: 'https://github.com/pilot-owner/personal-pilot/pull/1',
    pullRequestNumber: 1,
    mergeCommitSha: 'cccccccccccccccccccccccccccccccccccccccc',
    postMerge: {
      metrics: {
        leadTimeMs: 12_500,
        humanWaitMs: 1_200,
        ciRounds: 2,
        ciFailures: 0,
        reviewRounds: 2,
        spendMicros: 275_000,
        outcome: 'merged',
        changedFiles: ['src/pilot.js', 'test/pilot.test.js'],
      },
    },
    timeline: [
      { stepNumber: 1, step: 'intake', outcome: 'succeeded', durationMs: 15 },
      { stepNumber: 6, step: 'implement', outcome: 'succeeded', durationMs: 400 },
      { stepNumber: 8, step: 'independent-review', outcome: 'succeeded', durationMs: 550 },
      { stepNumber: 11, step: 'close', outcome: 'succeeded', durationMs: 40 },
    ],
    counts: {
      runs: 1,
      pullRequests: 1,
      humanDecisions: 1,
      correctionRounds: 1,
      staleChannelRepliesRejected: 1,
      duplicateJiraDeliveriesIgnored: 1,
    },
  });

  assert.equal(evidence.jira.key, 'PILOT-24');
  assert.equal(evidence.jira.finalStatus, 'Done');
  assert.equal(evidence.github.pullRequestNumber, 1);
  assert.equal(evidence.github.mergePath, 'serialized-fallback');
  assert.equal(evidence.cost.spendMicros, 275_000);
  assert.equal(evidence.cost.spendUsd, '0.275000');
  assert.equal(evidence.timings.leadTimeMs, 12_500);
  assert.equal(evidence.timings.humanWaitMs, 1_200);
  assert.equal(evidence.idempotency.runs, 1);
  assert.equal(evidence.idempotency.pullRequests, 1);
  assert.equal(evidence.idempotency.humanDecisions, 1);

  const report = renderPilotDeliveryReport(evidence);
  assert.match(report, /PILOT-24/);
  assert.match(report, /https:\/\/pilot\.atlassian\.net\/browse\/PILOT-24/);
  assert.match(report, /https:\/\/github\.com\/pilot-owner\/personal-pilot\/pull\/1/);
  assert.match(report, /275000 micro-USD/);
  assert.match(report, /\$0\.275000/);
  assert.match(report, /serialized-fallback/);
  assert.match(report, /Done/);
  assert.match(report, /1 Run, 1 PR, 1 human decision/);
});

test('repeatable end-to-end pilot delivery runs from Jira intake through correction, fresh review, working-pair approval, stale channel reply, duplicate Jira delivery, protected merge, and Done closure', {
  skip: process.env.SKIP_COMPOSE === '1' || process.env.REPLAY_CHECK === '1',
  timeout: 180_000,
}, async () => {
  const fixture = await readFile(new URL('./fixtures/pilot-delivery-e2e.mjs', import.meta.url));
  // The fixture owns a separate API with synthetic supervisor credentials and a
  // maintenance worker. Otherwise the main API scheduler can win the lease and
  // start a Lead without the fixture's supervisor, stalling the approval.
  execFileSync('docker', ['compose', 'stop', 'api', 'worker', 'maintenance-worker'], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 60_000 });
  try {
    const output = execFileSync(
      'docker',
      ['compose', 'run', '--rm', '--no-deps', '-T', '-e', 'ROLE_SKILL_CLARITY_GAP=1', '--entrypoint', 'node', 'worker', '--input-type=module', '-'],
      { input: fixture, encoding: 'utf8', timeout: 150_000 },
    );
    assert.match(output, /Pilot delivery end-to-end acceptance scenario passed\./);
    const jsonLine = output.split(/\r?\n/).find((line) => line.startsWith('PILOT_DELIVERY_E2E_JSON='));
    assert.ok(jsonLine, 'Expected structured PILOT_DELIVERY_E2E_JSON evidence output');
    const evidence = JSON.parse(jsonLine.slice('PILOT_DELIVERY_E2E_JSON='.length));
    assert.equal(evidence.jira.finalStatus, 'Done');
    assert.equal(evidence.github.mergePath, 'serialized-fallback');
    assert.equal(evidence.idempotency.runs, 1);
    assert.equal(evidence.idempotency.pullRequests, 1);
    assert.equal(evidence.idempotency.humanDecisions, 2);
    assert.equal(evidence.idempotency.correctionRounds, 1);
    assert.equal(evidence.idempotency.staleChannelRepliesRejected, 1);
    assert.ok(evidence.idempotency.duplicateJiraDeliveriesIgnored >= 1);
    assert.ok(evidence.timings.reviewRounds >= 2);
    assert.ok(evidence.timings.ciRounds >= 2);
    assert.ok(evidence.cost.spendMicros > 0);
  } finally {
    execFileSync('docker', ['compose', 'start', '--wait', 'api', 'worker', 'maintenance-worker'], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 60_000 });
  }
});

test('a substantive description edit after PR approval replans and needs a new approval before merge', {
  skip: process.env.SKIP_COMPOSE === '1' || process.env.REPLAY_CHECK === '1',
  timeout: 240_000,
}, async () => {
  const fixture = await readFile(new URL('./fixtures/pilot-delivery-e2e.mjs', import.meta.url));
  // The fixture owns a separate API with synthetic supervisor credentials and a
  // maintenance worker. Otherwise the main API scheduler can win the lease and
  // start a Lead without the fixture's supervisor, stalling the approval.
  execFileSync('docker', ['compose', 'stop', 'api', 'worker', 'maintenance-worker'], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 60_000 });
  try {
    const output = execFileSync(
      'docker',
      ['compose', 'run', '--rm', '--no-deps', '-T', '-e', 'EDIT_DESCRIPTION_BEFORE_MERGE=1', '--entrypoint', 'node', 'worker', '--input-type=module', '-'],
      { input: fixture, encoding: 'utf8', timeout: 210_000 },
    );
    assert.match(output, /PRE_MERGE_DESCRIPTION_EDIT_OK/);
  } finally {
    execFileSync('docker', ['compose', 'start', '--wait', 'api', 'worker', 'maintenance-worker'], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 60_000 });
  }
});
