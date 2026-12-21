import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { RunIdentity } from './contracts';
import {
  githubApprovalVerifierFromEnv,
  githubPullRequestApprovalVerifier,
  type PullRequestApprovalVerifier,
} from './github-approval';
import { createGitHubScaffoldingClient } from './github-scaffolding';
import {
  buildConsolidationApprovalArtifact,
  buildEntryId,
  computeLessonHash,
  mergeManagedEntrySection,
  planConsolidation,
  renderConsolidationFiles,
  renderConsolidationPrBody,
  resolveEffectiveMemory,
  type ConflictResolutionKind,
  type ConsolidationTriggerKind,
  type MemoryEntryRecord,
  type PlannedConsolidationChange,
  type PlannedConsolidationConflict,
  type RenderedConsolidationFile,
  type ResolvedEffectiveMemory,
} from './memory-consolidation';
import {
  pgMemoryConsolidationStore,
  type ConsolidationConflictRecord,
  type ConsolidationPrBatchRecord,
  type ConsolidationRunRecord,
  type MemoryConsolidationStore,
  type ProposalConsolidationLinkInput,
  type RunMemoryContextPinRecord,
} from './memory-consolidation-store';
import { deriveProjectKey, type MemoryScope } from './retro-memory';
import { pgRetroMemoryStore, type RetroMemoryStore } from './retro-memory-store';

export const WEEKLY_MEMORY_CONSOLIDATION_SCHEDULE_ID = 'pc-erwin-memory-consolidation-weekly';

export interface ConsolidationPrSubmissionInput {
  batchId: string;
  triggerKind: ConsolidationTriggerKind;
  scope: MemoryScope;
  projectKey: string | null;
  repository: string;
  branchName: string;
  title: string;
  body: string;
  renderedFiles: RenderedConsolidationFile[];
  approvalArtifact: {
    path: string;
    content: string;
    approvalMarker: string;
  };
}

export interface ConsolidationPrSubmissionResult {
  prNumber: number | null;
  prUrl: string | null;
  prHeadSha: string | null;
}

export type ConsolidationPrSubmitter = (
  input: ConsolidationPrSubmissionInput,
) => Promise<ConsolidationPrSubmissionResult>;

export interface RunConsolidationInput {
  triggerKind: ConsolidationTriggerKind;
  scope?: MemoryScope;
  projectKey?: string;
  triggeredByJiraKey?: string;
  triggeredByRun?: number;
  scheduleId?: string;
}

export interface RunConsolidationResult {
  run: ConsolidationRunRecord;
  prBatches: ConsolidationPrBatchRecord[];
  conflicts: ConsolidationConflictRecord[];
  deduplicatedCount: number;
}

export interface ApproveConsolidationPrInput {
  actor: string;
  approvedBy: string;
  approvedAt: string;
  pullRequest: {
    url: string;
    number: number;
    headSha?: string;
  };
}

export interface ResolveConflictInput {
  actor: string;
  resolution: ConflictResolutionKind;
  winningProposalEventId?: string;
  customLesson?: string;
  note?: string;
}

export class ConsolidationApprovalError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 422) {
    super(message);
    this.name = 'ConsolidationApprovalError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class ConsolidationConflictResolutionError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'ConsolidationConflictResolutionError';
    this.statusCode = statusCode;
  }
}

export interface MemoryConsolidationActivityOptions {
  store?: MemoryConsolidationStore;
  retroStore?: RetroMemoryStore;
  approvalVerifier?: PullRequestApprovalVerifier;
  prSubmitter?: ConsolidationPrSubmitter;
  defaultRepository?: string;
  resolveRepository?: (scope: MemoryScope, projectKey: string | null) => Promise<string>;
}

export function githubConsolidationPrSubmitterFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ConsolidationPrSubmitter | undefined {
  const token = env.MEMORY_CONSOLIDATION_GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim();
  const apiUrl = env.MEMORY_CONSOLIDATION_GITHUB_API_URL?.trim() || env.GITHUB_API_URL?.trim();
  if (!token) return undefined;
  if (apiUrl && !apiUrl.startsWith('https://')) return undefined;
  return async (input) => {
    const client = createGitHubScaffoldingClient({
      repository: input.repository,
      token,
      apiUrl,
    });
    const base = await client.defaultBranch();
    await client.createBranch(input.branchName, base.sha);
    const filesByPath = new Map<string, RenderedConsolidationFile[]>();
    for (const file of input.renderedFiles) {
      const list = filesByPath.get(file.path) ?? [];
      list.push(file);
      filesByPath.set(file.path, list);
    }
    for (const [path, entries] of filesByPath.entries()) {
      let merged = await client.getFile(path, input.branchName);
      for (const entry of entries) {
        merged = mergeManagedEntrySection(merged, entry.entryId, entry.content);
      }
      await client.upsertFile(
        path,
        merged ?? '',
        input.branchName,
        `Consolidate ${entries[0].changeKind} ${path} (batch ${input.batchId.slice(0, 8)})`,
      );
    }
    await client.upsertFile(
      input.approvalArtifact.path,
      input.approvalArtifact.content,
      input.branchName,
      `Record memory consolidation approval artifact for batch ${input.batchId.slice(0, 8)}`,
    );
    const pr = await client.createPullRequest({
      title: input.title,
      body: input.body,
      branch: input.branchName,
      base: base.name,
    });
    return {
      prNumber: pr.number,
      prUrl: pr.url,
      prHeadSha: null,
    };
  };
}

export function createMemoryConsolidationActivities(
  pool: Pool | null,
  options: MemoryConsolidationActivityOptions = {},
) {
  if (!pool && !options.store) {
    throw new Error('createMemoryConsolidationActivities requires a PostgreSQL pool or an injected store.');
  }
  const store = options.store ?? pgMemoryConsolidationStore(pool!);
  const retroStore = options.retroStore ?? (pool ? pgRetroMemoryStore(pool) : undefined);
  const prSubmitter = options.prSubmitter ?? githubConsolidationPrSubmitterFromEnv();
  const defaultRepository = options.defaultRepository
    ?? process.env.MEMORY_CONSOLIDATION_GITHUB_REPOSITORY
    ?? process.env.AGENT_ASSIGNMENT_GITHUB_REPOSITORY
    ?? process.env.GITHUB_REPOSITORY
    ?? '35HaRRy/Project-Commander-Erwin';

  function approvalVerifierForRepository(repository: string): PullRequestApprovalVerifier {
    if (options.approvalVerifier) return options.approvalVerifier;
    const token = process.env.MEMORY_CONSOLIDATION_GITHUB_TOKEN
      ?? process.env.AGENT_ASSIGNMENT_GITHUB_TOKEN
      ?? process.env.GITHUB_TOKEN;
    const apiUrl = process.env.MEMORY_CONSOLIDATION_GITHUB_API_URL
      ?? process.env.AGENT_ASSIGNMENT_GITHUB_API_URL
      ?? process.env.GITHUB_API_URL;
    if (token || apiUrl) {
      return githubPullRequestApprovalVerifier({ apiUrl, token, repository });
    }
    return githubApprovalVerifierFromEnv();
  }

  async function resolveRepository(scope: MemoryScope, projectKey: string | null): Promise<string> {
    if (options.resolveRepository) return options.resolveRepository(scope, projectKey);
    if (scope === 'project' && projectKey && pool) {
      try {
        const { rows } = await pool.query<{ repository: string }>(
          `SELECT repository FROM project_lifecycle WHERE project_key = $1 LIMIT 1`,
          [projectKey],
        );
        if (rows[0]?.repository) return rows[0].repository;
      } catch {
        // Fallback when project_lifecycle is not populated in unit/minimal setups
      }
    }
    return defaultRepository;
  }

  async function submitPrBatch(params: {
    consolidationRunId: string;
    triggerKind: ConsolidationTriggerKind;
    scope: MemoryScope;
    projectKey: string | null;
    changes: PlannedConsolidationChange[];
    conflicts: {
      conflictId: string;
      planned: PlannedConsolidationConflict;
    }[];
    deduplicatedCount: number;
  }): Promise<ConsolidationPrBatchRecord> {
    const batchId = randomUUID();
    const repository = await resolveRepository(params.scope, params.projectKey);
    const shortId = batchId.slice(0, 8);
    const scopeSlug = params.scope === 'project' && params.projectKey
      ? params.projectKey.toLowerCase()
      : 'global';
    const branchName = `erwin/memory-consolidation-${scopeSlug}-${shortId}`;
    const conflictIds = params.conflicts.map((item) => item.conflictId);
    const approvalArtifact = buildConsolidationApprovalArtifact({
      batchId,
      scope: params.scope,
      projectKey: params.projectKey,
      changes: params.changes,
      conflictIds,
    });
    const renderedFiles = renderConsolidationFiles(params.changes);
    const title = params.scope === 'project'
      ? `Consolidate ${params.projectKey} memory, rules, and skills (${params.triggerKind})`
      : `Consolidate global memory, rules, and skills (${params.triggerKind})`;
    const body = renderConsolidationPrBody({
      batchId,
      triggerKind: params.triggerKind,
      scope: params.scope,
      projectKey: params.projectKey,
      changes: params.changes,
      conflicts: params.conflicts.map((item) => ({
        conflictId: item.conflictId,
        conflictKind: item.planned.conflictKind,
        changeKind: item.planned.changeKind,
        topicKey: item.planned.topicKey,
        targetPath: item.planned.targetPath,
        existingLesson: item.planned.existingLesson,
        competingProposals: item.planned.competingProposals,
      })),
      deduplicatedCount: params.deduplicatedCount,
      approvalMarker: approvalArtifact.approvalMarker,
    });

    const submission = prSubmitter
      ? await prSubmitter({
        batchId,
        triggerKind: params.triggerKind,
        scope: params.scope,
        projectKey: params.projectKey,
        repository,
        branchName,
        title,
        body,
        renderedFiles,
        approvalArtifact,
      })
      : { prNumber: null, prUrl: null, prHeadSha: null };

    return store.createPrBatch({
      batchId,
      consolidationRunId: params.consolidationRunId,
      scope: params.scope,
      projectKey: params.projectKey,
      repository,
      branchName,
      title,
      body,
      prNumber: submission.prNumber,
      prUrl: submission.prUrl,
      prHeadSha: submission.prHeadSha,
      approvalMarker: approvalArtifact.approvalMarker,
      approvalArtifactPath: approvalArtifact.path,
      approvalArtifactContent: approvalArtifact.content,
      changes: params.changes,
      renderedFiles,
      conflictIds,
    });
  }

  async function runConsolidation(input: RunConsolidationInput): Promise<RunConsolidationResult> {
    return store.withSerialLock(async () => {
      const run = await store.beginConsolidationRun({
        triggerKind: input.triggerKind,
        scopeFilter: input.scope ?? null,
        projectKey: input.projectKey ?? null,
        triggeredByJiraKey: input.triggeredByJiraKey ?? null,
        triggeredByRun: input.triggeredByRun ?? null,
        scheduleId: input.scheduleId ?? null,
      });

      try {
        const pendingProposals = await store.listUnconsolidatedProposals(
          { scope: input.scope, projectKey: input.projectKey },
          retroStore,
        );
        const activeEntries = await store.listActiveEntries({
          scope: input.scope,
          projectKey: input.projectKey,
        });
        const plan = planConsolidation(pendingProposals, activeEntries);

        const groupKeys = new Set<string>();
        const changesByScope = new Map<string, PlannedConsolidationChange[]>();
        const conflictsByScope = new Map<string, { conflictId: string; planned: PlannedConsolidationConflict }[]>();

        for (const change of plan.changes) {
          const key = `${change.scope}|${change.projectKey ?? ''}`;
          groupKeys.add(key);
          const list = changesByScope.get(key) ?? [];
          list.push(change);
          changesByScope.set(key, list);
        }
        for (const conflict of plan.conflicts) {
          const key = `${conflict.scope}|${conflict.projectKey ?? ''}`;
          groupKeys.add(key);
          const list = conflictsByScope.get(key) ?? [];
          list.push({ conflictId: randomUUID(), planned: conflict });
          conflictsByScope.set(key, list);
        }

        const createdBatches: ConsolidationPrBatchRecord[] = [];
        const createdConflicts: ConsolidationConflictRecord[] = [];
        const linksToRecord: ProposalConsolidationLinkInput[] = [];

        for (const dedup of plan.deduplicatedLinks) {
          linksToRecord.push({
            proposalEventId: dedup.proposalEventId,
            consolidationRunId: run.consolidationRunId,
            disposition: dedup.disposition,
            existingEntryId: dedup.existingEntryId,
          });
        }

        for (const key of [...groupKeys].sort()) {
          const [scopePart, projectKeyPart] = key.split('|');
          const scope = scopePart as MemoryScope;
          const projectKey = projectKeyPart || null;
          const scopeChanges = changesByScope.get(key) ?? [];
          const scopeConflicts = conflictsByScope.get(key) ?? [];

          const batch = await submitPrBatch({
            consolidationRunId: run.consolidationRunId,
            triggerKind: input.triggerKind,
            scope,
            projectKey,
            changes: scopeChanges,
            conflicts: scopeConflicts,
            deduplicatedCount: plan.deduplicatedLinks.length,
          });
          createdBatches.push(batch);

          for (const change of scopeChanges) {
            const representativeId = change.sourceProposalEventIds[0];
            if (representativeId) {
              linksToRecord.push({
                proposalEventId: representativeId,
                consolidationRunId: run.consolidationRunId,
                disposition: 'batched',
                prBatchId: batch.batchId,
                existingEntryId: change.existingEntryId,
              });
            }
          }

          for (const item of scopeConflicts) {
            const conflictRecord = await store.createConflict({
              conflictId: item.conflictId,
              consolidationRunId: run.consolidationRunId,
              scope: item.planned.scope,
              projectKey: item.planned.projectKey,
              changeKind: item.planned.changeKind,
              memoryType: item.planned.memoryType,
              topicKey: item.planned.topicKey,
              targetPath: item.planned.targetPath,
              conflictKind: item.planned.conflictKind,
              existingEntryId: item.planned.existingEntryId,
              existingRevisionId: item.planned.existingRevisionId,
              existingLesson: item.planned.existingLesson,
              competingProposals: item.planned.competingProposals,
              prBatchId: batch.batchId,
            });
            createdConflicts.push(conflictRecord);

            for (const eventId of item.planned.sourceProposalEventIds) {
              linksToRecord.push({
                proposalEventId: eventId,
                consolidationRunId: run.consolidationRunId,
                disposition: 'conflicted',
                prBatchId: batch.batchId,
                conflictId: conflictRecord.conflictId,
                existingEntryId: item.planned.existingEntryId,
              });
            }
          }
        }

        await store.recordProposalLinks(linksToRecord);

        const completedRun = await store.completeConsolidationRun(run.consolidationRunId, {
          proposalsInspected: pendingProposals.length,
          deduplicatedCount: plan.deduplicatedLinks.length,
          prBatchCount: createdBatches.length,
          conflictCount: createdConflicts.length,
          detail: `Inspected ${pendingProposals.length} proposal(s): ${plan.deduplicatedLinks.length} deduplicated, ${createdBatches.length} PR batch(es), ${createdConflicts.length} conflict(s).`,
        });

        return {
          run: completedRun,
          prBatches: createdBatches,
          conflicts: createdConflicts,
          deduplicatedCount: plan.deduplicatedLinks.length,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await store.failConsolidationRun(run.consolidationRunId, message);
        throw error;
      }
    });
  }

  async function consolidateMemoryOnTaskClose(
    identity: RunIdentity,
    opts?: { projectKey?: string },
  ): Promise<RunConsolidationResult> {
    const projectKey = opts?.projectKey ?? deriveProjectKey(identity.jiraKey);
    return runConsolidation({
      triggerKind: 'task-close',
      projectKey,
      triggeredByJiraKey: identity.jiraKey,
      triggeredByRun: identity.run,
    });
  }

  async function consolidateMemoryWeekly(
    input: { scheduleId?: string } = {},
  ): Promise<RunConsolidationResult> {
    return runConsolidation({
      triggerKind: 'weekly',
      scheduleId: input.scheduleId ?? WEEKLY_MEMORY_CONSOLIDATION_SCHEDULE_ID,
    });
  }

  async function approvePrBatch(
    batchId: string,
    input: ApproveConsolidationPrInput,
  ): Promise<{ batch: ConsolidationPrBatchRecord; activatedEntries: MemoryEntryRecord[] }> {
    const batch = await store.readPrBatch(batchId);
    if (!batch) {
      throw new ConsolidationApprovalError('batch-not-found', `Consolidation PR batch ${batchId} was not found.`, 404);
    }
    if (batch.status !== 'pending-approval') {
      throw new ConsolidationApprovalError('batch-not-pending', `Consolidation PR batch ${batchId} is already ${batch.status}.`, 409);
    }
    if (batch.prUrl && batch.prUrl !== input.pullRequest.url) {
      throw new ConsolidationApprovalError('pull-request-mismatch', 'Submitted pull request URL does not match the consolidation PR batch.', 409);
    }
    if (batch.prNumber !== null && batch.prNumber !== input.pullRequest.number) {
      throw new ConsolidationApprovalError('pull-request-mismatch', 'Submitted pull request number does not match the consolidation PR batch.', 409);
    }

    const verification = await approvalVerifierForRepository(batch.repository).verify({
      pullRequest: {
        url: input.pullRequest.url,
        number: input.pullRequest.number,
      },
      approvedBy: input.approvedBy,
      approvedAt: input.approvedAt,
      requiredApprovalArtifact: {
        path: batch.approvalArtifactPath,
        content: batch.approvalArtifactContent,
        approvalMarker: batch.approvalMarker,
      },
    });
    if (verification.status !== 'verified') {
      throw new ConsolidationApprovalError(verification.code, verification.detail, 422);
    }

    return store.approvePrBatchAndActivate(batchId, {
      approvedBy: input.approvedBy,
      approvedAt: input.approvedAt,
      prNumber: input.pullRequest.number,
      prUrl: input.pullRequest.url,
      prHeadSha: verification.evidence.headSha,
      approvalEvidence: verification.evidence,
    });
  }

  async function rejectPrBatch(
    batchId: string,
    input: { actor: string; reason: string },
  ): Promise<ConsolidationPrBatchRecord> {
    const batch = await store.readPrBatch(batchId);
    if (!batch) {
      throw new ConsolidationApprovalError('batch-not-found', `Consolidation PR batch ${batchId} was not found.`, 404);
    }
    if (batch.status !== 'pending-approval') {
      throw new ConsolidationApprovalError('batch-not-pending', `Consolidation PR batch ${batchId} is already ${batch.status}.`, 409);
    }
    return store.rejectPrBatch(batchId, {
      rejectedBy: input.actor,
      rejectedAt: new Date().toISOString(),
      reason: input.reason,
    });
  }

  async function resolveConflict(
    conflictId: string,
    input: ResolveConflictInput,
  ): Promise<{ conflict: ConsolidationConflictRecord; prBatch: ConsolidationPrBatchRecord | null }> {
    return store.withSerialLock(async () => {
      const conflict = await store.readConflict(conflictId);
      if (!conflict) {
        throw new ConsolidationConflictResolutionError(`Conflict ${conflictId} was not found.`, 404);
      }
      if (conflict.status !== 'open') {
        throw new ConsolidationConflictResolutionError(`Conflict ${conflictId} is already resolved.`, 409);
      }

      const note = input.note?.trim() || `Resolved as ${input.resolution} by ${input.actor}`;
      const resolvedAt = new Date().toISOString();
      let resolutionBatch: ConsolidationPrBatchRecord | null = null;
      let winningEventId: string | null = null;
      let customLesson: string | null = null;

      if (input.resolution === 'accept-proposal' || input.resolution === 'merge-custom') {
        let title: string;
        let lesson: string;
        let evidence = conflict.competingProposals.flatMap((item) => item.evidence);
        let sourceIds = conflict.competingProposals.map((item) => item.eventId);

        if (input.resolution === 'accept-proposal') {
          if (!input.winningProposalEventId) {
            throw new ConsolidationConflictResolutionError('winningProposalEventId is required when resolution is accept-proposal.');
          }
          const winner = conflict.competingProposals.find((item) => item.eventId === input.winningProposalEventId);
          if (!winner) {
            throw new ConsolidationConflictResolutionError('winningProposalEventId must match one of the competing proposals in this conflict.');
          }
          winningEventId = winner.eventId;
          title = winner.title;
          lesson = winner.lesson.trim();
          evidence = winner.evidence;
          sourceIds = [winner.eventId];
        } else {
          if (!input.customLesson?.trim()) {
            throw new ConsolidationConflictResolutionError('customLesson is required when resolution is merge-custom.');
          }
          customLesson = input.customLesson.trim();
          title = conflict.competingProposals[0]?.title ?? conflict.topicKey;
          lesson = customLesson;
        }

        const entryId = conflict.existingEntryId
          ?? buildEntryId(conflict.scope, conflict.projectKey, conflict.changeKind, conflict.topicKey);
        const currentEntry = await store.readEntry(entryId);
        const change: PlannedConsolidationChange = {
          action: currentEntry ? 'update' : 'create',
          entryId,
          existingEntryId: currentEntry?.entryId ?? null,
          existingRevisionId: currentEntry?.currentRevisionId ?? null,
          scope: conflict.scope,
          projectKey: conflict.projectKey,
          changeKind: conflict.changeKind,
          memoryType: conflict.memoryType,
          topicKey: conflict.topicKey,
          targetPath: conflict.targetPath,
          title,
          lesson,
          lessonHash: computeLessonHash(lesson),
          evidence: [
            ...evidence,
            {
              source: 'human-conflict-resolution',
              ref: `conflict:${conflict.conflictId}`,
              summary: note,
              observedAt: resolvedAt,
            },
          ],
          sourceProposalEventIds: sourceIds,
          invalidatesEntryId: null,
        };

        resolutionBatch = await submitPrBatch({
          consolidationRunId: conflict.consolidationRunId,
          triggerKind: 'task-close',
          scope: conflict.scope,
          projectKey: conflict.projectKey,
          changes: [change],
          conflicts: [],
          deduplicatedCount: 0,
        });
      }

      const updatedConflict = await store.markConflictResolved(conflictId, {
        resolution: input.resolution,
        winningProposalEventId: winningEventId,
        customLesson,
        resolutionNote: note,
        resolvedBy: input.actor,
        resolvedAt,
        resolutionPrBatchId: resolutionBatch?.batchId ?? null,
      });

      return { conflict: updatedConflict, prBatch: resolutionBatch };
    });
  }

  async function readEffectiveMemory(projectKey: string): Promise<ResolvedEffectiveMemory> {
    const activeEntries = await store.listActiveEntries({ projectKey });
    return resolveEffectiveMemory(projectKey, activeEntries);
  }

  async function pinRunMemoryContext(
    identity: RunIdentity,
    projectKey?: string,
  ): Promise<RunMemoryContextPinRecord> {
    const resolvedProjectKey = projectKey ?? deriveProjectKey(identity.jiraKey);
    const existing = await store.readRunMemoryContextPin(identity);
    if (existing) return existing;
    const effective = await readEffectiveMemory(resolvedProjectKey);
    return store.pinRunMemoryContext(identity, effective);
  }

  async function readRunMemoryContextPin(run: { jiraKey: string; run: number }): Promise<RunMemoryContextPinRecord | null> {
    return store.readRunMemoryContextPin(run);
  }

  return {
    runConsolidation,
    consolidateMemoryOnTaskClose,
    consolidateMemoryWeekly,
    approvePrBatch,
    rejectPrBatch,
    resolveConflict,
    readEffectiveMemory,
    pinRunMemoryContext,
    readRunMemoryContextPin,
  };
}
