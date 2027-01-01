import { createRunToolPermissionPolicy } from './tool-permission-store';
import { Context, sleep as activitySleep } from '@temporalio/activity';
import type { Pool } from 'pg';
import type { RunIdentity, SimulatedTaskInput } from './contracts';
import { recordOutcome, recordStart } from './events';
import type { ImplementationGitHubConfig } from './implementation';
import { runNativeImplementation } from './implementation';
import { assertPullRequestRepositoryMatch } from './project-delivery';
import { ImplementerCancelledError } from './claude-implementer';
import { pgCancellationStore } from './cancellation-store';
import { pgImplementationStore, resumeCorrectionCheckpoints, type ImplementationStore } from './implementation-store';
import { pgMergeQueueStore, type MergeQueueAttemptRecord, type MergeQueueLoopRecord, type MergeQueueStore } from './merge-queue-store';
import { pgPrApprovalStore, type PrApprovalStore } from './pr-approval-store';
import type { TaskPlanRecord } from './planner-store';
import { githubMergeQueueProvider } from './github-merge-queue';
import { githubSerializedMergeProvider } from './github-serialized-merge';
import { gitMechanicalMergeValidator } from './git-merge-validation';
import {
  evaluateMergeQueueSnapshot,
  type MergeQueueEntrySnapshot,
  type MergeQueueEvaluation,
  type MergeQueueInspection,
  type MergeQueueSnapshot,
} from './merge-queue';
import { correctionAcpEnv, buildPrerequisiteHandling, type BuildPrerequisiteContext, type VerificationActivityConfig } from './verification-activities';
import { createSerializedMergeCoordinator } from './serialized-merge-activities';
import { inMemorySerializedMergeStore, pgSerializedMergeStore, type SerializedMergeRunRecord, type SerializedMergeStore } from './serialized-merge-store';
import type { SerializedMergeProvider } from './serialized-merge';
import { resolvePinnedAgentExecution, type PinnedAgentExecution } from './agent-execution';
import type { Effort } from './triage-rules';

export interface MergeQueueActivityConfig extends VerificationActivityConfig {
  github?: ImplementationGitHubConfig;
}

export interface MergeQueueProvider {
  inspectTarget(branch?: string): Promise<MergeQueueInspection>;
  readPullRequest(target: MergeQueueLoopRecord['target']): Promise<MergeQueueSnapshot>;
  enqueuePullRequest(input: {
    pullRequestNodeId: string;
    expectedHeadSha: string;
    clientMutationId: string;
  }): Promise<MergeQueueEntrySnapshot>;
  dequeuePullRequest(input: {
    pullRequestNodeId: string;
    clientMutationId: string;
  }): Promise<void>;
}

export type MergeNativeApprovedPrResult =
  | { status: 'merged'; detail: string; mergeCommitSha: string | null; mergedAt: string | null; record: MergeQueueLoopRecord | SerializedMergeRunRecord }
  | {
      status: 'conflict' | 'blocked' | 'stale' | 'unsupported' | 'configuration-error' | 'service-error' | 'closed-unmerged' | 'uncertain';
      detail: string;
      record?: MergeQueueLoopRecord | SerializedMergeRunRecord;
      handoff?: string;
      protectionBlocked?: boolean;
    };

export type CancelNativeMergeQueueResult =
  | { status: 'dequeued' | 'not-queued' | 'already-merged' | 'already-terminal' | 'unavailable'; detail: string };

export type CorrectMergeQueueConflictResult =
  | { status: 'corrected'; headSha: string; detail: string }
  | { status: 'not-corrected' | 'stale' | 'unavailable'; detail: string };

function currentActivityContext(): Context | null {
  try {
    return Context.current();
  } catch {
    return null;
  }
}

function initialRecord(input: {
  target: MergeQueueLoopRecord['target'];
  approvedRevision: string;
  approvedBy: string;
  protection: MergeQueueLoopRecord['protection'];
}): MergeQueueLoopRecord {
  return {
    status: 'queued',
    currentRound: 1,
    target: input.target,
    protection: input.protection,
    attempts: [],
    approvedRevision: input.approvedRevision,
    approvedBy: input.approvedBy,
    mergedRevision: null,
    mergeCommitSha: null,
    detail: 'Waiting to enter the native GitHub merge queue',
  };
}

function attemptFor(input: {
  record: MergeQueueLoopRecord;
  entry: MergeQueueEntrySnapshot | null;
  outcome: string;
  detail: string;
}): MergeQueueAttemptRecord {
  return {
    round: input.record.currentRound,
    approvedRevision: input.record.approvedRevision,
    entry: input.entry ? structuredClone(input.entry) : null,
    outcome: input.outcome,
    detail: input.detail.slice(0, 1_000),
    observedAt: new Date().toISOString(),
  };
}

function appendAttempt(record: MergeQueueLoopRecord, attempt: MergeQueueAttemptRecord): MergeQueueLoopRecord {
  const next = structuredClone(record);
  const existing = next.attempts.findIndex((candidate) => candidate.round === attempt.round && candidate.approvedRevision === attempt.approvedRevision);
  if (existing >= 0) next.attempts[existing] = attempt;
  else next.attempts.push(attempt);
  return next;
}

function sameSha(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function clientMutationId(run: RunIdentity, revision: string): string {
  return `pc-erwin-${run.jiraKey}-${run.run}-${revision.slice(0, 12)}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 120);
}

export function createMergeQueueActivities(
  pool: Pool | null,
  implementationConfig: MergeQueueActivityConfig = {},
  options: {
    provider?: MergeQueueProvider;
    serializedProvider?: SerializedMergeProvider;
    approvalStore?: PrApprovalStore;
    mergeQueueStore?: MergeQueueStore;
    serializedMergeStore?: SerializedMergeStore;
    implementationStore?: ImplementationStore;
    implementationRunner?: typeof runNativeImplementation;
    resolveImplementer?: (run: RunIdentity) => Promise<PinnedAgentExecution>;
    sleep?: (milliseconds: number) => Promise<void>;
    maxPolls?: number;
    recordEvents?: boolean;
  } = {},
) {
  if (!pool && (!options.approvalStore || !options.mergeQueueStore)) {
    throw new Error('createMergeQueueActivities requires a PostgreSQL pool or injected stores.');
  }
  const approvalStore = options.approvalStore ?? pgPrApprovalStore(pool!);
  const mergeQueueStore = options.mergeQueueStore ?? pgMergeQueueStore(pool!);
  const implementationStore = options.implementationStore ?? (pool ? pgImplementationStore(pool) : null);
  const serializedMergeStore = options.serializedMergeStore ?? (pool ? pgSerializedMergeStore(pool) : inMemorySerializedMergeStore());
  const implementationRunner = options.implementationRunner ?? runNativeImplementation;
  const resolveImplementer = options.resolveImplementer ?? (pool
    ? (run: RunIdentity, task?: SimulatedTaskInput) => resolvePinnedAgentExecution(pool, run, 'implementer', process.env, task, 9)
    : null);
  const cancellationStore = pool ? pgCancellationStore(pool) : null;
  const recordEvents = options.recordEvents ?? pool !== null;
  const sleep = options.sleep ?? (async (milliseconds: number) => {
    const context = currentActivityContext();
    if (context) return activitySleep(milliseconds);
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
  });
  const maxPolls = options.maxPolls ?? 120;
  const buildSerializedCoordinator = (github?: ImplementationGitHubConfig, repositoryPath?: string) => createSerializedMergeCoordinator({
    provider: options.serializedProvider,
    providerFactory: github ? () => githubSerializedMergeProvider(github) : undefined,
    approvalStore,
    store: serializedMergeStore,
    repository: github?.repository ?? '',
    sleep,
    maxCiPolls: maxPolls,
    validateMechanicalMerge: repositoryPath
      ? gitMechanicalMergeValidator({
          repositoryPath,
          remote: github?.pushRemote ?? 'origin',
        })
      : undefined,
  });
  const defaultSerializedCoordinator = buildSerializedCoordinator(
    implementationConfig.github,
    implementationConfig.repositoryPath,
  );

  async function resolveMergeDelivery(
    run: RunIdentity,
    pullRequestUrl: string | undefined,
    operation: 'read' | 'write',
    expectedRepository?: string,
    allowOffboardingCancel = false,
  ) {
    const resolved = implementationConfig.projectDelivery
      ? await implementationConfig.projectDelivery.resolveDelivery(run, {
          operation,
          expectedRepository,
          pullRequestUrl,
          repositoryPath: implementationConfig.repositoryPath,
          workspaceRoot: implementationConfig.workspaceRoot,
          baseBranch: implementationConfig.github?.baseBranch,
          apiUrl: implementationConfig.github?.apiUrl,
          pushRemote: implementationConfig.github?.pushRemote,
          environmentFile: implementationConfig.environmentFile,
          protectedBranches: implementationConfig.protectedBranches,
          allowOffboardingCancel,
        })
      : null;
    const github = resolved?.github ?? implementationConfig.github;
    const repositoryPath = resolved?.repositoryPath ?? implementationConfig.repositoryPath;
    const workspaceRoot = resolved?.workspaceRoot ?? implementationConfig.workspaceRoot;
    if (github && pullRequestUrl) {
      assertPullRequestRepositoryMatch(github.repository, pullRequestUrl);
    }
    return {
      resolved,
      github,
      repositoryPath,
      workspaceRoot,
      environmentFile: resolved?.environmentFile ?? implementationConfig.environmentFile,
      protectedBranches: resolved?.protectedBranches ?? implementationConfig.protectedBranches,
      credentialScope: resolved
        ? {
            projectKey: resolved.scope.projectKey,
            credentialNamespace: resolved.scope.credentialNamespace,
            repository: resolved.scope.repository,
          }
        : undefined,
      serializedCoordinator: resolved
        ? buildSerializedCoordinator(github, repositoryPath)
        : defaultSerializedCoordinator,
    };
  }

  async function save(record: MergeQueueLoopRecord, run: RunIdentity) {
    return mergeQueueStore.save(run, record);
  }

  async function finishEvent(run: RunIdentity, index: number, outcome: 'succeeded' | 'failed', detail: string) {
    if (pool && recordEvents) await recordOutcome(pool, run, index, outcome, detail.slice(0, 500), false);
  }

  return {
    async cancelNativeMergeQueue(run: RunIdentity): Promise<CancelNativeMergeQueueResult> {
      const existing = await mergeQueueStore.read(run);
      const serializedExisting = await serializedMergeStore.read(run);
      if (!existing && !serializedExisting) {
        return { status: 'not-queued', detail: 'No native merge queue record exists for the cancelled Run' };
      }
      const delivery = await resolveMergeDelivery(run, existing?.target.url ?? serializedExisting?.target.url, 'write', undefined, true);
      const serializedCancellation = await delivery.serializedCoordinator.cancel(run);
      if (!['not-queued', 'already-terminal'].includes(serializedCancellation.status)) return serializedCancellation;
      const github = delivery.github;
      if (!github) return { status: 'unavailable', detail: 'GitHub merge queue is not configured' };
      if (!existing) return { status: 'not-queued', detail: 'No native merge queue record exists for the cancelled Run' };
      const provider = options.provider ?? githubMergeQueueProvider(github);
      const firstSnapshot = await provider.readPullRequest(existing.target);
      const saveTerminal = async (
        status: 'merged' | 'blocked' | 'failed',
        detail: string,
        mergedSnapshot: MergeQueueSnapshot | null = null,
      ) => {
        const next: MergeQueueLoopRecord = {
          ...existing,
          status,
          detail,
        };
        if (mergedSnapshot) {
          next.mergedRevision = mergedSnapshot.pullRequest.headSha;
          next.mergeCommitSha = mergedSnapshot.pullRequest.mergeCommitSha;
        }
        await mergeQueueStore.save(run, next);
      };
      const mergedResult = async (mergedSnapshot: MergeQueueSnapshot) => {
        const detail = `GitHub confirms PR #${mergedSnapshot.pullRequest.number} merged; Run cancellation arrived after GitHub merged the revision`;
        await saveTerminal('merged', detail, mergedSnapshot);
        return { status: 'already-merged' as const, detail };
      };
      const merged = (current: MergeQueueSnapshot) => current.pullRequest.merged || current.pullRequest.state === 'MERGED';
      if (merged(firstSnapshot)) return mergedResult(firstSnapshot);
      if (firstSnapshot.pullRequest.state === 'CLOSED') {
        const detail = 'Run cancellation reconciliation stopped queue cleanup because the PR was closed without merging';
        await saveTerminal('failed', detail);
        return { status: 'already-terminal', detail };
      }
      const finishDequeued = async (reconciled: boolean) => {
        const detail = `Run cancellation removed revision ${firstSnapshot.pullRequest.headSha} from the native GitHub merge queue${reconciled ? ' after reconciling an uncertain dequeue response' : ''}; any retry requires fresh approval`;
        await saveTerminal('blocked', detail);
        return { status: 'dequeued' as const, detail };
      };
      if (!firstSnapshot.entry) {
        if (firstSnapshot.pullRequest.isInMergeQueue) {
          throw new Error('Run cancellation could not reconcile the native merge queue entry: GitHub reports the PR is queued without entry details');
        }
        if (existing.status === 'blocked' && /^Run cancellation removed revision [0-9a-f]{40}\b/i.test(existing.detail)) {
          return { status: 'dequeued', detail: existing.detail };
        }
        const evaluation = evaluateMergeQueueSnapshot(firstSnapshot, existing.approvedRevision);
        if (evaluation.status === 'stale-head') {
          const detail = `Run cancellation reconciliation found no active queue entry; ${evaluation.detail}`;
          await saveTerminal('failed', detail);
          return { status: 'already-terminal', detail };
        }
        const detail = 'Run cancellation reconciliation found no active native merge queue entry';
        await saveTerminal('blocked', detail);
        return { status: 'not-queued', detail };
      }
      try {
        if (implementationConfig.projectDelivery) {
          await implementationConfig.projectDelivery.assertGitHubWriteAllowed(run, {
            repository: github.repository,
            pullRequestUrl: existing.target.url,
          });
        }
        await provider.dequeuePullRequest({
          pullRequestNodeId: firstSnapshot.pullRequest.nodeId,
          clientMutationId: `${clientMutationId(run, existing.approvedRevision)}-cancel`.slice(0, 120),
        });
      } catch (error) {
        const recovered = await provider.readPullRequest(existing.target);
        if (merged(recovered)) return mergedResult(recovered);
        if (!recovered.entry) {
          if (!recovered.pullRequest.isInMergeQueue) return finishDequeued(true);
          throw new Error('Run cancellation could not reconcile the dequeue response: GitHub still reports merge queue membership without entry details');
        }
        throw error;
      }
      const confirmed = await provider.readPullRequest(existing.target);
      if (merged(confirmed)) return mergedResult(confirmed);
      if (confirmed.entry || confirmed.pullRequest.isInMergeQueue) {
        throw new Error('GitHub dequeuePullRequest completed but GitHub still reports merge queue membership for the approved PR');
      }
      return finishDequeued(false);
    },

    async mergeNativeApprovedPr(run: RunIdentity, index: number, expectedRevision?: string, conflictRound = 0, description?: string): Promise<MergeNativeApprovedPrResult> {
      const descriptionChanged = async () => description !== undefined
        && await implementationConfig.descriptionChanged?.(run, description) === true;
      if (pool && recordEvents) await recordStart(pool, run, index, 'merge-and-deploy', false);
      const approval = await approvalStore.read(run);
      if (!approval?.approvedRevision || !approval.approvedBy || approval.status !== 'approved') {
        return { status: 'configuration-error', detail: 'No current supervisor-approved PR revision exists for the native merge queue' };
      }
      const delivery = await resolveMergeDelivery(run, approval.target.url, 'write');
      const github = delivery.github;
      if (!github) return { status: 'configuration-error', detail: 'GitHub merge queue is not configured' };
      const approvedTarget = approval.target;
      const approvedRevision = approval.approvedRevision;
      if (expectedRevision && !sameSha(expectedRevision, approvedRevision)) {
        return { status: 'stale', detail: `The approved revision changed from ${expectedRevision} to ${approvedRevision} before merge` };
      }
      let record: MergeQueueLoopRecord | null = await mergeQueueStore.read(run);
      if (record?.status === 'merged' && record.mergedRevision && sameSha(record.mergedRevision, approvedRevision)) {
        return {
          status: 'merged',
          detail: record.detail,
          mergeCommitSha: record.mergeCommitSha,
          mergedAt: null,
          record,
        };
      }
      if (record?.status === 'conflict' && sameSha(record.approvedRevision, approvedRevision)) {
        return { status: 'conflict', detail: record.detail, record };
      }

      const provider = options.provider ?? githubMergeQueueProvider(github);
      const firstSnapshot = await provider.readPullRequest(approvedTarget);
      const target = { ...approvedTarget, baseBranch: firstSnapshot.pullRequest.baseBranch };
      const inspection = await provider.inspectTarget(target.baseBranch);
      if (inspection.path !== 'native') {
        const serviceIssue = inspection.issues.find((candidate) => candidate.category === 'service');
        const inconclusiveIssue = inspection.issues.find((candidate) => candidate.category === 'inconclusive');
        const unsupportedIssue = inspection.issues.find((candidate) => candidate.category === 'unsupported');
        if (!serviceIssue && !inconclusiveIssue && unsupportedIssue) {
          if (implementationConfig.projectDelivery) {
            await implementationConfig.projectDelivery.assertGitHubWriteAllowed(run, {
              repository: github.repository,
              pullRequestUrl: target.url,
            });
          }
          const serialized = await delivery.serializedCoordinator.merge(run, index, {
            target,
            approvedRevision,
            approvedBy: approval.approvedBy,
            inspection,
            firstSnapshot,
            conflictRound,
            descriptionChanged,
          });
          if (serialized.status === 'merged') await finishEvent(run, index, 'succeeded', serialized.detail);
          return {
            ...serialized,
            ...(serialized.status === 'blocked' ? { protectionBlocked: true } : {}),
          };
        }
        const issue = serviceIssue ?? inconclusiveIssue ?? inspection.issues[0];
        const status = issue?.category === 'service'
          ? 'service-error'
          : issue?.category === 'inconclusive'
            ? 'uncertain'
            : unsupportedIssue
              ? 'unsupported'
              : 'configuration-error';
        const detail = issue?.detail ?? unsupportedIssue?.detail ?? 'GitHub Merge Queue is not available for the target branch';
        record ??= initialRecord({
          target,
          approvedRevision,
          approvedBy: approval.approvedBy,
          protection: inspection.protection,
        });
        record.target = target;
        record.protection = inspection.protection;
        record.approvedRevision = approvedRevision;
        record.approvedBy = approval.approvedBy;
        record.status = status === 'unsupported' || status === 'configuration-error' ? 'blocked' : 'failed';
        record.detail = detail;
        const stored = await save(record, run);
        if (status === 'service-error' || status === 'uncertain') {
          throw new Error(`Temporary GitHub Merge Queue outcome requires retry: ${detail}`);
        }
        return { status, detail, record: stored };
      }

      record ??= initialRecord({
        target,
        approvedRevision,
        approvedBy: approval.approvedBy,
        protection: inspection.protection,
      });
      record.target = target;
      record.currentRound = Math.max(record.currentRound, conflictRound + 1);
      record.protection = inspection.protection;
      record.approvedRevision = approvedRevision;
      record.approvedBy = approval.approvedBy;
      record.status = 'queued';
      record.detail = 'Approved revision is entering the native GitHub merge queue';
      await save(record, run);

      const context = currentActivityContext();
      let entry: MergeQueueEntrySnapshot | null = null;
      let reconciled = false;
      const evaluateForTarget = (candidate: MergeQueueSnapshot): MergeQueueEvaluation => {
        const evaluated = evaluateMergeQueueSnapshot(candidate, approvedRevision);
        if (candidate.pullRequest.baseBranch !== target.baseBranch) {
          return {
            status: 'uncertain',
            detail: `The PR base branch changed from inspected branch ${target.baseBranch} to ${candidate.pullRequest.baseBranch}; the new target requires revalidation before queueing continues`,
          };
        }
        return evaluated;
      };
      let evaluation = evaluateForTarget(firstSnapshot);
      let queueObserved = 'entry' in evaluation && evaluation.entry !== null;
      const descriptionStale = async (dequeued: boolean): Promise<MergeNativeApprovedPrResult> => {
        record = {
          ...record!,
          status: 'failed',
          detail: `The Task description changed before merge${dequeued ? '; the PR was removed from the merge queue' : ''}`,
        };
        const stored = await save(record, run);
        return { status: 'stale', detail: stored.detail, record: stored };
      };
      // A retry after a dequeue must not put the outdated revision back in the queue.
      if (evaluation.status === 'not-queued' && await descriptionChanged()) return descriptionStale(false);
      if (evaluation.status === 'not-queued') {
        try {
          if (implementationConfig.projectDelivery) {
            await implementationConfig.projectDelivery.assertGitHubWriteAllowed(run, {
              repository: github.repository,
              pullRequestUrl: target.url,
            });
          }
          entry = await provider.enqueuePullRequest({
            pullRequestNodeId: firstSnapshot.pullRequest.nodeId,
            expectedHeadSha: approvedRevision,
            clientMutationId: clientMutationId(run, approvedRevision),
          });
          const confirmed = evaluateForTarget(await provider.readPullRequest(target));
          evaluation = confirmed.status === 'not-queued' ? { status: 'queued', entry } : confirmed;
          queueObserved = true;
        } catch (error) {
          const recovered = evaluateForTarget(await provider.readPullRequest(target));
          if (recovered.status === 'not-queued' || recovered.status === 'uncertain' || recovered.status === 'stale-head' || recovered.status === 'closed-unmerged') {
            throw error;
          }
          reconciled = true;
          evaluation = recovered;
        }
      }

      for (let poll = 0;; poll += 1) {
        context?.heartbeat('Waiting for GitHub Merge Queue');
        if (evaluation.status === 'merged') {
          const mergeDetail = `${evaluation.detail} through the native queue${reconciled ? ' after reconciling an uncertain enqueue response' : ''}`;
          record = appendAttempt({ ...record, status: 'merged', mergedRevision: approvedRevision, mergeCommitSha: evaluation.mergeCommitSha, detail: mergeDetail }, attemptFor({
            record,
            entry,
            outcome: 'merged',
            detail: mergeDetail,
          }));
          record.status = 'merged';
          record.mergedRevision = approvedRevision;
          record.mergeCommitSha = evaluation.mergeCommitSha;
          record.detail = mergeDetail;
          const stored = await save(record, run);
          await finishEvent(run, index, 'succeeded', record.detail);
          return { status: 'merged', detail: record.detail, mergeCommitSha: evaluation.mergeCommitSha, mergedAt: evaluation.mergedAt, record: stored };
        }
        if (evaluation.status === 'conflict') {
          entry = evaluation.entry;
          record.status = 'conflict';
          record.detail = evaluation.detail;
          record = appendAttempt(record, attemptFor({ record, entry, outcome: 'conflict', detail: evaluation.detail }));
          const stored = await save(record, run);
          return { status: 'conflict', detail: evaluation.detail, record: stored };
        }
        if (evaluation.status === 'stale-head') {
          record.status = 'failed';
          record.detail = evaluation.detail;
          const stored = await save(record, run);
          return { status: 'stale', detail: evaluation.detail, record: stored };
        }
        if (evaluation.status === 'closed-unmerged') {
          record.status = 'failed';
          record.detail = evaluation.detail;
          const stored = await save(record, run);
          return { status: 'closed-unmerged', detail: evaluation.detail, record: stored };
        }
        if (evaluation.status === 'uncertain') {
          record.status = 'failed';
          record.detail = evaluation.detail;
          await save(record, run);
          throw new Error(`Uncertain GitHub Merge Queue outcome requires reconciliation retry: ${evaluation.detail}`);
        }
        if (poll >= maxPolls) {
          const detail = 'GitHub Merge Queue did not reach a terminal outcome before the activity timeout; retry reconciles the current PR state before any new enqueue';
          record.status = 'failed';
          record.detail = detail;
          await save(record, run);
          throw new Error(detail);
        }
        if ('entry' in evaluation && evaluation.entry) {
          entry = evaluation.entry;
          queueObserved = true;
        }
        if (evaluation.status === 'not-queued' && queueObserved) {
          const detail = 'GitHub removed the approved PR from the merge queue before merge; failed merge-group checks or changed merge requirements require correction, CI, independent review and renewed approval';
          record.status = 'conflict';
          record.detail = detail;
          record = appendAttempt(record, attemptFor({ record, entry, outcome: 'conflict', detail }));
          const stored = await save(record, run);
          return { status: 'conflict', detail, record: stored };
        }
        record.status = evaluation.status === 'mergeable' ? 'merging' : 'queued';
        record.detail = evaluation.status === 'awaiting-checks'
          ? 'GitHub Merge Queue is waiting for required checks against the combined base'
          : evaluation.status === 'mergeable'
            ? 'GitHub Merge Queue is merging the approved revision'
            : 'The approved revision is waiting in the native GitHub merge queue';
        await save(record, run);
        if (await descriptionChanged()) {
          await provider.dequeuePullRequest({
            pullRequestNodeId: firstSnapshot.pullRequest.nodeId,
            clientMutationId: `${clientMutationId(run, approvedRevision)}-edit`.slice(0, 120),
          });
          evaluation = evaluateForTarget(await provider.readPullRequest(target));
          if (evaluation.status === 'not-queued') return descriptionStale(true);
          if (evaluation.status !== 'merged') throw new Error('GitHub still reports the outdated PR in the merge queue; retry removes it again');
          continue;
        }
        await sleep(5_000);
        evaluation = evaluateForTarget(await provider.readPullRequest(target));
      }
    },

    async finishNativeMergeQueue(
      run: RunIdentity,
      index: number,
      outcome: 'failed' | 'rejected',
      detail: string,
    ): Promise<{ status: 'recorded' }> {
      if (pool && recordEvents) {
        await recordStart(pool, run, index, 'merge-and-deploy', false);
        await recordOutcome(pool, run, index, outcome, detail.slice(0, 500), false);
      }
      await defaultSerializedCoordinator.finish(run, outcome, detail);
      const existing = await mergeQueueStore.read(run);
      if (existing && existing.status !== 'merged') {
        await mergeQueueStore.save(run, {
          ...existing,
          status: existing.status === 'blocked' || outcome === 'rejected' ? 'blocked' : 'failed',
          detail: detail.slice(0, 1_000),
        });
      }
      return { status: 'recorded' };
    },

    async correctMergeQueueConflict(
      run: RunIdentity,
      task: SimulatedTaskInput | undefined,
      produced: { record: TaskPlanRecord },
      input: { round: number; revision: string; detail: string; handoff: string },
      effort: Effort,
      prerequisiteContext?: BuildPrerequisiteContext,
    ): Promise<CorrectMergeQueueConflictResult> {
      const command = implementationConfig.command;
      if (!command || !implementationStore) {
        return { status: 'unavailable', detail: 'Native merge conflict correction is not configured' };
      }
      const implementation = await implementationStore.read(run);
      if (!implementation?.pullRequest || !implementation.branch) {
        return { status: 'unavailable', detail: 'Native implementation state is missing its branch or PR' };
      }
      const delivery = await resolveMergeDelivery(
        run,
        implementation.pullRequest.url,
        'write',
        task?.project?.repository,
      );
      const repositoryPath = delivery.repositoryPath;
      const workspaceRoot = delivery.workspaceRoot;
      const github = delivery.github;
      if (!repositoryPath || !workspaceRoot || !github) {
        return { status: 'unavailable', detail: 'Native merge conflict correction is not configured' };
      }
      const existing = await mergeQueueStore.read(run);
      const serializedRecord = await serializedMergeStore.read(run);
      const serializedExisting = serializedRecord && ['conflict', 'correcting'].includes(serializedRecord.status) ? serializedRecord : null;
      if (existing) {
        await mergeQueueStore.save(run, {
          ...existing,
          status: 'correcting',
          currentRound: Math.max(existing.currentRound, input.round + 1),
          detail: `Merge queue conflict round ${input.round} is back in implementation`,
        });
      }
      if (serializedExisting?.status === 'conflict') {
        await serializedMergeStore.update(run, (current) => ({
          ...current,
          status: 'correcting',
          currentRound: Math.max(current.currentRound, input.round + 1),
          detail: `Serialized merge conflict round ${input.round} is back in implementation`,
        }));
      }
      const finishCorrection = async <T extends CorrectMergeQueueConflictResult>(result: T): Promise<T> => {
        const latest = await mergeQueueStore.read(run);
        if (latest) {
          await mergeQueueStore.save(run, {
            ...latest,
            status: result.status === 'corrected' ? 'correcting' : 'blocked',
            detail: result.status === 'corrected'
              ? `Merge queue conflict round ${input.round} produced corrected head ${result.headSha}; CI, independent review and renewed approval are required`
              : `Merge queue conflict round ${input.round} did not produce an approved correction: ${result.detail}`,
          });
        }
        await serializedMergeStore.update(run, (current) => {
          if (!['conflict', 'correcting'].includes(current.status)) return null;
          return {
            ...current,
            status: result.status === 'corrected' ? 'correcting' : 'blocked',
            detail: result.status === 'corrected'
              ? `Serialized merge conflict round ${input.round} produced corrected head ${result.headSha}; CI, independent review and renewed approval are required`
              : `Serialized merge conflict round ${input.round} did not produce an approved correction: ${result.detail}`,
          };
        });
        return result;
      };
      let pinnedImplementer: PinnedAgentExecution;
      try {
        if (!resolveImplementer) throw new Error('No pinned implementer resolver is configured');
        pinnedImplementer = await resolveImplementer(run, task);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return { status: 'unavailable', detail: `Merge queue conflict correction could not resolve the pinned implementer: ${detail}` };
      }
      const activity = currentActivityContext();
      const heartbeats = setInterval(() => activity?.heartbeat('Merge queue conflict correction'), 1_000);
      heartbeats.unref();
      try {
        const correctionHeadSha = serializedExisting?.mergeHeadSha ?? input.revision;
        const correctionKey = `merge:${input.round}:${correctionHeadSha}`;
        const prerequisite = buildPrerequisiteHandling(implementationConfig, prerequisiteContext, run, 'merge-and-deploy', 9, activity?.cancellationSignal);
        const correction = await implementationRunner({
          run,
          task: {
            ...task,
            title: `${task?.title ?? produced.record.plan.subtasks[0]?.id ?? run.jiraKey} — merge queue conflict correction ${input.round}`.slice(0, 500),
            description: [
              task?.description ?? '',
              serializedExisting
                ? 'You are correcting a serialized merge conflict. Read this handoff first, resolve the conflict with the current target branch on the same branch/PR, and do not add dependencies.'
                : 'You are correcting a GitHub Merge Queue conflict. Read this handoff first, resolve the conflict with the current target branch on the same branch/PR, and do not add dependencies.',
              input.handoff,
            ].filter(Boolean).join('\n\n'),
          },
          plan: produced.record,
          acp: {
            command: pinnedImplementer.command,
            args: pinnedImplementer.args,
            env: correctionAcpEnv(pinnedImplementer.env, effort),
            model: pinnedImplementer.model,
            costModel: pinnedImplementer.costModel,
            costBillingMode: pinnedImplementer.costBillingMode,
            capacityAccount: pinnedImplementer.capacityAccount,
            modelConfigId: pinnedImplementer.modelConfigId,
            modelSelectionMode: pinnedImplementer.agent === 'codex' ? 'exact' : 'family',
            roleContractVersion: pinnedImplementer.roleContractVersion,
            reservedCostMicros: pinnedImplementer.reservedCostMicros,
            modelProvider: pinnedImplementer.modelProvider,
            authorize: pinnedImplementer.authorize,
            toolPermissionPolicy: createRunToolPermissionPolicy(pool, run, 9),
          },
          repositoryPath,
          workspaceRoot,
          ref: implementationConfig.ref,
          correctionHeadSha,
          correctionKey,
          environmentFile: delivery.environmentFile,
          protectedBranches: delivery.protectedBranches,
          github,
          evidenceBaseUrl: implementationConfig.evidenceBaseUrl,
          credentialBrokerCommand: implementationConfig.credentialBrokerCommand,
          credentialScope: delivery.credentialScope,
          projectDelivery: implementationConfig.projectDelivery,
          dependencyApproval: implementation.dependency.approval ? {
            gate: 'dependency-approval',
            revision: implementation.dependency.approval.revision,
            actor: implementation.dependency.approval.actor,
            action: implementation.dependency.approval.action,
            reason: implementation.dependency.approval.reason ?? undefined,
            decidedAt: implementation.dependency.approval.decidedAt,
          } : undefined,
          cancellationSignal: activity?.cancellationSignal,
          buildPrerequisiteProposalsEnabled: prerequisite.enabled,
          mergeTargetBranch: {
            branch: existing?.target.baseBranch ?? serializedExisting?.targetBranch ?? github.baseBranch,
          },
          resume: {
            branch: implementation.branch,
            baseRef: implementation.baseRef,
            checkpoints: resumeCorrectionCheckpoints(implementation, produced.record.planSha256, correctionKey),
            dependency: implementation.dependency,
            modelUsage: implementation.modelUsage,
            pullRequest: implementation.pullRequest,
          },
        }, {
          onConfirmedBuildPrerequisite: prerequisite.onConfirmed,
          artifactRegistrar: async (artifact) => {
            await cancellationStore?.registerRunArtifact(artifact.run, artifact.artifactType, artifact.artifactKey, artifact.detail);
          },
          onCheckpoint: async (checkpoint, state) => {
            const current = await implementationStore.read(run);
            await implementationStore.save(run, {
              status: 'in-progress',
              planSha256: produced.record.planSha256,
              baseRef: state.baseRef,
              branch: state.branch,
              detail: `Merge queue conflict correction ${checkpoint.phase} checkpoint recorded: ${checkpoint.status}`,
              checkpoints: state.checkpoints,
              dependency: {},
              modelUsage: { ...(current?.modelUsage ?? {}), ...state.modelUsage },
              pullRequest: current?.pullRequest ?? null,
            });
          },
        });
        await implementationStore.save(run, {
          status: correction.status,
          planSha256: produced.record.planSha256,
          baseRef: correction.baseRef,
          branch: correction.branch,
          detail: `Merge queue conflict correction: ${correction.detail}`,
          checkpoints: correction.checkpoints,
          dependency: correction.dependency,
          modelUsage: correction.modelUsage,
          pullRequest: correction.pullRequest,
        });
        return correction.status === 'succeeded' && correction.commitSha && correction.commitSha !== input.revision
          ? await finishCorrection({ status: 'corrected', headSha: correction.commitSha, detail: correction.detail })
          : await finishCorrection({ status: 'not-corrected', detail: 'The merge queue conflict correction did not produce a new PR head commit' });
      } catch (error) {
        if (error instanceof ImplementerCancelledError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        return finishCorrection({ status: 'not-corrected', detail: `Merge queue conflict correction failed: ${message.slice(0, 500)}` });
      } finally {
        clearInterval(heartbeats);
      }
    },
  };
}
