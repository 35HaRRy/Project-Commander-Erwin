import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CORPUS_DIR = resolve('test/fixtures/workflow-histories');

async function createDerivedWorkflowsPath(transform) {
  const dir = await mkdtemp(join(tmpdir(), 'erwin-historical-replay-'));
  await cp(resolve('dist'), dir, { recursive: true });
  await symlink(resolve('node_modules'), join(dir, 'node_modules'));
  const workflowsPath = join(dir, 'workflows.js');
  const source = await readFile(workflowsPath, 'utf8');
  const updated = transform(source);
  assert.notEqual(updated, source, 'Expected workflow source transform to modify workflows.js');
  await writeFile(workflowsPath, updated, 'utf8');
  return { dir, workflowsPath };
}

test('historical workflow corpus covers sanitized Lead v1, Lead v2, and Jira Lead wait points', async () => {
  const {
    assertSanitizedHistory,
    loadHistoricalWorkflowCorpus,
  } = await import('../dist/historical-replay.js');

  const corpus = await loadHistoricalWorkflowCorpus(CORPUS_DIR);
  assert.equal(corpus.manifest.schemaVersion, 1);
  assert.equal(corpus.entries.length, 9);

  const requiredKeys = [
    'lead:lead-v1:approval',
    'lead:lead-v1:retry',
    'lead:lead-v1:recovery',
    'lead:lead-v2:approval',
    'lead:lead-v2:retry',
    'lead:lead-v2:recovery',
    'jiraLead:lead-v2:approval',
    'jiraLead:lead-v2:retry',
    'jiraLead:lead-v2:recovery',
  ];
  const actualKeys = corpus.entries.map(
    ({ meta }) => `${meta.workflowType}:${meta.workflowVersion}:${meta.waitPoint}`,
  );
  for (const key of requiredKeys) {
    assert.ok(actualKeys.includes(key), `Missing required historical workflow fixture: ${key}`);
  }

  for (const { meta, history, rawJson } of corpus.entries) {
    assertSanitizedHistory(history, rawJson, meta.file);
    const events = history.events ?? [];
    assert.equal(events.length, meta.eventCount, `Manifest eventCount mismatch for ${meta.id}`);

    const eventTypes = new Set(events.map((event) => event.eventType));
    const hasCompleted = eventTypes.has('EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED');
    assert.equal(!hasCompleted, meta.inFlight, `Unexpected completion state for ${meta.id}`);

    const patchIds = events
      .filter(
        (event) =>
          event.eventType === 'EVENT_TYPE_MARKER_RECORDED'
          && event.markerRecordedEventAttributes?.markerName === 'core_patch',
      )
      .map((event) => {
        const data = event.markerRecordedEventAttributes?.details?.['patch-data']?.payloads?.[0]?.data;
        if (!data) return null;
        return JSON.parse(Buffer.from(data, 'base64').toString('utf8')).id;
      })
      .filter(Boolean);

    if (meta.workflowVersion === 'lead-v1') {
      assert.ok(
        !patchIds.includes('lead-workflow-v2-upgrade'),
        `${meta.id} must be a genuine pre-v2 history without lead-workflow-v2-upgrade patch`,
      );
    } else {
      assert.ok(
        patchIds.includes('lead-workflow-v2-upgrade'),
        `${meta.id} must include lead-workflow-v2-upgrade patch`,
      );
    }

    if (meta.waitPoint === 'retry') {
      const hasRetryAttempt = events.some(
        (event) =>
          event.eventType === 'EVENT_TYPE_ACTIVITY_TASK_STARTED'
          && Number(event.activityTaskStartedEventAttributes?.attempt ?? 1) > 1,
      );
      assert.ok(hasRetryAttempt, `${meta.id} must record an activity retry attempt > 1`);
    }

    if (meta.id === 'jira-lead-recovery-wait') {
      assert.ok(
        eventTypes.has('EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED'),
        'jira-lead-recovery-wait must include a Jira edit signal event',
      );
      assert.ok(
        eventTypes.has('EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED'),
        'jira-lead-recovery-wait must include a human decision update event',
      );
    }
  }

  assert.throws(
    () =>
      assertSanitizedHistory(
        { events: [{ workflowTaskCompletedEventAttributes: { identity: '1234@real-host' } }] },
        '{"events":[{"workflowTaskCompletedEventAttributes":{"identity":"1234@real-host"}}]}',
        'unsanitized.json',
      ),
    /unsanitized worker identity/i,
  );
  assert.throws(
    () =>
      assertSanitizedHistory(
        { events: [] },
        JSON.stringify({ token: 'ghp_' + randomBytes(18).toString('hex') }),
        'secret.json',
      ),
    /sensitive pattern/i,
  );
});

test('replays every committed historical workflow against the current Temporal worker bundle', async () => {
  const { replayHistoricalWorkflows } = await import('../dist/historical-replay.js');
  const results = await replayHistoricalWorkflows({
    corpusDir: CORPUS_DIR,
    workflowsPath: resolve('dist/workflows.js'),
  });

  assert.equal(results.length, 9);
  for (const result of results) {
    assert.equal(result.replayed, true, `Expected ${result.id} to replay cleanly`);
  }
});

test('fails replay when an incompatible unpatched workflow change breaks legacy history determinism', async () => {
  const { replayHistoricalWorkflows } = await import('../dist/historical-replay.js');
  const { dir, workflowsPath } = await createDerivedWorkflowsPath((source) =>
    source.replaceAll(
      'const workflowUpgradeV2 = (0, workflow_1.patched)(workflow_versioning_1.WORKFLOW_UPGRADE_PATCH_ID);',
      'const workflowUpgradeV2 = true;',
    ),
  );

  try {
    await assert.rejects(
      () =>
        replayHistoricalWorkflows({
          corpusDir: CORPUS_DIR,
          workflowsPath,
          onlyIds: ['lead-v1-approval-wait'],
        }),
      (error) => {
        const text = String(error?.stack ?? error);
        return /DeterminismViolationError|Nondeterminism|Mismatch/i.test(text);
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('replays all committed legacy histories cleanly under a compatible patched workflow evolution', async () => {
  const { replayHistoricalWorkflows } = await import('../dist/historical-replay.js');
  const { dir, workflowsPath } = await createDerivedWorkflowsPath((source) =>
    source.replaceAll(
      'const workflowUpgradeV2 = (0, workflow_1.patched)(workflow_versioning_1.WORKFLOW_UPGRADE_PATCH_ID);',
      [
        'const workflowUpgradeV2 = (0, workflow_1.patched)(workflow_versioning_1.WORKFLOW_UPGRADE_PATCH_ID);',
        'const compatibleFutureUpgradeV3 = (0, workflow_1.patched)("lead-workflow-v3-compatible-check");',
        'if (compatibleFutureUpgradeV3) {',
        '  await (0, workflow_1.sleep)(1);',
        '}',
      ].join('\n    '),
    ),
  );

  try {
    const results = await replayHistoricalWorkflows({
      corpusDir: CORPUS_DIR,
      workflowsPath,
    });
    assert.equal(results.length, 9);
    for (const result of results) {
      assert.equal(result.replayed, true, `Expected ${result.id} to replay cleanly under compatible v3 patch`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
