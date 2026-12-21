import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { RunIdentity, RunKey } from './contracts';
import type {
  CompetingProposalSummary,
  ConflictResolutionKind,
  ConsolidationChangeKind,
  ConsolidationConflictKind,
  ConsolidationTriggerKind,
  EffectiveMemoryEntry,
  MemoryEntryRecord,
  MemoryEntryRevisionRecord,
  OverriddenGlobalMemoryEntry,
  PlannedConsolidationChange,
  RenderedConsolidationFile,
  ResolvedEffectiveMemory,
} from './memory-consolidation';
import type {
  MemoryProposalEvent,
  MemoryScope,
  MemoryType,
  ProposalEvidenceItem,
} from './retro-memory';
import type { PullRequestApprovalVerificationEvidence } from './github-approval';
import type { RetroMemoryStore } from './retro-memory-store';

export interface ConsolidationRunRecord {
  consolidationRunId: string;
  serialSequence: number;
  triggerKind: ConsolidationTriggerKind;
  scopeFilter: MemoryScope | null;
  projectKey: string | null;
  triggeredByJiraKey: string | null;
  triggeredByRun: number | null;
  scheduleId: string | null;
  status: 'running' | 'completed' | 'failed';
  proposalsInspected: number;
  deduplicatedCount: number;
  prBatchCount: number;
  conflictCount: number;
  detail: string;
  lastError: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface ConsolidationPrBatchRecord {
  batchId: string;
  consolidationRunId: string;
  scope: MemoryScope;
  projectKey: string | null;
  repository: string;
  branchName: string;
  title: string;
  body: string;
  status: 'pending-approval' | 'approved' | 'rejected';
  prNumber: number | null;
  prUrl: string | null;
  prHeadSha: string | null;
  approvalMarker: string;
  approvalArtifactPath: string;
  approvalArtifactContent: string;
  changes: PlannedConsolidationChange[];
  renderedFiles: RenderedConsolidationFile[];
  conflictIds: string[];
  approvedBy: string | null;
  approvedAt: string | null;
  approvalEvidence: PullRequestApprovalVerificationEvidence | null;
  rejectedBy: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConsolidationConflictRecord {
  conflictId: string;
  consolidationRunId: string;
  scope: MemoryScope;
  projectKey: string | null;
  changeKind: ConsolidationChangeKind;
  memoryType: MemoryType;
  topicKey: string;
  targetPath: string;
  conflictKind: ConsolidationConflictKind;
  status: 'open' | 'resolved';
  existingEntryId: string | null;
  existingRevisionId: string | null;
  existingLesson: string | null;
  competingProposals: CompetingProposalSummary[];
  prBatchId: string | null;
  resolution: ConflictResolutionKind | null;
  winningProposalEventId: string | null;
  customLesson: string | null;
  resolutionNote: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolutionPrBatchId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProposalConsolidationLinkInput {
  proposalEventId: string;
  consolidationRunId: string;
  disposition: 'batched' | 'deduplicated' | 'deduplicated-active' | 'conflicted';
  prBatchId?: string | null;
  conflictId?: string | null;
  existingEntryId?: string | null;
}

export interface RunMemoryContextPinRecord {
  jiraKey: string;
  run: number;
  projectKey: string;
  workflowId: string;
  executionId: string;
  snapshotSha256: string;
  effectiveEntries: EffectiveMemoryEntry[];
  overriddenGlobalEntries: OverriddenGlobalMemoryEntry[];
  pinnedAt: string;
}

export interface BeginConsolidationRunInput {
  triggerKind: ConsolidationTriggerKind;
  scopeFilter?: MemoryScope | null;
  projectKey?: string | null;
  triggeredByJiraKey?: string | null;
  triggeredByRun?: number | null;
  scheduleId?: string | null;
}

export interface CreatePrBatchInput {
  batchId: string;
  consolidationRunId: string;
  scope: MemoryScope;
  projectKey: string | null;
  repository: string;
  branchName: string;
  title: string;
  body: string;
  prNumber: number | null;
  prUrl: string | null;
  prHeadSha: string | null;
  approvalMarker: string;
  approvalArtifactPath: string;
  approvalArtifactContent: string;
  changes: PlannedConsolidationChange[];
  renderedFiles: RenderedConsolidationFile[];
  conflictIds: string[];
}

export interface CreateConflictInput {
  conflictId: string;
  consolidationRunId: string;
  scope: MemoryScope;
  projectKey: string | null;
  changeKind: ConsolidationChangeKind;
  memoryType: MemoryType;
  topicKey: string;
  targetPath: string;
  conflictKind: ConsolidationConflictKind;
  existingEntryId: string | null;
  existingRevisionId: string | null;
  existingLesson: string | null;
  competingProposals: CompetingProposalSummary[];
  prBatchId: string | null;
}

export interface ApprovePrBatchInput {
  approvedBy: string;
  approvedAt: string;
  prNumber: number;
  prUrl: string;
  prHeadSha: string | null;
  approvalEvidence: PullRequestApprovalVerificationEvidence;
}

export interface ResolveConflictRecordInput {
  resolution: ConflictResolutionKind;
  winningProposalEventId: string | null;
  customLesson: string | null;
  resolutionNote: string;
  resolvedBy: string;
  resolvedAt: string;
  resolutionPrBatchId: string | null;
}

export interface MemoryConsolidationStore {
  withSerialLock<T>(fn: () => Promise<T>): Promise<T>;
  beginConsolidationRun(input: BeginConsolidationRunInput): Promise<ConsolidationRunRecord>;
  completeConsolidationRun(
    runId: string,
    summary: {
      proposalsInspected: number;
      deduplicatedCount: number;
      prBatchCount: number;
      conflictCount: number;
      detail: string;
    },
  ): Promise<ConsolidationRunRecord>;
  failConsolidationRun(runId: string, errorMessage: string): Promise<ConsolidationRunRecord>;
  readConsolidationRun(runId: string): Promise<ConsolidationRunRecord | null>;
  listConsolidationRuns(limit?: number): Promise<ConsolidationRunRecord[]>;
  listUnconsolidatedProposals(
    filter: { scope?: MemoryScope; projectKey?: string },
    retroStore?: RetroMemoryStore,
  ): Promise<MemoryProposalEvent[]>;
  recordProposalLinks(links: readonly ProposalConsolidationLinkInput[]): Promise<void>;
  listActiveEntries(filter?: { scope?: MemoryScope; projectKey?: string }): Promise<MemoryEntryRecord[]>;
  readEntry(entryId: string): Promise<MemoryEntryRecord | null>;
  listEntryRevisions(entryId: string): Promise<MemoryEntryRevisionRecord[]>;
  createPrBatch(input: CreatePrBatchInput): Promise<ConsolidationPrBatchRecord>;
  readPrBatch(batchId: string): Promise<ConsolidationPrBatchRecord | null>;
  listPrBatches(filter?: {
    status?: ConsolidationPrBatchRecord['status'];
    scope?: MemoryScope;
    projectKey?: string;
  }): Promise<ConsolidationPrBatchRecord[]>;
  approvePrBatchAndActivate(
    batchId: string,
    approval: ApprovePrBatchInput,
  ): Promise<{ batch: ConsolidationPrBatchRecord; activatedEntries: MemoryEntryRecord[] }>;
  rejectPrBatch(
    batchId: string,
    rejection: { rejectedBy: string; rejectedAt: string; reason: string },
  ): Promise<ConsolidationPrBatchRecord>;
  createConflict(input: CreateConflictInput): Promise<ConsolidationConflictRecord>;
  readConflict(conflictId: string): Promise<ConsolidationConflictRecord | null>;
  listConflicts(filter?: {
    status?: 'open' | 'resolved';
    scope?: MemoryScope;
    projectKey?: string;
  }): Promise<ConsolidationConflictRecord[]>;
  markConflictResolved(
    conflictId: string,
    input: ResolveConflictRecordInput,
  ): Promise<ConsolidationConflictRecord>;
  pinRunMemoryContext(
    identity: RunIdentity,
    resolved: ResolvedEffectiveMemory,
  ): Promise<RunMemoryContextPinRecord>;
  readRunMemoryContextPin(run: RunKey): Promise<RunMemoryContextPinRecord | null>;
}

const CONSOLIDATION_ADVISORY_LOCK_KEY_1 = 410041;
const CONSOLIDATION_ADVISORY_LOCK_KEY_2 = 1;

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function nullableIso(value: Date | string | null | undefined): string | null {
  return value ? iso(value) : null;
}

function parseArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function runFromRow(row: Record<string, unknown>): ConsolidationRunRecord {
  return {
    consolidationRunId: String(row.consolidation_run_id),
    serialSequence: Number(row.serial_sequence),
    triggerKind: row.trigger_kind as ConsolidationTriggerKind,
    scopeFilter: (row.scope_filter as MemoryScope | null) ?? null,
    projectKey: (row.project_key as string | null) ?? null,
    triggeredByJiraKey: (row.triggered_by_jira_key as string | null) ?? null,
    triggeredByRun: row.triggered_by_run === null || row.triggered_by_run === undefined ? null : Number(row.triggered_by_run),
    scheduleId: (row.schedule_id as string | null) ?? null,
    status: row.status as ConsolidationRunRecord['status'],
    proposalsInspected: Number(row.proposals_inspected),
    deduplicatedCount: Number(row.deduplicated_count),
    prBatchCount: Number(row.pr_batch_count),
    conflictCount: Number(row.conflict_count),
    detail: String(row.detail),
    lastError: (row.last_error as string | null) ?? null,
    startedAt: iso(row.started_at as Date | string),
    finishedAt: nullableIso(row.finished_at as Date | string | null),
  };
}

function entryFromRow(row: Record<string, unknown>): MemoryEntryRecord {
  return {
    entryId: String(row.entry_id),
    scope: row.scope as MemoryScope,
    projectKey: (row.project_key as string | null) ?? null,
    changeKind: row.change_kind as ConsolidationChangeKind,
    memoryType: row.memory_type as MemoryType,
    topicKey: String(row.topic_key),
    targetPath: String(row.target_path),
    status: row.status as MemoryEntryRecord['status'],
    currentVersion: Number(row.current_version),
    currentRevisionId: String(row.current_revision_id),
    title: String(row.title),
    lesson: String(row.lesson),
    lessonHash: String(row.lesson_hash),
    evidence: parseArray<ProposalEvidenceItem>(row.evidence),
    createdAt: iso(row.created_at as Date | string),
    updatedAt: iso(row.updated_at as Date | string),
  };
}

function revisionFromRow(row: Record<string, unknown>): MemoryEntryRevisionRecord {
  return {
    revisionId: String(row.revision_id),
    entryId: String(row.entry_id),
    version: Number(row.version),
    action: row.action as MemoryEntryRevisionRecord['action'],
    scope: row.scope as MemoryScope,
    projectKey: (row.project_key as string | null) ?? null,
    changeKind: row.change_kind as ConsolidationChangeKind,
    memoryType: row.memory_type as MemoryType,
    topicKey: String(row.topic_key),
    targetPath: String(row.target_path),
    title: String(row.title),
    lesson: String(row.lesson),
    lessonHash: String(row.lesson_hash),
    evidence: parseArray<ProposalEvidenceItem>(row.evidence),
    sourceProposalEventIds: parseArray<string>(row.source_proposal_event_ids),
    supersedesRevisionId: (row.supersedes_revision_id as string | null) ?? null,
    invalidatesEntryId: (row.invalidates_entry_id as string | null) ?? null,
    consolidationRunId: (row.consolidation_run_id as string | null) ?? null,
    prBatchId: (row.pr_batch_id as string | null) ?? null,
    prUrl: (row.pr_url as string | null) ?? null,
    approvedBy: String(row.approved_by),
    approvedAt: iso(row.approved_at as Date | string),
    recordedAt: iso(row.recorded_at as Date | string),
  };
}

function prBatchFromRow(row: Record<string, unknown>): ConsolidationPrBatchRecord {
  return {
    batchId: String(row.batch_id),
    consolidationRunId: String(row.consolidation_run_id),
    scope: row.scope as MemoryScope,
    projectKey: (row.project_key as string | null) ?? null,
    repository: String(row.repository),
    branchName: String(row.branch_name),
    title: String(row.title),
    body: String(row.body),
    status: row.status as ConsolidationPrBatchRecord['status'],
    prNumber: row.pr_number === null || row.pr_number === undefined ? null : Number(row.pr_number),
    prUrl: (row.pr_url as string | null) ?? null,
    prHeadSha: (row.pr_head_sha as string | null) ?? null,
    approvalMarker: String(row.approval_marker),
    approvalArtifactPath: String(row.approval_artifact_path),
    approvalArtifactContent: String(row.approval_artifact_content),
    changes: parseArray<PlannedConsolidationChange>(row.changes),
    renderedFiles: parseArray<RenderedConsolidationFile>(row.rendered_files),
    conflictIds: parseArray<string>(row.conflict_ids),
    approvedBy: (row.approved_by as string | null) ?? null,
    approvedAt: nullableIso(row.approved_at as Date | string | null),
    approvalEvidence: (row.approval_evidence as PullRequestApprovalVerificationEvidence | null) ?? null,
    rejectedBy: (row.rejected_by as string | null) ?? null,
    rejectedAt: nullableIso(row.rejected_at as Date | string | null),
    rejectionReason: (row.rejection_reason as string | null) ?? null,
    createdAt: iso(row.created_at as Date | string),
    updatedAt: iso(row.updated_at as Date | string),
  };
}

function conflictFromRow(row: Record<string, unknown>): ConsolidationConflictRecord {
  return {
    conflictId: String(row.conflict_id),
    consolidationRunId: String(row.consolidation_run_id),
    scope: row.scope as MemoryScope,
    projectKey: (row.project_key as string | null) ?? null,
    changeKind: row.change_kind as ConsolidationChangeKind,
    memoryType: row.memory_type as MemoryType,
    topicKey: String(row.topic_key),
    targetPath: String(row.target_path),
    conflictKind: row.conflict_kind as ConsolidationConflictKind,
    status: row.status as 'open' | 'resolved',
    existingEntryId: (row.existing_entry_id as string | null) ?? null,
    existingRevisionId: (row.existing_revision_id as string | null) ?? null,
    existingLesson: (row.existing_lesson as string | null) ?? null,
    competingProposals: parseArray<CompetingProposalSummary>(row.competing_proposals),
    prBatchId: (row.pr_batch_id as string | null) ?? null,
    resolution: (row.resolution as ConflictResolutionKind | null) ?? null,
    winningProposalEventId: (row.winning_proposal_event_id as string | null) ?? null,
    customLesson: (row.custom_lesson as string | null) ?? null,
    resolutionNote: (row.resolution_note as string | null) ?? null,
    resolvedBy: (row.resolved_by as string | null) ?? null,
    resolvedAt: nullableIso(row.resolved_at as Date | string | null),
    resolutionPrBatchId: (row.resolution_pr_batch_id as string | null) ?? null,
    createdAt: iso(row.created_at as Date | string),
    updatedAt: iso(row.updated_at as Date | string),
  };
}

function pinFromRow(row: Record<string, unknown>): RunMemoryContextPinRecord {
  return {
    jiraKey: String(row.jira_key),
    run: Number(row.run),
    projectKey: String(row.project_key),
    workflowId: String(row.workflow_id),
    executionId: String(row.execution_id),
    snapshotSha256: String(row.snapshot_sha256),
    effectiveEntries: parseArray<EffectiveMemoryEntry>(row.effective_entries),
    overriddenGlobalEntries: parseArray<OverriddenGlobalMemoryEntry>(row.overridden_global_entries),
    pinnedAt: iso(row.pinned_at as Date | string),
  };
}

function proposalFromRow(row: Record<string, unknown>): MemoryProposalEvent {
  return {
    eventId: String(row.event_id),
    jiraKey: String(row.jira_key),
    run: Number(row.run),
    workflowId: String(row.workflow_id),
    executionId: String(row.execution_id),
    proposalFingerprint: String(row.proposal_fingerprint),
    proposalKind: row.proposal_kind as MemoryProposalEvent['proposalKind'],
    memoryType: row.memory_type as MemoryType,
    scope: row.scope as MemoryScope,
    projectKey: (row.project_key as string | null) ?? null,
    targetPath: String(row.target_path),
    category: row.category as MemoryProposalEvent['category'],
    title: String(row.title),
    lesson: String(row.lesson),
    evidence: parseArray<ProposalEvidenceItem>(row.evidence),
    sourceKind: row.source_kind as MemoryProposalEvent['sourceKind'],
    invalidatesEntryId: (row.invalidates_entry_id as string | null) ?? null,
    writtenBy: 'code',
    occurredAt: iso(row.occurred_at as Date | string),
  };
}

export class ConsolidationStaleBaseError extends Error {
  readonly code = 'stale-base-revision';
  readonly statusCode = 409;

  constructor(message: string) {
    super(message);
    this.name = 'ConsolidationStaleBaseError';
  }
}

async function activateChangeInTx(
  client: PoolClient,
  batch: ConsolidationPrBatchRecord,
  change: PlannedConsolidationChange,
  approval: ApprovePrBatchInput,
): Promise<MemoryEntryRecord> {
  const { rows: existingRows } = await client.query<Record<string, unknown>>(
    `SELECT * FROM memory_entries WHERE entry_id = $1 FOR UPDATE`,
    [change.entryId],
  );
  const existing = existingRows[0] ? entryFromRow(existingRows[0]) : null;
  if (change.existingRevisionId) {
    if (!existing || existing.currentRevisionId !== change.existingRevisionId) {
      throw new ConsolidationStaleBaseError(
        `Memory entry ${change.entryId} changed since batch ${batch.batchId} was planned (expected revision ${change.existingRevisionId}, found ${existing?.currentRevisionId ?? 'none'}).`,
      );
    }
  } else if (existing) {
    throw new ConsolidationStaleBaseError(
      `Memory entry ${change.entryId} was already created while batch ${batch.batchId} was pending approval.`,
    );
  }
  const nextVersion = existing ? existing.currentVersion + 1 : 1;
  const revisionId = randomUUID();
  const revisionAction: MemoryEntryRevisionRecord['action'] = change.action === 'invalidate'
    ? 'invalidated'
    : (existing ? 'updated' : 'created');

  let entryRow: Record<string, unknown>;
  if (!existing) {
    const inserted = await client.query<Record<string, unknown>>(
      `INSERT INTO memory_entries (
        entry_id, scope, project_key, change_kind, memory_type, topic_key, target_path,
        status, current_version, current_revision_id, title, lesson, lesson_hash, evidence
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,'active',$8,$9,$10,$11,$12,$13::jsonb)
      RETURNING *`,
      [
        change.entryId,
        change.scope,
        change.projectKey,
        change.changeKind,
        change.memoryType,
        change.topicKey,
        change.targetPath,
        nextVersion,
        revisionId,
        change.title,
        change.lesson,
        change.lessonHash,
        JSON.stringify(change.evidence),
      ],
    );
    entryRow = inserted.rows[0];
  } else {
    const updated = await client.query<Record<string, unknown>>(
      `UPDATE memory_entries
       SET status = 'active',
           current_version = $2,
           current_revision_id = $3,
           target_path = $4,
           title = $5,
           lesson = $6,
           lesson_hash = $7,
           evidence = $8::jsonb,
           updated_at = clock_timestamp()
       WHERE entry_id = $1
       RETURNING *`,
      [
        change.entryId,
        nextVersion,
        revisionId,
        change.targetPath,
        change.title,
        change.lesson,
        change.lessonHash,
        JSON.stringify(change.evidence),
      ],
    );
    entryRow = updated.rows[0];
  }

  await client.query(
    `INSERT INTO memory_entry_revisions (
      revision_id, entry_id, version, action, scope, project_key, change_kind, memory_type,
      topic_key, target_path, title, lesson, lesson_hash, evidence,
      source_proposal_event_ids, supersedes_revision_id, invalidates_entry_id,
      consolidation_run_id, pr_batch_id, pr_url, approved_by, approved_at
    ) VALUES (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16,$17,$18,$19,$20,$21,$22
    )`,
    [
      revisionId,
      change.entryId,
      nextVersion,
      revisionAction,
      change.scope,
      change.projectKey,
      change.changeKind,
      change.memoryType,
      change.topicKey,
      change.targetPath,
      change.title,
      change.lesson,
      change.lessonHash,
      JSON.stringify(change.evidence),
      JSON.stringify(change.sourceProposalEventIds),
      existing?.currentRevisionId ?? null,
      change.invalidatesEntryId,
      batch.consolidationRunId,
      batch.batchId,
      approval.prUrl,
      approval.approvedBy,
      approval.approvedAt,
    ],
  );

  return entryFromRow(entryRow);
}

export function pgMemoryConsolidationStore(pool: Pool): MemoryConsolidationStore {
  let processLockChain: Promise<unknown> = Promise.resolve();

  return {
    async withSerialLock<T>(fn: () => Promise<T>): Promise<T> {
      const previous = processLockChain;
      let releaseProcessLock!: () => void;
      processLockChain = new Promise<void>((resolve) => {
        releaseProcessLock = resolve;
      });
      await previous;
      try {
        let lockClient: PoolClient | null = null;
        try {
          for (let attempt = 0; attempt < 600; attempt += 1) {
            const candidate = await pool.connect();
            const { rows } = await candidate.query<{ locked: boolean }>(
              'SELECT pg_try_advisory_lock($1, $2) AS locked',
              [CONSOLIDATION_ADVISORY_LOCK_KEY_1, CONSOLIDATION_ADVISORY_LOCK_KEY_2],
            );
            if (rows[0]?.locked) {
              lockClient = candidate;
              break;
            }
            candidate.release();
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          if (!lockClient) {
            throw new Error('Timed out waiting for single-writer memory consolidation lock.');
          }
          try {
            return await fn();
          } finally {
            await lockClient.query('SELECT pg_advisory_unlock($1, $2)', [
              CONSOLIDATION_ADVISORY_LOCK_KEY_1,
              CONSOLIDATION_ADVISORY_LOCK_KEY_2,
            ]);
          }
        } finally {
          lockClient?.release();
        }
      } finally {
        releaseProcessLock();
      }
    },

    async beginConsolidationRun(input) {
      const { rows } = await pool.query<Record<string, unknown>>(
        `INSERT INTO memory_consolidation_runs (
          trigger_kind, scope_filter, project_key, triggered_by_jira_key, triggered_by_run, schedule_id, status, detail
        ) VALUES ($1,$2,$3,$4,$5,$6,'running','Consolidation started')
        RETURNING *`,
        [
          input.triggerKind,
          input.scopeFilter ?? null,
          input.projectKey ?? null,
          input.triggeredByJiraKey ?? null,
          input.triggeredByRun ?? null,
          input.scheduleId ?? null,
        ],
      );
      return runFromRow(rows[0]);
    },

    async completeConsolidationRun(runId, summary) {
      const { rows } = await pool.query<Record<string, unknown>>(
        `UPDATE memory_consolidation_runs
         SET status = 'completed',
             proposals_inspected = $2,
             deduplicated_count = $3,
             pr_batch_count = $4,
             conflict_count = $5,
             detail = $6,
             last_error = NULL,
             finished_at = clock_timestamp()
         WHERE consolidation_run_id = $1
         RETURNING *`,
        [
          runId,
          summary.proposalsInspected,
          summary.deduplicatedCount,
          summary.prBatchCount,
          summary.conflictCount,
          summary.detail,
        ],
      );
      if (!rows[0]) throw new Error(`Consolidation run ${runId} not found.`);
      return runFromRow(rows[0]);
    },

    async failConsolidationRun(runId, errorMessage) {
      const { rows } = await pool.query<Record<string, unknown>>(
        `UPDATE memory_consolidation_runs
         SET status = 'failed',
             detail = $2,
             last_error = $3,
             finished_at = clock_timestamp()
         WHERE consolidation_run_id = $1
         RETURNING *`,
        [runId, `Consolidation failed: ${errorMessage}`.slice(0, 10000), errorMessage],
      );
      if (!rows[0]) throw new Error(`Consolidation run ${runId} not found.`);
      return runFromRow(rows[0]);
    },

    async readConsolidationRun(runId) {
      const { rows } = await pool.query<Record<string, unknown>>(
        `SELECT * FROM memory_consolidation_runs WHERE consolidation_run_id = $1`,
        [runId],
      );
      return rows[0] ? runFromRow(rows[0]) : null;
    },

    async listConsolidationRuns(limit = 50) {
      const safeLimit = Math.min(Math.max(limit, 1), 500);
      const { rows } = await pool.query<Record<string, unknown>>(
        `SELECT * FROM memory_consolidation_runs ORDER BY serial_sequence DESC LIMIT $1`,
        [safeLimit],
      );
      return rows.map(runFromRow);
    },

    async listUnconsolidatedProposals(filter) {
      const clauses = [`(l.proposal_event_id IS NULL OR (l.disposition = 'batched' AND b.status = 'rejected'))`];
      const params: unknown[] = [];
      if (filter.scope) {
        params.push(filter.scope);
        clauses.push(`e.scope = $${params.length}`);
      }
      if (filter.projectKey) {
        params.push(filter.projectKey);
        clauses.push(`(e.project_key = $${params.length} OR e.scope = 'global')`);
      }
      const { rows } = await pool.query<Record<string, unknown>>(
        `SELECT e.*
         FROM memory_proposal_events e
         LEFT JOIN memory_proposal_consolidation_links l ON l.proposal_event_id = e.event_id
         LEFT JOIN memory_consolidation_pr_batches b ON b.batch_id = l.pr_batch_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY e.occurred_at ASC, e.event_id ASC`,
        params,
      );
      return rows.map(proposalFromRow);
    },

    async recordProposalLinks(links) {
      for (const link of links) {
        await pool.query(
          `INSERT INTO memory_proposal_consolidation_links (
            proposal_event_id, consolidation_run_id, disposition, pr_batch_id, conflict_id, existing_entry_id
          ) VALUES ($1,$2,$3,$4,$5,$6)
          ON CONFLICT (proposal_event_id) DO UPDATE
          SET consolidation_run_id = EXCLUDED.consolidation_run_id,
              disposition = EXCLUDED.disposition,
              pr_batch_id = EXCLUDED.pr_batch_id,
              conflict_id = EXCLUDED.conflict_id,
              existing_entry_id = EXCLUDED.existing_entry_id
          WHERE memory_proposal_consolidation_links.disposition = 'batched'
            AND EXISTS (
              SELECT 1 FROM memory_consolidation_pr_batches b
              WHERE b.batch_id = memory_proposal_consolidation_links.pr_batch_id
                AND b.status = 'rejected'
            )`,
          [
            link.proposalEventId,
            link.consolidationRunId,
            link.disposition,
            link.prBatchId ?? null,
            link.conflictId ?? null,
            link.existingEntryId ?? null,
          ],
        );
      }
    },

    async listActiveEntries(filter = {}) {
      const clauses = [`status = 'active'`];
      const params: unknown[] = [];
      if (filter.scope) {
        params.push(filter.scope);
        clauses.push(`scope = $${params.length}`);
      }
      if (filter.projectKey) {
        params.push(filter.projectKey);
        clauses.push(`(project_key = $${params.length} OR scope = 'global')`);
      }
      const { rows } = await pool.query<Record<string, unknown>>(
        `SELECT * FROM memory_entries WHERE ${clauses.join(' AND ')} ORDER BY scope ASC, change_kind ASC, topic_key ASC`,
        params,
      );
      return rows.map(entryFromRow);
    },

    async readEntry(entryId) {
      const { rows } = await pool.query<Record<string, unknown>>(
        `SELECT * FROM memory_entries WHERE entry_id = $1`,
        [entryId],
      );
      return rows[0] ? entryFromRow(rows[0]) : null;
    },

    async listEntryRevisions(entryId) {
      const { rows } = await pool.query<Record<string, unknown>>(
        `SELECT * FROM memory_entry_revisions WHERE entry_id = $1 ORDER BY version ASC`,
        [entryId],
      );
      return rows.map(revisionFromRow);
    },

    async createPrBatch(input) {
      const { rows } = await pool.query<Record<string, unknown>>(
        `INSERT INTO memory_consolidation_pr_batches (
          batch_id, consolidation_run_id, scope, project_key, repository, branch_name,
          title, body, status, pr_number, pr_url, pr_head_sha,
          approval_marker, approval_artifact_path, approval_artifact_content,
          changes, rendered_files, conflict_ids
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,'pending-approval',$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,$17::jsonb
        ) RETURNING *`,
        [
          input.batchId,
          input.consolidationRunId,
          input.scope,
          input.projectKey,
          input.repository,
          input.branchName,
          input.title,
          input.body,
          input.prNumber,
          input.prUrl,
          input.prHeadSha,
          input.approvalMarker,
          input.approvalArtifactPath,
          input.approvalArtifactContent,
          JSON.stringify(input.changes),
          JSON.stringify(input.renderedFiles),
          JSON.stringify(input.conflictIds),
        ],
      );
      return prBatchFromRow(rows[0]);
    },

    async readPrBatch(batchId) {
      const { rows } = await pool.query<Record<string, unknown>>(
        `SELECT * FROM memory_consolidation_pr_batches WHERE batch_id = $1`,
        [batchId],
      );
      return rows[0] ? prBatchFromRow(rows[0]) : null;
    },

    async listPrBatches(filter = {}) {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      if (filter.scope) {
        params.push(filter.scope);
        clauses.push(`scope = $${params.length}`);
      }
      if (filter.projectKey) {
        params.push(filter.projectKey);
        clauses.push(`project_key = $${params.length}`);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const { rows } = await pool.query<Record<string, unknown>>(
        `SELECT * FROM memory_consolidation_pr_batches ${where} ORDER BY created_at DESC`,
        params,
      );
      return rows.map(prBatchFromRow);
    },

    async approvePrBatchAndActivate(batchId, approval) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows: batchRows } = await client.query<Record<string, unknown>>(
          `SELECT * FROM memory_consolidation_pr_batches WHERE batch_id = $1 FOR UPDATE`,
          [batchId],
        );
        if (!batchRows[0]) throw new Error(`PR batch ${batchId} not found.`);
        const existing = prBatchFromRow(batchRows[0]);
        if (existing.status !== 'pending-approval') {
          throw new Error(`PR batch ${batchId} is already ${existing.status}.`);
        }

        const { rows: updatedBatchRows } = await client.query<Record<string, unknown>>(
          `UPDATE memory_consolidation_pr_batches
           SET status = 'approved',
               pr_number = $2,
               pr_url = $3,
               pr_head_sha = $4,
               approved_by = $5,
               approved_at = $6,
               approval_evidence = $7::jsonb,
               updated_at = clock_timestamp()
           WHERE batch_id = $1
           RETURNING *`,
          [
            batchId,
            approval.prNumber,
            approval.prUrl,
            approval.prHeadSha,
            approval.approvedBy,
            approval.approvedAt,
            JSON.stringify(approval.approvalEvidence),
          ],
        );
        const updatedBatch = prBatchFromRow(updatedBatchRows[0]);
        const activatedEntries: MemoryEntryRecord[] = [];
        for (const change of updatedBatch.changes) {
          activatedEntries.push(await activateChangeInTx(client, updatedBatch, change, approval));
        }
        await client.query('COMMIT');
        return { batch: updatedBatch, activatedEntries };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    async rejectPrBatch(batchId, rejection) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query<Record<string, unknown>>(
          `UPDATE memory_consolidation_pr_batches
           SET status = 'rejected',
               rejected_by = $2,
               rejected_at = $3,
               rejection_reason = $4,
               updated_at = clock_timestamp()
           WHERE batch_id = $1 AND status = 'pending-approval'
           RETURNING *`,
          [batchId, rejection.rejectedBy, rejection.rejectedAt, rejection.reason],
        );
        if (!rows[0]) throw new Error(`Pending PR batch ${batchId} not found.`);
        await client.query(
          `UPDATE memory_consolidation_conflicts
           SET status = 'open',
               resolution = NULL,
               winning_proposal_event_id = NULL,
               custom_lesson = NULL,
               resolution_note = NULL,
               resolved_by = NULL,
               resolved_at = NULL,
               resolution_pr_batch_id = NULL,
               updated_at = clock_timestamp()
           WHERE resolution_pr_batch_id = $1 AND status = 'resolved'`,
          [batchId],
        );
        await client.query('COMMIT');
        return prBatchFromRow(rows[0]);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    async createConflict(input) {
      const { rows } = await pool.query<Record<string, unknown>>(
        `INSERT INTO memory_consolidation_conflicts (
          conflict_id, consolidation_run_id, scope, project_key, change_kind, memory_type,
          topic_key, target_path, conflict_kind, status,
          existing_entry_id, existing_revision_id, existing_lesson, competing_proposals, pr_batch_id
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,'open',$10,$11,$12,$13::jsonb,$14
        ) RETURNING *`,
        [
          input.conflictId,
          input.consolidationRunId,
          input.scope,
          input.projectKey,
          input.changeKind,
          input.memoryType,
          input.topicKey,
          input.targetPath,
          input.conflictKind,
          input.existingEntryId,
          input.existingRevisionId,
          input.existingLesson,
          JSON.stringify(input.competingProposals),
          input.prBatchId,
        ],
      );
      return conflictFromRow(rows[0]);
    },

    async readConflict(conflictId) {
      const { rows } = await pool.query<Record<string, unknown>>(
        `SELECT * FROM memory_consolidation_conflicts WHERE conflict_id = $1`,
        [conflictId],
      );
      return rows[0] ? conflictFromRow(rows[0]) : null;
    },

    async listConflicts(filter = {}) {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      if (filter.scope) {
        params.push(filter.scope);
        clauses.push(`scope = $${params.length}`);
      }
      if (filter.projectKey) {
        params.push(filter.projectKey);
        clauses.push(`project_key = $${params.length}`);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const { rows } = await pool.query<Record<string, unknown>>(
        `SELECT * FROM memory_consolidation_conflicts ${where} ORDER BY created_at DESC`,
        params,
      );
      return rows.map(conflictFromRow);
    },

    async markConflictResolved(conflictId, input) {
      const { rows } = await pool.query<Record<string, unknown>>(
        `UPDATE memory_consolidation_conflicts
         SET status = 'resolved',
             resolution = $2,
             winning_proposal_event_id = $3,
             custom_lesson = $4,
             resolution_note = $5,
             resolved_by = $6,
             resolved_at = $7,
             resolution_pr_batch_id = $8,
             updated_at = clock_timestamp()
         WHERE conflict_id = $1 AND status = 'open'
         RETURNING *`,
        [
          conflictId,
          input.resolution,
          input.winningProposalEventId,
          input.customLesson,
          input.resolutionNote,
          input.resolvedBy,
          input.resolvedAt,
          input.resolutionPrBatchId,
        ],
      );
      if (!rows[0]) throw new Error(`Open conflict ${conflictId} not found.`);
      return conflictFromRow(rows[0]);
    },

    async pinRunMemoryContext(identity, resolved) {
      await pool.query(
        `INSERT INTO run_memory_context_pins (
          jira_key, run, project_key, workflow_id, execution_id,
          snapshot_sha256, effective_entries, overridden_global_entries
        ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)
        ON CONFLICT (jira_key, run) DO NOTHING`,
        [
          identity.jiraKey,
          identity.run,
          resolved.projectKey,
          identity.workflowId,
          identity.executionId,
          resolved.snapshotSha256,
          JSON.stringify(resolved.effectiveEntries),
          JSON.stringify(resolved.overriddenGlobalEntries),
        ],
      );
      const existing = await this.readRunMemoryContextPin(identity);
      if (!existing) throw new Error(`Failed to persist memory context pin for ${identity.jiraKey} Run ${identity.run}.`);
      return existing;
    },

    async readRunMemoryContextPin(run) {
      const { rows } = await pool.query<Record<string, unknown>>(
        `SELECT * FROM run_memory_context_pins WHERE jira_key = $1 AND run = $2`,
        [run.jiraKey, run.run],
      );
      return rows[0] ? pinFromRow(rows[0]) : null;
    },
  };
}

export function inMemoryConsolidationStore(): MemoryConsolidationStore {
  let lockChain: Promise<unknown> = Promise.resolve();
  let serialCounter = 0;
  const runs = new Map<string, ConsolidationRunRecord>();
  const entries = new Map<string, MemoryEntryRecord>();
  const revisions = new Map<string, MemoryEntryRevisionRecord[]>();
  const prBatches = new Map<string, ConsolidationPrBatchRecord>();
  const conflicts = new Map<string, ConsolidationConflictRecord>();
  const links = new Map<string, ProposalConsolidationLinkInput>();
  const pins = new Map<string, RunMemoryContextPinRecord>();
  const now = () => new Date().toISOString();

  return {
    async withSerialLock<T>(fn: () => Promise<T>): Promise<T> {
      const previous = lockChain;
      let release!: () => void;
      lockChain = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await fn();
      } finally {
        release();
      }
    },

    async beginConsolidationRun(input) {
      serialCounter += 1;
      const record: ConsolidationRunRecord = {
        consolidationRunId: randomUUID(),
        serialSequence: serialCounter,
        triggerKind: input.triggerKind,
        scopeFilter: input.scopeFilter ?? null,
        projectKey: input.projectKey ?? null,
        triggeredByJiraKey: input.triggeredByJiraKey ?? null,
        triggeredByRun: input.triggeredByRun ?? null,
        scheduleId: input.scheduleId ?? null,
        status: 'running',
        proposalsInspected: 0,
        deduplicatedCount: 0,
        prBatchCount: 0,
        conflictCount: 0,
        detail: 'Consolidation started',
        lastError: null,
        startedAt: now(),
        finishedAt: null,
      };
      runs.set(record.consolidationRunId, record);
      return structuredClone(record);
    },

    async completeConsolidationRun(runId, summary) {
      const existing = runs.get(runId);
      if (!existing) throw new Error(`Consolidation run ${runId} not found.`);
      const updated: ConsolidationRunRecord = {
        ...existing,
        status: 'completed',
        ...summary,
        lastError: null,
        finishedAt: now(),
      };
      runs.set(runId, updated);
      return structuredClone(updated);
    },

    async failConsolidationRun(runId, errorMessage) {
      const existing = runs.get(runId);
      if (!existing) throw new Error(`Consolidation run ${runId} not found.`);
      const updated: ConsolidationRunRecord = {
        ...existing,
        status: 'failed',
        detail: `Consolidation failed: ${errorMessage}`,
        lastError: errorMessage,
        finishedAt: now(),
      };
      runs.set(runId, updated);
      return structuredClone(updated);
    },

    async readConsolidationRun(runId) {
      const record = runs.get(runId);
      return record ? structuredClone(record) : null;
    },

    async listConsolidationRuns(limit = 50) {
      return [...runs.values()]
        .sort((a, b) => b.serialSequence - a.serialSequence)
        .slice(0, limit)
        .map((item) => structuredClone(item));
    },

    async listUnconsolidatedProposals(filter, retroStore) {
      if (!retroStore) return [];
      const all = await retroStore.listProposals({ limit: 1000 });
      return all
        .filter((item) => {
          const link = links.get(item.eventId);
          if (!link) return true;
          if (link.disposition === 'batched' && link.prBatchId) {
            return prBatches.get(link.prBatchId)?.status === 'rejected';
          }
          return false;
        })
        .filter((item) => !filter.scope || item.scope === filter.scope)
        .filter((item) => !filter.projectKey || item.projectKey === filter.projectKey || item.scope === 'global')
        .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.eventId.localeCompare(b.eventId))
        .map((item) => structuredClone(item));
    },

    async recordProposalLinks(items) {
      for (const item of items) {
        const existing = links.get(item.proposalEventId);
        const existingBatchRejected = existing?.disposition === 'batched'
          && existing.prBatchId
          && prBatches.get(existing.prBatchId)?.status === 'rejected';
        if (!existing || existingBatchRejected) {
          links.set(item.proposalEventId, structuredClone(item));
        }
      }
    },

    async listActiveEntries(filter = {}) {
      return [...entries.values()]
        .filter((item) => item.status === 'active')
        .filter((item) => !filter.scope || item.scope === filter.scope)
        .filter((item) => !filter.projectKey || item.projectKey === filter.projectKey || item.scope === 'global')
        .map((item) => structuredClone(item));
    },

    async readEntry(entryId) {
      const record = entries.get(entryId);
      return record ? structuredClone(record) : null;
    },

    async listEntryRevisions(entryId) {
      return (revisions.get(entryId) ?? []).map((item) => structuredClone(item));
    },

    async createPrBatch(input) {
      const timestamp = now();
      const record: ConsolidationPrBatchRecord = {
        ...structuredClone(input),
        status: 'pending-approval',
        approvedBy: null,
        approvedAt: null,
        approvalEvidence: null,
        rejectedBy: null,
        rejectedAt: null,
        rejectionReason: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      prBatches.set(record.batchId, record);
      return structuredClone(record);
    },

    async readPrBatch(batchId) {
      const record = prBatches.get(batchId);
      return record ? structuredClone(record) : null;
    },

    async listPrBatches(filter = {}) {
      return [...prBatches.values()]
        .filter((item) => !filter.status || item.status === filter.status)
        .filter((item) => !filter.scope || item.scope === filter.scope)
        .filter((item) => !filter.projectKey || item.projectKey === filter.projectKey)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((item) => structuredClone(item));
    },

    async approvePrBatchAndActivate(batchId, approval) {
      const existingBatch = prBatches.get(batchId);
      if (!existingBatch) throw new Error(`PR batch ${batchId} not found.`);
      if (existingBatch.status !== 'pending-approval') {
        throw new Error(`PR batch ${batchId} is already ${existingBatch.status}.`);
      }
      for (const change of existingBatch.changes) {
        const existingEntry = entries.get(change.entryId) ?? null;
        if (change.existingRevisionId) {
          if (!existingEntry || existingEntry.currentRevisionId !== change.existingRevisionId) {
            throw new ConsolidationStaleBaseError(
              `Memory entry ${change.entryId} changed since batch ${batchId} was planned (expected revision ${change.existingRevisionId}, found ${existingEntry?.currentRevisionId ?? 'none'}).`,
            );
          }
        } else if (existingEntry) {
          throw new ConsolidationStaleBaseError(
            `Memory entry ${change.entryId} was already created while batch ${batchId} was pending approval.`,
          );
        }
      }

      const updatedBatch: ConsolidationPrBatchRecord = {
        ...existingBatch,
        status: 'approved',
        prNumber: approval.prNumber,
        prUrl: approval.prUrl,
        prHeadSha: approval.prHeadSha,
        approvedBy: approval.approvedBy,
        approvedAt: approval.approvedAt,
        approvalEvidence: structuredClone(approval.approvalEvidence),
        updatedAt: now(),
      };
      prBatches.set(batchId, updatedBatch);

      const activatedEntries: MemoryEntryRecord[] = [];
      for (const change of updatedBatch.changes) {
        const existingEntry = entries.get(change.entryId) ?? null;
        const nextVersion = existingEntry ? existingEntry.currentVersion + 1 : 1;
        const revisionId = randomUUID();
        const timestamp = now();
        const entryRecord: MemoryEntryRecord = {
          entryId: change.entryId,
          scope: change.scope,
          projectKey: change.projectKey,
          changeKind: change.changeKind,
          memoryType: change.memoryType,
          topicKey: change.topicKey,
          targetPath: change.targetPath,
          status: 'active',
          currentVersion: nextVersion,
          currentRevisionId: revisionId,
          title: change.title,
          lesson: change.lesson,
          lessonHash: change.lessonHash,
          evidence: structuredClone(change.evidence),
          createdAt: existingEntry?.createdAt ?? timestamp,
          updatedAt: timestamp,
        };
        entries.set(change.entryId, entryRecord);

        const revisionRecord: MemoryEntryRevisionRecord = {
          revisionId,
          entryId: change.entryId,
          version: nextVersion,
          action: change.action === 'invalidate' ? 'invalidated' : (existingEntry ? 'updated' : 'created'),
          scope: change.scope,
          projectKey: change.projectKey,
          changeKind: change.changeKind,
          memoryType: change.memoryType,
          topicKey: change.topicKey,
          targetPath: change.targetPath,
          title: change.title,
          lesson: change.lesson,
          lessonHash: change.lessonHash,
          evidence: structuredClone(change.evidence),
          sourceProposalEventIds: [...change.sourceProposalEventIds],
          supersedesRevisionId: existingEntry?.currentRevisionId ?? null,
          invalidatesEntryId: change.invalidatesEntryId,
          consolidationRunId: updatedBatch.consolidationRunId,
          prBatchId: updatedBatch.batchId,
          prUrl: approval.prUrl,
          approvedBy: approval.approvedBy,
          approvedAt: approval.approvedAt,
          recordedAt: timestamp,
        };
        const list = revisions.get(change.entryId) ?? [];
        list.push(revisionRecord);
        revisions.set(change.entryId, list);
        activatedEntries.push(structuredClone(entryRecord));
      }
      return { batch: structuredClone(updatedBatch), activatedEntries };
    },

    async rejectPrBatch(batchId, rejection) {
      const existing = prBatches.get(batchId);
      if (!existing || existing.status !== 'pending-approval') {
        throw new Error(`Pending PR batch ${batchId} not found.`);
      }
      const updated: ConsolidationPrBatchRecord = {
        ...existing,
        status: 'rejected',
        rejectedBy: rejection.rejectedBy,
        rejectedAt: rejection.rejectedAt,
        rejectionReason: rejection.reason,
        updatedAt: now(),
      };
      prBatches.set(batchId, updated);
      for (const [conflictId, conflict] of conflicts.entries()) {
        if (conflict.resolutionPrBatchId === batchId && conflict.status === 'resolved') {
          conflicts.set(conflictId, {
            ...conflict,
            status: 'open',
            resolution: null,
            winningProposalEventId: null,
            customLesson: null,
            resolutionNote: null,
            resolvedBy: null,
            resolvedAt: null,
            resolutionPrBatchId: null,
            updatedAt: now(),
          });
        }
      }
      return structuredClone(updated);
    },

    async createConflict(input) {
      const timestamp = now();
      const record: ConsolidationConflictRecord = {
        ...structuredClone(input),
        status: 'open',
        resolution: null,
        winningProposalEventId: null,
        customLesson: null,
        resolutionNote: null,
        resolvedBy: null,
        resolvedAt: null,
        resolutionPrBatchId: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      conflicts.set(record.conflictId, record);
      return structuredClone(record);
    },

    async readConflict(conflictId) {
      const record = conflicts.get(conflictId);
      return record ? structuredClone(record) : null;
    },

    async listConflicts(filter = {}) {
      return [...conflicts.values()]
        .filter((item) => !filter.status || item.status === filter.status)
        .filter((item) => !filter.scope || item.scope === filter.scope)
        .filter((item) => !filter.projectKey || item.projectKey === filter.projectKey)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((item) => structuredClone(item));
    },

    async markConflictResolved(conflictId, input) {
      const existing = conflicts.get(conflictId);
      if (!existing || existing.status !== 'open') {
        throw new Error(`Open conflict ${conflictId} not found.`);
      }
      const updated: ConsolidationConflictRecord = {
        ...existing,
        status: 'resolved',
        resolution: input.resolution,
        winningProposalEventId: input.winningProposalEventId,
        customLesson: input.customLesson,
        resolutionNote: input.resolutionNote,
        resolvedBy: input.resolvedBy,
        resolvedAt: input.resolvedAt,
        resolutionPrBatchId: input.resolutionPrBatchId,
        updatedAt: now(),
      };
      conflicts.set(conflictId, updated);
      return structuredClone(updated);
    },

    async pinRunMemoryContext(identity, resolved) {
      const key = `${identity.jiraKey}/${identity.run}`;
      const existing = pins.get(key);
      if (existing) return structuredClone(existing);
      const record: RunMemoryContextPinRecord = {
        jiraKey: identity.jiraKey,
        run: identity.run,
        projectKey: resolved.projectKey,
        workflowId: identity.workflowId,
        executionId: identity.executionId,
        snapshotSha256: resolved.snapshotSha256,
        effectiveEntries: structuredClone(resolved.effectiveEntries),
        overriddenGlobalEntries: structuredClone(resolved.overriddenGlobalEntries),
        pinnedAt: now(),
      };
      pins.set(key, record);
      return structuredClone(record);
    },

    async readRunMemoryContextPin(run) {
      const record = pins.get(`${run.jiraKey}/${run.run}`);
      return record ? structuredClone(record) : null;
    },
  };
}
