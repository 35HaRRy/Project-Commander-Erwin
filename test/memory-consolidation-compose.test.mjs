import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const baseUrl = process.env.ERWIN_API_URL ?? 'http://127.0.0.1:3000';
const githubStubUrl = process.env.ERWIN_GITHUB_STUB_URL ?? 'http://127.0.0.1:3100';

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

async function seedGithubFixtureArtifact(prNumber, artifactPath, artifactContent) {
  const response = await fetch(`${githubStubUrl}/fixture/pulls/${prNumber}/files`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: artifactPath, content: artifactContent }),
  });
  assert.equal(response.status, 204, `Failed to seed github-stub artifact for PR #${prNumber}`);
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

async function insertProposalEvent({
  jiraKey,
  run = 1,
  proposalKind = 'memory',
  memoryType = 'semantic',
  scope = 'project',
  projectKey = null,
  targetPath,
  category = 'observed-error',
  title,
  lesson,
  sourceKind = 'test-result',
  invalidatesEntryId = null,
  evidence = [{ source: 'verification_runs', ref: `${jiraKey}#${run}`, summary: 'Observed in CI' }],
}) {
  const fingerprint = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
  const workflowId = `pc-erwin-${jiraKey.toLowerCase()}-run-${run}`;
  const executionId = randomUUID();
  const eventId = await psql(`
    INSERT INTO memory_proposal_events (
      jira_key, run, workflow_id, execution_id, proposal_fingerprint,
      proposal_kind, memory_type, scope, project_key, target_path,
      category, title, lesson, evidence, source_kind, invalidates_entry_id, written_by
    ) VALUES (
      ${sqlLiteral(jiraKey)}, ${run}, ${sqlLiteral(workflowId)}, ${sqlLiteral(executionId)}, ${sqlLiteral(fingerprint)},
      ${sqlLiteral(proposalKind)}, ${sqlLiteral(memoryType)}, ${sqlLiteral(scope)},
      ${projectKey ? sqlLiteral(projectKey) : 'NULL'}, ${sqlLiteral(targetPath)},
      ${sqlLiteral(category)}, ${sqlLiteral(title)}, ${sqlLiteral(lesson)},
      ${sqlLiteral(JSON.stringify(evidence))}::jsonb, ${sqlLiteral(sourceKind)},
      ${invalidatesEntryId ? sqlLiteral(invalidatesEntryId) : 'NULL'}, 'code'
    ) RETURNING event_id;
  `, 'event_writer');
  return eventId.split('\n')[0].trim();
}

async function waitForSimulationDone(jiraKey, run, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await api(`/simulated-runs/${encodeURIComponent(jiraKey)}/${run}/events`);
    const events = Array.isArray(res.body) ? res.body : res.body?.events;
    if (res.status === 200 && Array.isArray(events) && events.some((item) => item.step === 'close' && item.outcome === 'succeeded')) {
      return events;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`Timed out waiting for simulation ${jiraKey} Run ${run} to complete`);
}

test('consolidation coordinates task-close and weekly triggers, deduplicates, enforces PR approval, preserves history, gives project precedence, and keeps in-progress Run pinned', async () => {
  const id = randomInt(1000, 999_999);
  const projectKey = `MC${id % 10000}`;
  const otherProjectKey = `MO${id % 10000}`;
  const topicSlug = `migration-order-${id}`;
  const memoryPath = `memory/${topicSlug}.md`;
  const rulePath = `rules/english-docs-${id}.md`;
  const skillPath = `skills/sql-check-${id}/SKILL.md`;

  // 1. Seed global memory proposal + duplicate project memory proposals across two Runs + rule + skill
  await insertProposalEvent({
    jiraKey: `${projectKey}-1`,
    scope: 'global',
    projectKey: null,
    targetPath: memoryPath,
    title: `Global ${topicSlug}`,
    lesson: `Global default guidance for ${topicSlug}.`,
  });
  await insertProposalEvent({
    jiraKey: `${projectKey}-1`,
    scope: 'project',
    projectKey,
    targetPath: memoryPath,
    title: `${projectKey} ${topicSlug}`,
    lesson: `V1 project guidance for ${topicSlug}.`,
    evidence: [{ source: 'verification_runs', ref: `${projectKey}-1#1`, summary: 'First CI failure' }],
  });
  await insertProposalEvent({
    jiraKey: `${projectKey}-2`,
    scope: 'project',
    projectKey,
    targetPath: memoryPath,
    title: `${projectKey} ${topicSlug}`,
    lesson: `  V1 project guidance   for ${topicSlug}. `,
    evidence: [{ source: 'verification_runs', ref: `${projectKey}-2#1`, summary: 'Duplicate CI failure' }],
  });
  await insertProposalEvent({
    jiraKey: `${projectKey}-2`,
    scope: 'project',
    projectKey,
    targetPath: rulePath,
    title: `English docs rule ${id}`,
    lesson: 'Write all docs and comments in English.',
  });
  await insertProposalEvent({
    jiraKey: `${projectKey}-2`,
    proposalKind: 'skill',
    memoryType: 'procedural',
    scope: 'project',
    projectKey,
    targetPath: skillPath,
    title: `SQL check skill ${id}`,
    lesson: 'Verify role grants in every migration.',
  });

  // 2. Trigger Task-close and weekly consolidation concurrently -> single serial lock coordinates them
  const [taskCloseRes, weeklyRes] = await Promise.all([
    api('/memory/consolidation/run', {
      method: 'POST',
      body: JSON.stringify({
        triggerKind: 'task-close',
        projectKey,
        triggeredByJiraKey: `${projectKey}-2`,
        triggeredByRun: 1,
      }),
    }),
    api('/memory/consolidation/run', {
      method: 'POST',
      body: JSON.stringify({
        triggerKind: 'weekly',
        projectKey,
        scheduleId: 'pc-erwin-memory-consolidation-weekly',
      }),
    }),
  ]);
  assert.equal(taskCloseRes.status, 200);
  assert.equal(weeklyRes.status, 200);
  assert.notEqual(taskCloseRes.body.run.serialSequence, weeklyRes.body.run.serialSequence);

  const allBatches = [...taskCloseRes.body.prBatches, ...weeklyRes.body.prBatches];
  const globalBatch = allBatches.find((b) => b.scope === 'global' && b.changes.some((c) => c.topicKey === topicSlug));
  const projectBatch = allBatches.find((b) => b.scope === 'project' && b.projectKey === projectKey);
  assert.ok(globalBatch, 'Expected global consolidation PR batch');
  assert.ok(projectBatch, 'Expected project consolidation PR batch');
  assert.equal(projectBatch.changes.length, 3); // memory + rule + skill (duplicate merged!)
  assert.equal(
    taskCloseRes.body.deduplicatedCount + weeklyRes.body.deduplicatedCount >= 1,
    true,
    'Expected cross-Run duplicate proposal to be deduplicated',
  );

  // 3. Unapproved PR cannot activate without verified GitHub approval artifact
  const prGlobalNum = 4100 + (id % 500);
  const prProjectNum = 4600 + (id % 500);
  const unverifiedAttempt = await api(`/memory/consolidation/prs/${projectBatch.batchId}/approve`, {
    method: 'POST',
    body: JSON.stringify({
      actor: 'erwin-owner',
      approvedBy: 'erwin-owner',
      approvedAt: '2026-12-15T12:00:00.000Z',
      pullRequest: {
        url: `https://github.com/35HaRRy/Project-Commander-Erwin/pull/${prProjectNum}`,
        number: prProjectNum,
      },
    }),
  });
  assert.equal(unverifiedAttempt.status, 422);

  // 4. Seed exact approval artifacts in github-stub and approve both PRs
  await seedGithubFixtureArtifact(prGlobalNum, globalBatch.approvalArtifactPath, globalBatch.approvalArtifactContent);
  await seedGithubFixtureArtifact(prProjectNum, projectBatch.approvalArtifactPath, projectBatch.approvalArtifactContent);

  const approveGlobal = await api(`/memory/consolidation/prs/${globalBatch.batchId}/approve`, {
    method: 'POST',
    body: JSON.stringify({
      actor: 'erwin-owner',
      approvedBy: 'erwin-owner',
      approvedAt: '2026-12-15T12:00:00.000Z',
      pullRequest: {
        url: `https://github.com/35HaRRy/Project-Commander-Erwin/pull/${prGlobalNum}`,
        number: prGlobalNum,
      },
    }),
  });
  assert.equal(approveGlobal.status, 200);

  const approveProject = await api(`/memory/consolidation/prs/${projectBatch.batchId}/approve`, {
    method: 'POST',
    body: JSON.stringify({
      actor: 'erwin-owner',
      approvedBy: 'erwin-owner',
      approvedAt: '2026-12-15T12:00:00.000Z',
      pullRequest: {
        url: `https://github.com/35HaRRy/Project-Commander-Erwin/pull/${prProjectNum}`,
        number: prProjectNum,
      },
    }),
  });
  assert.equal(approveProject.status, 200);

  // 5. Verify project memory overrides global for projectKey, while global still serves otherProjectKey
  const effProject = await api(`/memory/effective/${projectKey}`);
  assert.equal(effProject.status, 200);
  const projEntry = effProject.body.effectiveEntries.find((e) => e.topicKey === topicSlug);
  assert.equal(projEntry?.lesson, `V1 project guidance for ${topicSlug}.`);
  assert.equal(projEntry?.precedence, 'project-overrides-global');
  assert.ok(projEntry?.overriddenGlobalEntryId);

  const effOther = await api(`/memory/effective/${otherProjectKey}`);
  assert.equal(effOther.status, 200);
  const otherEntry = effOther.body.effectiveEntries.find((e) => e.topicKey === topicSlug);
  assert.equal(otherEntry?.lesson, `Global default guidance for ${topicSlug}.`);
  assert.equal(otherEntry?.precedence, 'global-default');

  // 6. Start an in-progress Run -> pins V1 context
  const inProgressKey = `${projectKey}-10`;
  // A scoped service client must not use a body Project or query to select
  // a foreign memory namespace for its authorized Run. No denied request
  // may create a persistent pin or capture a retro.
  const minted = await api('/api/auth/service-tokens', {
    method: 'POST',
    body: JSON.stringify({ name: 'memory-context-scope-' + id, role: 'operator',
      scopes: ['api:read', 'api:write'], projectKeys: [projectKey] }),
  });
  assert.equal(minted.status, 201);
  const scopedHeaders = { authorization: 'Bearer ' + minted.body.token };
  for (const action of ['memory-context/pin', 'retro']) {
    const denied = await api(`/runs/${inProgressKey}/1/${action}?project=${projectKey}`, {
      method: 'POST', headers: scopedHeaders, body: JSON.stringify({ projectKey: otherProjectKey }),
    });
    assert.equal(denied.status, 403, action);
    assert.doesNotMatch(JSON.stringify(denied.body), new RegExp(topicSlug));
  }
  const wrongPath = await api(`/runs/${otherProjectKey}-10/1/memory-context/pin`, {
    method: 'POST', headers: scopedHeaders, body: JSON.stringify({ projectKey }),
  });
  assert.equal(wrongPath.status, 403);
  assert.equal(await psql(`SELECT count(*) FROM run_memory_context_pins WHERE jira_key IN (${sqlLiteral(inProgressKey)}, ${sqlLiteral(otherProjectKey + '-10')})`), '0');
  assert.equal(await psql(`SELECT count(*) FROM retro_runs WHERE jira_key = ${sqlLiteral(inProgressKey)}`), '0');
  const pinV1Res = await api(`/runs/${inProgressKey}/1/memory-context/pin`, {
    method: 'POST', headers: scopedHeaders,
    body: JSON.stringify({ projectKey }),
  });
  const revoked = await api('/api/auth/service-tokens/' + minted.body.tokenId, { method: 'DELETE' });
  assert.equal(revoked.status, 200);
  assert.equal(pinV1Res.status, 200);
  assert.equal(
    pinV1Res.body.effectiveEntries.find((e) => e.topicKey === topicSlug)?.lesson,
    `V1 project guidance for ${topicSlug}.`,
  );

  // 7. Verified invalidation correction arrives, is consolidated, and approved via PR -> V2
  await insertProposalEvent({
    jiraKey: `${projectKey}-11`,
    proposalKind: 'invalidation',
    category: 'invalidation',
    sourceKind: 'user',
    invalidatesEntryId: projEntry.entryId,
    scope: 'project',
    projectKey,
    targetPath: memoryPath,
    title: `${projectKey} ${topicSlug} corrected`,
    lesson: `V2 approved correction for ${topicSlug}.`,
  });
  const correctionConsolidation = await api('/memory/consolidation/run', {
    method: 'POST',
    body: JSON.stringify({ triggerKind: 'task-close', projectKey }),
  });
  assert.equal(correctionConsolidation.status, 200);
  const v2Batch = correctionConsolidation.body.prBatches.find((b) => b.projectKey === projectKey);
  assert.ok(v2Batch);
  const prV2Num = 5100 + (id % 500);
  await seedGithubFixtureArtifact(prV2Num, v2Batch.approvalArtifactPath, v2Batch.approvalArtifactContent);
  const approveV2 = await api(`/memory/consolidation/prs/${v2Batch.batchId}/approve`, {
    method: 'POST',
    body: JSON.stringify({
      actor: 'erwin-owner',
      approvedBy: 'erwin-owner',
      approvedAt: '2026-12-15T12:00:00.000Z',
      pullRequest: {
        url: `https://github.com/35HaRRy/Project-Commander-Erwin/pull/${prV2Num}`,
        number: prV2Num,
      },
    }),
  });
  assert.equal(approveV2.status, 200);

  // 8. History preserved (V1 and V2 both in memory_entry_revisions, and event_writer cannot UPDATE/DELETE revisions)
  const historyRes = await api(`/memory/entries/${encodeURIComponent(projEntry.entryId)}/history`);
  assert.equal(historyRes.status, 200);
  assert.equal(historyRes.body.revisions.length, 2);
  assert.equal(historyRes.body.revisions[0].lesson, `V1 project guidance for ${topicSlug}.`);
  assert.equal(historyRes.body.revisions[1].lesson, `V2 approved correction for ${topicSlug}.`);
  assert.equal(historyRes.body.revisions[1].supersedesRevisionId, historyRes.body.revisions[0].revisionId);

  await assert.rejects(
    psql(`DELETE FROM memory_entry_revisions WHERE entry_id = ${sqlLiteral(projEntry.entryId)};`, 'event_writer'),
    /permission denied/i,
  );

  // 9. In-progress Run STILL retains its pinned V1 context
  const stillPinnedRes = await api(`/runs/${inProgressKey}/1/memory-context`);
  assert.equal(stillPinnedRes.status, 200);
  assert.equal(stillPinnedRes.body.snapshotSha256, pinV1Res.body.snapshotSha256);
  assert.equal(
    stillPinnedRes.body.effectiveEntries.find((e) => e.topicKey === topicSlug)?.lesson,
    `V1 project guidance for ${topicSlug}.`,
  );

  // 10. Next real Temporal simulated Task Run starts and automatically pins V2 approved correction!
  const nextTaskKey = `${projectKey}-12`;
  const simRes = await api('/simulated-runs', {
    method: 'POST',
    body: JSON.stringify({ jiraKey: nextTaskKey, run: 1, scenario: 'success' }),
  });
  assert.ok([200, 201, 202].includes(simRes.status));
  await waitForSimulationDone(nextTaskKey, 1);

  const nextTaskPin = await api(`/runs/${nextTaskKey}/1/memory-context`);
  assert.equal(nextTaskPin.status, 200);
  const nextTaskEntry = nextTaskPin.body.effectiveEntries.find((e) => e.topicKey === topicSlug);
  assert.equal(nextTaskEntry?.lesson, `V2 approved correction for ${topicSlug}.`);
  assert.equal(nextTaskEntry?.version, 2);
});

test('consolidation surfaces conflicting proposals for explicit human resolution and registers weekly Temporal schedule', async () => {
  const id = randomInt(1000, 999_999);
  const projectKey = `CF${id % 10000}`;
  const path = `memory/conflict-topic-${id}.md`;

  const event1 = await insertProposalEvent({
    jiraKey: `${projectKey}-1`,
    scope: 'project',
    projectKey,
    targetPath: path,
    title: 'Conflict topic',
    lesson: 'Option A: cache build layers aggressively.',
  });
  await insertProposalEvent({
    jiraKey: `${projectKey}-2`,
    scope: 'project',
    projectKey,
    targetPath: path,
    title: 'Conflict topic',
    lesson: 'Option B: always disable build layer caching.',
  });

  const runRes = await api('/memory/consolidation/run', {
    method: 'POST',
    body: JSON.stringify({ triggerKind: 'weekly', projectKey }),
  });
  assert.equal(runRes.status, 200);
  assert.equal(runRes.body.conflicts.length, 1);
  const conflict = runRes.body.conflicts[0];
  assert.equal(conflict.status, 'open');
  assert.equal(conflict.conflictKind, 'proposal-vs-proposal');

  // Verify open conflict is listed and not yet active
  const listConflicts = await api(`/memory/consolidation/conflicts?status=open&projectKey=${projectKey}`);
  assert.equal(listConflicts.status, 200);
  assert.equal(listConflicts.body.conflicts.length, 1);

  // Resolve explicitly with accept-proposal
  const resolveRes = await api(`/memory/consolidation/conflicts/${conflict.conflictId}/resolve`, {
    method: 'POST',
    body: JSON.stringify({
      actor: 'erwin-owner',
      resolution: 'accept-proposal',
      winningProposalEventId: event1,
      note: 'Caching keeps CI under 3 minutes.',
    }),
  });
  assert.equal(resolveRes.status, 200);
  assert.equal(resolveRes.body.conflict.status, 'resolved');
  const resBatch = resolveRes.body.prBatch;
  assert.ok(resBatch);

  const prNum = 5600 + (id % 500);
  await seedGithubFixtureArtifact(prNum, resBatch.approvalArtifactPath, resBatch.approvalArtifactContent);
  const approveRes = await api(`/memory/consolidation/prs/${resBatch.batchId}/approve`, {
    method: 'POST',
    body: JSON.stringify({
      actor: 'erwin-owner',
      approvedBy: 'erwin-owner',
      approvedAt: '2026-12-15T12:00:00.000Z',
      pullRequest: {
        url: `https://github.com/35HaRRy/Project-Commander-Erwin/pull/${prNum}`,
        number: prNum,
      },
    }),
  });
  assert.equal(approveRes.status, 200);

  const effRes = await api(`/memory/effective/${projectKey}`);
  assert.equal(effRes.status, 200);
  assert.equal(effRes.body.effectiveEntries.some((e) => e.lesson === 'Option A: cache build layers aggressively.'), true);

  // Verify weekly Temporal schedule exists in Temporal
  const { stdout } = await execFileAsync('docker', [
    'compose', 'exec', '-T', 'temporal',
    'temporal', 'schedule', 'describe',
    '--schedule-id', 'pc-erwin-memory-consolidation-weekly',
    '--address', 'temporal:7233',
  ]);
  assert.match(stdout, /memoryConsolidationWeeklyWorkflow/);
});
