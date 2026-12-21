import type { Pool } from 'pg';
import type { RunIdentity, RunKey } from './contracts';
import { pgAgentTaskProposalStore } from './agent-task-proposals';
import { pgIndependentReviewStore } from './independent-review-store';
import { pgMergeQueueStore } from './merge-queue-store';
import { pgPostMergeStore } from './post-merge-store';
import { pgPrApprovalStore } from './pr-approval-store';
import { pgSerializedMergeStore } from './serialized-merge-store';
import { pgVerificationStore } from './verification-store';
import type { PostMergeRecord } from './post-merge';
import {
  buildRetroProposals,
  createInvalidationProposal,
  deriveProjectKey,
  type BuildRetroProposalsInput,
  type CreateInvalidationProposalInput,
  type MemoryProposalEvent,
  type RetroAgentTaskProposalInput,
  type RetroOperatorCorrectionInput,
  type RetroReviewInput,
  type RetroRunRecord,
  type RetroVerificationInput,
} from './retro-memory';
import { pgRetroMemoryStore, type RetroMemoryStore } from './retro-memory-store';

export interface CaptureRetroOptions {
  projectKey?: string;
  verification?: RetroVerificationInput | null;
  independentReview?: RetroReviewInput | null;
  operatorCorrections?: RetroOperatorCorrectionInput[];
  deployment?: PostMergeRecord['deployment'] | null;
  metrics?: PostMergeRecord['metrics'] | null;
  mergeConflictRounds?: number;
}

export interface CaptureRetroResult {
  status: 'completed';
  retroRun: RetroRunRecord;
  proposals: MemoryProposalEvent[];
  insertedCount: number;
}

export interface RetroMemoryActivityOptions {
  store?: RetroMemoryStore;
  readVerification?: (run: RunKey) => Promise<RetroVerificationInput | null>;
  readIndependentReview?: (run: RunKey) => Promise<RetroReviewInput | null>;
  readPrApproval?: (run: RunKey) => Promise<{
    rounds?: {
      revision: string;
      decision?: {
        gate: string;
        actor: string;
        action: string;
        reason?: string;
        decidedAt: string;
      } | null;
    }[];
  } | null>;
  readOperatorRejections?: (run: RunKey) => Promise<RetroOperatorCorrectionInput[]>;
  readPostMerge?: (run: RunKey) => Promise<Pick<PostMergeRecord, 'deployment' | 'metrics'> | null>;
  readMergeConflictRounds?: (run: RunKey) => Promise<number>;
  readAgentTaskProposals?: (run: RunKey) => Promise<RetroAgentTaskProposalInput[]>;
}

async function queryOperatorRejections(pool: Pool, run: RunKey): Promise<RetroOperatorCorrectionInput[]> {
  const { rows } = await pool.query<{
    gate: string;
    revision: string;
    actor: string;
    reason: string | null;
    decided_at: Date | string;
  }>(
    `SELECT gate, revision, actor, reason, decided_at
     FROM human_decisions
     WHERE jira_key = $1 AND run = $2 AND action = 'reject'
     ORDER BY decided_at ASC`,
    [run.jiraKey, run.run],
  );
  return rows.map((row) => ({
    gate: row.gate,
    revision: row.revision,
    actor: row.actor,
    reason: row.reason,
    decidedAt: row.decided_at instanceof Date ? row.decided_at.toISOString() : new Date(row.decided_at).toISOString(),
  }));
}

function deduplicateCorrections(items: readonly RetroOperatorCorrectionInput[]): RetroOperatorCorrectionInput[] {
  const seen = new Map<string, RetroOperatorCorrectionInput>();
  for (const item of items) {
    const key = `${item.gate}|${item.revision}|${item.actor}|${(item.reason ?? '').trim()}`;
    if (!seen.has(key)) seen.set(key, item);
  }
  return [...seen.values()];
}

export function createRetroMemoryActivities(
  pool: Pool | null,
  options: RetroMemoryActivityOptions = {},
) {
  if (!pool && !options.store) {
    throw new Error('createRetroMemoryActivities requires a PostgreSQL pool or an injected RetroMemoryStore.');
  }
  const store = options.store ?? pgRetroMemoryStore(pool!);
  const verificationStore = pool ? pgVerificationStore(pool) : null;
  const independentReviewStore = pool ? pgIndependentReviewStore(pool) : null;
  const prApprovalStore = pool ? pgPrApprovalStore(pool) : null;
  const postMergeStore = pool ? pgPostMergeStore(pool) : null;
  const mergeQueueStore = pool ? pgMergeQueueStore(pool) : null;
  const serializedMergeStore = pool ? pgSerializedMergeStore(pool) : null;
  const agentTaskProposalStore = pool ? pgAgentTaskProposalStore(pool) : null;

  async function readVerification(run: RunKey): Promise<RetroVerificationInput | null> {
    if (options.readVerification) return options.readVerification(run);
    if (!verificationStore) return null;
    return verificationStore.read(run);
  }

  async function readIndependentReview(run: RunKey): Promise<RetroReviewInput | null> {
    if (options.readIndependentReview) return options.readIndependentReview(run);
    if (!independentReviewStore) return null;
    return independentReviewStore.read(run);
  }

  async function readPrApproval(run: RunKey) {
    if (options.readPrApproval) return options.readPrApproval(run);
    if (!prApprovalStore) return null;
    return prApprovalStore.read(run);
  }

  async function readOperatorRejections(run: RunKey): Promise<RetroOperatorCorrectionInput[]> {
    if (options.readOperatorRejections) return options.readOperatorRejections(run);
    if (!pool) return [];
    return queryOperatorRejections(pool, run);
  }

  async function readPostMerge(run: RunKey): Promise<Pick<PostMergeRecord, 'deployment' | 'metrics'> | null> {
    if (options.readPostMerge) return options.readPostMerge(run);
    if (!postMergeStore) return null;
    return postMergeStore.read(run);
  }

  async function readMergeConflictRounds(run: RunKey): Promise<number> {
    if (options.readMergeConflictRounds) return options.readMergeConflictRounds(run);
    const [queued, serialized] = await Promise.all([
      mergeQueueStore?.read(run) ?? Promise.resolve(null),
      serializedMergeStore?.read(run) ?? Promise.resolve(null),
    ]);
    const queuedConflicts = (queued?.attempts ?? []).filter((attempt) => attempt.outcome === 'conflict').length;
    const serializedConflicts = (serialized?.attempts ?? []).filter((attempt) => attempt.outcome === 'conflict').length;
    return Math.max(queuedConflicts, serializedConflicts);
  }

  async function readAgentTaskProposals(run: RunKey): Promise<RetroAgentTaskProposalInput[]> {
    if (options.readAgentTaskProposals) return options.readAgentTaskProposals(run);
    if (!agentTaskProposalStore) return [];
    return agentTaskProposalStore.list(run);
  }

  async function captureRetroLessons(
    identity: RunIdentity,
    override: CaptureRetroOptions = {},
  ): Promise<CaptureRetroResult> {
    const projectKey = (override.projectKey?.trim().toUpperCase() || deriveProjectKey(identity.jiraKey));
    await store.beginRetroAttempt(identity, projectKey);
    try {
      const [
        storedVerification,
        storedReview,
        storedPrApproval,
        storedRejections,
        storedPostMerge,
        storedConflictRounds,
        storedTaskProposals,
      ] = await Promise.all([
        override.verification !== undefined ? Promise.resolve(override.verification) : readVerification(identity),
        override.independentReview !== undefined ? Promise.resolve(override.independentReview) : readIndependentReview(identity),
        readPrApproval(identity),
        readOperatorRejections(identity),
        override.deployment !== undefined || override.metrics !== undefined
          ? Promise.resolve(null)
          : readPostMerge(identity),
        override.mergeConflictRounds !== undefined
          ? Promise.resolve(override.mergeConflictRounds)
          : readMergeConflictRounds(identity),
        readAgentTaskProposals(identity),
      ]);

      const prApprovalRejections: RetroOperatorCorrectionInput[] = (storedPrApproval?.rounds ?? [])
        .filter((round) => round.decision?.action === 'reject')
        .map((round) => ({
          gate: round.decision!.gate || 'pr-approval',
          revision: round.revision,
          actor: round.decision!.actor,
          reason: round.decision!.reason,
          decidedAt: round.decision!.decidedAt,
        }));

      const operatorCorrections = deduplicateCorrections([
        ...storedRejections,
        ...prApprovalRejections,
        ...(override.operatorCorrections ?? []),
      ]);

      const buildInput: BuildRetroProposalsInput = {
        run: { jiraKey: identity.jiraKey, run: identity.run },
        projectKey,
        verification: storedVerification,
        independentReview: storedReview,
        operatorCorrections,
        deployment: override.deployment !== undefined ? override.deployment : storedPostMerge?.deployment ?? null,
        metrics: override.metrics !== undefined ? override.metrics : storedPostMerge?.metrics ?? null,
        mergeConflictRounds: storedConflictRounds,
        agentTaskProposals: storedTaskProposals,
      };

      const generated = buildRetroProposals(buildInput);
      const appended = await store.appendProposals(identity, generated);
      const detail = appended.events.length
        ? `Captured ${appended.events.length} retro proposal event(s) (${appended.insertedCount} new)`
        : 'Retro completed with no lessons requiring memory or skill proposals';
      const retroRun = await store.completeRetroAttempt(identity, appended.events.length, detail);
      return {
        status: 'completed',
        retroRun,
        proposals: appended.events,
        insertedCount: appended.insertedCount,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await store.failRetroAttempt(identity, message);
      throw error;
    }
  }

  async function recordInvalidationProposal(
    identity: RunIdentity,
    input: Omit<CreateInvalidationProposalInput, 'run'>,
  ): Promise<{ insertedCount: number; event: MemoryProposalEvent }> {
    const proposal = createInvalidationProposal({
      ...input,
      run: { jiraKey: identity.jiraKey, run: identity.run },
    });
    const appended = await store.appendProposals(identity, [proposal]);
    const event = appended.events.find((item) => item.proposalFingerprint === proposal.proposalFingerprint);
    if (!event) {
      throw new Error('Failed to load recorded memory invalidation proposal event.');
    }
    return { insertedCount: appended.insertedCount, event };
  }

  return {
    captureRetroLessons,
    recordInvalidationProposal,
  };
}
