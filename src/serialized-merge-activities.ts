import { Context, sleep as activitySleep } from '@temporalio/activity';
import type { RunIdentity } from './contracts';
import type { MergeQueueInspection, MergeQueueTarget } from './merge-queue';
import type { PrApprovalStore } from './pr-approval-store';
import { assessCiChecks, type CiCheckObservation, type RequiredVerificationCheck } from './verification';
import {
  appendSerializedMergeAttempt,
  initialSerializedMergeRecord,
  MechanicalMergeValidationConfigurationError,
  mechanicalMergeHeadAccepted,
  sameMergeSha,
  serializedMergeConflictHandoff,
  serializedMergeLaneKey,
  serializedMergeProtectionProblem,
  validMergeSha,
  type MechanicalMergeValidator,
  type SerializedMergeLaneRecordInput,
  type SerializedMergeProvider,
  type SerializedMergeRunStatus,
  type SerializedMergeSnapshot,
  type UpdateBranchResult,
} from './serialized-merge';
import type { SerializedMergeRunRecord, SerializedMergeStore } from './serialized-merge-store';

export interface SerializedMergeInput {
  target: MergeQueueTarget;
  approvedRevision: string;
  approvedBy: string;
  inspection: MergeQueueInspection;
  firstSnapshot: SerializedMergeSnapshot;
  conflictRound?: number;
  descriptionChanged?: () => Promise<boolean>;
}

export type SerializedMergeActivityResult =
  | { status: 'merged'; detail: string; mergeCommitSha: string | null; mergedAt: string | null; record: SerializedMergeRunRecord }
  | {
      status: 'conflict' | 'blocked' | 'stale' | 'closed-unmerged' | 'configuration-error';
      detail: string;
      record?: SerializedMergeRunRecord;
      handoff?: string;
    };

export type CancelSerializedMergeResult =
  | { status: 'dequeued' | 'not-queued' | 'already-merged' | 'already-terminal' | 'unavailable'; detail: string };

function currentActivityContext(): Context | null {
  try {
    return Context.current();
  } catch {
    return null;
  }
}

function laneInput(record: SerializedMergeRunRecord | SerializedMergeLaneRecordInput): SerializedMergeLaneRecordInput {
  return {
    laneKey: record.laneKey,
    repository: record.repository,
    targetBranch: record.targetBranch,
    laneStatus: record.laneStatus,
    queuePosition: record.queuePosition,
    status: record.status,
    currentRound: record.currentRound,
    target: record.target,
    protection: record.protection,
    attempts: record.attempts,
    approvedRevision: record.approvedRevision,
    approvedBy: record.approvedBy,
    targetSha: record.targetSha,
    mergeHeadSha: record.mergeHeadSha,
    mergedRevision: record.mergedRevision,
    mergeCommitSha: record.mergeCommitSha,
    detail: record.detail,
  };
}

export function createSerializedMergeCoordinator(options: {
  provider?: SerializedMergeProvider;
  providerFactory?: () => SerializedMergeProvider;
  approvalStore: PrApprovalStore;
  store: SerializedMergeStore;
  repository: string;
  sleep?: (milliseconds: number) => Promise<void>;
  maxCiPolls?: number;
  maxTargetRefreshes?: number;
  lanePollMs?: number;
  ciPollMs?: number;
  validateMechanicalMerge?: MechanicalMergeValidator;
}) {
  const sleep = options.sleep ?? (async (milliseconds: number) => {
    const context = currentActivityContext();
    if (context) return activitySleep(milliseconds);
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
  });
  const validateMechanicalMerge = options.validateMechanicalMerge ?? (async () => false);

  async function mechanicalHeadAccepted(input: {
    record: SerializedMergeRunRecord;
    currentHeadSha: string;
    previousHeadSha: string;
    targetSha: string;
    parents: string[];
  }): Promise<boolean> {
    if (!mechanicalMergeHeadAccepted(input)) return false;
    return validateMechanicalMerge({
      currentHeadSha: input.currentHeadSha,
      previousHeadSha: input.previousHeadSha,
      targetSha: input.targetSha,
      targetBranch: input.record.targetBranch,
      pullRequestBranch: input.record.target.branch,
    });
  }

  function checksForProtection(protection: SerializedMergeRunRecord['protection']): RequiredVerificationCheck[] {
    return protection.requiredChecks.map((check) => ({ name: check.context, kind: 'tests' as const, appId: check.appId }));
  }

  function terminalUnsuccessfulRequiredCheck(input: {
    headSha: string;
    requiredChecks: readonly RequiredVerificationCheck[];
    observations: readonly CiCheckObservation[];
  }): { name: string; conclusion: string; detail: string } | null {
    for (const required of input.requiredChecks) {
      const current = input.observations
        .filter((observation) => observation.name?.trim().toLowerCase() === required.name.trim().toLowerCase())
        .filter((observation) => required.appId == null || observation.appId === required.appId)
        .filter((observation) => observation.headSha && sameMergeSha(observation.headSha, input.headSha))
        .sort((left, right) => {
          const time = (value?: string | null) => {
            const parsed = value ? Date.parse(value) : 0;
            return Number.isFinite(parsed) ? parsed : 0;
          };
          return time(left.observedAt) - time(right.observedAt);
        })
        .at(-1);
      const conclusion = current?.conclusion?.trim().toLowerCase() ?? '';
      if (['timed_out', 'startup_failure', 'cancelled'].includes(conclusion)) {
        return {
          name: required.name,
          conclusion,
          detail: current?.detail?.trim() || `${required.name} ended as ${conclusion}`,
        };
      }
    }
    return null;
  }

  async function inspectProtection(github: SerializedMergeProvider, branch: string): Promise<{
    inspection: MergeQueueInspection;
    problem: string | null;
  }> {
    const inspection = await github.inspectTarget(branch);
    const temporaryIssue = inspection.issues.find((issue) => issue.category === 'service')
      ?? inspection.issues.find((issue) => issue.category === 'inconclusive');
    if (temporaryIssue) {
      throw new Error(`Temporary GitHub protection probe outcome requires retry: ${temporaryIssue.detail}`);
    }
    return { inspection, problem: serializedMergeProtectionProblem(inspection) };
  }
  const maxCiPolls = options.maxCiPolls ?? 120;
  const maxTargetRefreshes = options.maxTargetRefreshes ?? 8;
  const lanePollMs = options.lanePollMs ?? 5_000;
  const ciPollMs = options.ciPollMs ?? 5_000;

  function provider(): SerializedMergeProvider {
    const resolved = options.provider ?? options.providerFactory?.();
    if (!resolved) throw new Error('Serialized merge GitHub provider is not configured');
    return resolved;
  }

  async function finish(
    run: RunIdentity,
    record: SerializedMergeRunRecord | SerializedMergeLaneRecordInput,
    input: {
      status: SerializedMergeRunStatus;
      laneStatus: 'completed' | 'released';
      detail: string;
      outcome: string;
      mergeHeadSha?: string | null;
      mergedRevision?: string | null;
      mergeCommitSha?: string | null;
    },
  ): Promise<SerializedMergeRunRecord> {
    const base = laneInput(record);
    const withOutcome = {
      ...base,
      status: input.status,
      laneStatus: input.laneStatus,
      detail: input.detail.slice(0, 1_000),
      mergeHeadSha: input.mergeHeadSha === undefined ? base.mergeHeadSha : input.mergeHeadSha,
      mergedRevision: input.mergedRevision === undefined ? base.mergedRevision : input.mergedRevision,
      mergeCommitSha: input.mergeCommitSha === undefined ? base.mergeCommitSha : input.mergeCommitSha,
    } satisfies SerializedMergeLaneRecordInput;
    const withAttempt = appendSerializedMergeAttempt(withOutcome, {
      outcome: input.outcome,
      detail: input.detail,
      mergeHeadSha: withOutcome.mergeHeadSha,
    }) as SerializedMergeLaneRecordInput;
    withAttempt.status = input.status;
    withAttempt.laneStatus = input.laneStatus;
    return options.store.finish(run, withAttempt);
  }

  async function saveProgress(run: RunIdentity, record: SerializedMergeRunRecord): Promise<SerializedMergeRunRecord> {
    const updated = await options.store.update(run, () => laneInput(record));
    if (!updated) throw new Error('Serialized merge state disappeared while the lane was active');
    return updated;
  }

  async function conflictResult(
    run: RunIdentity,
    record: SerializedMergeRunRecord,
    detail: string,
  ): Promise<SerializedMergeActivityResult> {
    const handoff = serializedMergeConflictHandoff({
      target: record.target,
      revision: record.approvedRevision,
      detail,
      round: record.currentRound,
    });
    const stored = await finish(run, record, {
      status: 'conflict',
      laneStatus: 'released',
      detail,
      outcome: 'conflict',
    });
    return { status: 'conflict', detail, record: stored, handoff };
  }

  async function mergedResult(
    run: RunIdentity,
    record: SerializedMergeRunRecord,
    snapshot: SerializedMergeSnapshot,
    mergeHeadSha: string,
    reconciled: boolean,
  ): Promise<SerializedMergeActivityResult> {
    const detail = `GitHub confirms PR #${snapshot.pullRequest.number} merged through the serialized fallback${reconciled ? ' after reconciling an uncertain merge response' : ''}`;
    const stored = await finish(run, record, {
      status: 'merged',
      laneStatus: 'completed',
      detail,
      outcome: 'merged',
      mergeHeadSha,
      mergedRevision: mergeHeadSha,
      mergeCommitSha: snapshot.pullRequest.mergeCommitSha,
    });
    return {
      status: 'merged',
      detail,
      mergeCommitSha: snapshot.pullRequest.mergeCommitSha,
      mergedAt: snapshot.pullRequest.mergedAt,
      record: stored,
    };
  }

  async function staleResult(
    run: RunIdentity,
    record: SerializedMergeRunRecord,
    detail: string,
  ): Promise<SerializedMergeActivityResult> {
    const stored = await finish(run, record, {
      status: 'failed',
      laneStatus: 'released',
      detail,
      outcome: 'stale',
    });
    return { status: 'stale', detail, record: stored };
  }

  async function attemptActiveMerge(
    run: RunIdentity,
    initial: SerializedMergeRunRecord,
    github: SerializedMergeProvider,
    descriptionChanged: SerializedMergeInput['descriptionChanged'],
  ): Promise<SerializedMergeActivityResult> {
    let record = initial;
    const context = currentActivityContext();
    let requiredChecks = checksForProtection(record.protection);

    for (let targetRefresh = 0; targetRefresh < maxTargetRefreshes; targetRefresh += 1) {
      context?.heartbeat('Revalidating the serialized merge target');
      let snapshot = await github.readPullRequest(record.target);
      if (snapshot.pullRequest.merged || snapshot.pullRequest.state === 'MERGED') {
        const mergedHead = record.mergeHeadSha ?? record.approvedRevision;
        return mergedResult(run, record, snapshot, mergedHead, true);
      }
      if (snapshot.pullRequest.state === 'CLOSED') {
        const detail = `PR #${snapshot.pullRequest.number} was closed without merging`;
        const stored = await finish(run, record, {
          status: 'failed', laneStatus: 'released', detail, outcome: 'closed-unmerged',
        });
        return { status: 'closed-unmerged', detail, record: stored };
      }
      if (snapshot.pullRequest.baseBranch !== record.targetBranch) {
        return staleResult(
          run,
          record,
          `The PR base branch changed from serialized merge target ${record.targetBranch} to ${snapshot.pullRequest.baseBranch}; retargeting requires reassessment before merge`,
        );
      }

      const currentHead = snapshot.pullRequest.headSha;
      if (!sameMergeSha(currentHead, record.approvedRevision)) {
        if (record.mergeHeadSha && sameMergeSha(currentHead, record.mergeHeadSha)) {
          // A previous attempt created this mechanical target-merge head and persisted it before stopping.
        } else {
          const branchForRecovery = await github.readTargetBranch(record.targetBranch);
          const previousHead = record.mergeHeadSha ?? record.approvedRevision;
          const parents = await github.readCommitParents(currentHead);
          const recoveryTargetShas = [record.targetSha, branchForRecovery.sha].filter((value): value is string => Boolean(value));
          let recoveryAccepted = false;
          for (const targetSha of recoveryTargetShas) {
            recoveryAccepted = await mechanicalHeadAccepted({
              record,
              currentHeadSha: currentHead,
              previousHeadSha: previousHead,
              targetSha,
              parents,
            });
            if (recoveryAccepted) break;
          }
          if (!recoveryAccepted) {
            return staleResult(
              run,
              record,
              `The PR head changed from approved revision ${record.approvedRevision} to ${currentHead} without a recorded mechanical target merge`,
            );
          }
          record = { ...record, mergeHeadSha: currentHead };
          record = await saveProgress(run, record);
        }
      }

      const targetBeforeUpdate = await github.readTargetBranch(record.targetBranch);
      if (!sameMergeSha(record.targetSha ?? '', targetBeforeUpdate.sha)) {
        record = { ...record, targetSha: targetBeforeUpdate.sha };
        record = await saveProgress(run, record);
      }
      const previousHead = currentHead;
      let update: UpdateBranchResult;
      try {
        update = await github.mergeTargetIntoPullRequestBranch({
          targetBranch: targetBeforeUpdate.name,
          targetSha: targetBeforeUpdate.sha,
          pullRequestBranch: record.target.branch,
          commitMessage: `Merge ${targetBeforeUpdate.name} before serialized merge of PR #${record.target.number}`,
        });
      } catch (error) {
        const reconciled = await github.readPullRequest(record.target);
        if (!sameMergeSha(reconciled.pullRequest.headSha, previousHead)) {
          const parents = await github.readCommitParents(reconciled.pullRequest.headSha);
          let uncertainUpdateAccepted = false;
          for (const targetSha of [record.targetSha, targetBeforeUpdate.sha].filter((value): value is string => Boolean(value))) {
            uncertainUpdateAccepted = await mechanicalHeadAccepted({
              record,
              currentHeadSha: reconciled.pullRequest.headSha,
              previousHeadSha: previousHead,
              targetSha,
              parents,
            });
            if (uncertainUpdateAccepted) break;
          }
          if (uncertainUpdateAccepted) {
            update = { status: 'merged', sha: reconciled.pullRequest.headSha };
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }

      if (update.status === 'conflict') {
        const targetAfterConflict = await github.readTargetBranch(record.targetBranch);
        if (!sameMergeSha(targetAfterConflict.sha, targetBeforeUpdate.sha)) {
          record = {
            ...record,
            detail: `Target branch ${record.targetBranch} moved from ${targetBeforeUpdate.sha} to ${targetAfterConflict.sha} while the pinned update conflicted; retrying the current target before correction`,
          };
          record = await saveProgress(run, record);
          continue;
        }
        return conflictResult(run, record, `GitHub could not merge ${record.targetBranch} into the PR branch: ${update.detail}`);
      }

      let mergeHead = previousHead;
      if (update.status === 'merged') {
        if (!validMergeSha(update.sha)) throw new Error(`GitHub returned invalid updated PR head ${update.sha}`);
        const updatedParents = await github.readCommitParents(update.sha);
        const exactMechanicalMerge = await mechanicalHeadAccepted({
          record,
          currentHeadSha: update.sha,
          previousHeadSha: previousHead,
          targetSha: targetBeforeUpdate.sha,
          parents: updatedParents,
        });
        if (!exactMechanicalMerge) {
          return staleResult(
            run,
            record,
            `GitHub updated the PR branch to ${update.sha}, but that head is not the exact mechanical merge of approved implementation head ${previousHead} and pinned target ${targetBeforeUpdate.sha}; fresh review and approval are required`,
          );
        }
        mergeHead = update.sha;
        record = {
          ...record,
          status: 'merging',
          mergeHeadSha: mergeHead,
          detail: `Target branch ${record.targetBranch} was merged into the PR branch; waiting for required checks on ${mergeHead}`,
        };
        record = await saveProgress(run, record);
      } else if (record.mergeHeadSha && sameMergeSha(record.mergeHeadSha, currentHead)) {
        mergeHead = record.mergeHeadSha;
      } else {
        record = {
          ...record,
          status: 'merging',
          mergeHeadSha: mergeHead,
          detail: `Waiting for required checks on approved head ${mergeHead}`,
        };
        record = await saveProgress(run, record);
      }

      let ciPassed = false;
      let ciObservations: Awaited<ReturnType<SerializedMergeProvider['listChecks']>> = [];
      for (let poll = 0; poll < maxCiPolls && !ciPassed; poll += 1) {
        context?.heartbeat('Waiting for required checks on the serialized merge head');
        const current = await github.readPullRequest(record.target);
        if (current.pullRequest.merged || current.pullRequest.state === 'MERGED') {
          return mergedResult(run, record, current, mergeHead, true);
        }
        if (!sameMergeSha(current.pullRequest.headSha, mergeHead)) {
          return staleResult(
            run,
            record,
            `The PR head changed from serialized merge candidate ${mergeHead} to ${current.pullRequest.headSha} while checks were running`,
          );
        }
        ciObservations = await github.listChecks(mergeHead, record.target);
        const assessment = assessCiChecks({ headSha: mergeHead, requiredChecks, observations: ciObservations });
        if (assessment.status === 'passed') {
          ciPassed = true;
          break;
        }
        if (assessment.status === 'failed') {
          return conflictResult(
            run,
            record,
            `Required checks failed on the combined serialized merge head ${mergeHead}: ${assessment.failures.map((failure) => `${failure.name}: ${failure.detail}`).join(' | ')}`,
          );
        }
        const terminalCheck = terminalUnsuccessfulRequiredCheck({ headSha: mergeHead, requiredChecks, observations: ciObservations });
        if (terminalCheck) {
          return conflictResult(
            run,
            record,
            `Required check ${terminalCheck.name} ended as ${terminalCheck.conclusion} on the combined serialized merge head ${mergeHead}: ${terminalCheck.detail}`,
          );
        }
        record = {
          ...record,
          detail: `Waiting for required checks on serialized merge head ${mergeHead}: ${assessment.retryReasons.join(' | ') || 'checks are pending'}`,
        };
        record = await saveProgress(run, record);
        await sleep(ciPollMs);
      }
      if (!ciPassed) {
        throw new Error(`Required checks did not pass on serialized merge head ${mergeHead} before the activity limit; retry continues from the durable lane`);
      }

      const targetAfterChecks = await github.readTargetBranch(record.targetBranch);
      if (!sameMergeSha(targetAfterChecks.sha, targetBeforeUpdate.sha)) {
        record = {
          ...record,
          detail: `Target branch ${record.targetBranch} moved from ${targetBeforeUpdate.sha} to ${targetAfterChecks.sha} while checks ran; updating the PR branch again`,
        };
        record = await saveProgress(run, record);
        continue;
      }

      snapshot = await github.readPullRequest(record.target);
      if (snapshot.pullRequest.merged || snapshot.pullRequest.state === 'MERGED') {
        return mergedResult(run, record, snapshot, mergeHead, true);
      }
      if (snapshot.pullRequest.baseBranch !== record.targetBranch) {
        return staleResult(
          run,
          record,
          `The PR base branch changed from serialized merge target ${record.targetBranch} to ${snapshot.pullRequest.baseBranch} before merge; retargeting requires reassessment`,
        );
      }
      if (!sameMergeSha(snapshot.pullRequest.headSha, mergeHead)) {
        return staleResult(
          run,
          record,
          `The PR head changed from CI-verified serialized merge candidate ${mergeHead} to ${snapshot.pullRequest.headSha} before merge`,
        );
      }

      const mergeProtection = await inspectProtection(github, record.targetBranch);
      if (mergeProtection.problem) {
        const detail = `GitHub cannot enforce the required serialized merge protections immediately before merge: ${mergeProtection.problem}`;
        const stored = await finish(run, record, {
          status: 'blocked', laneStatus: 'released', detail, outcome: 'blocked', mergeHeadSha: mergeHead,
        });
        return { status: 'blocked', detail, record: stored };
      }
      requiredChecks = checksForProtection(mergeProtection.inspection.protection);
      record = { ...record, protection: mergeProtection.inspection.protection };
      record = await saveProgress(run, record);
      const finalAssessment = assessCiChecks({ headSha: mergeHead, requiredChecks, observations: ciObservations });
      if (finalAssessment.status === 'failed') {
        return conflictResult(
          run,
          record,
          `Required checks failed on the combined serialized merge head ${mergeHead}: ${finalAssessment.failures.map((failure) => `${failure.name}: ${failure.detail}`).join(' | ')}`,
        );
      }
      if (finalAssessment.status !== 'passed') {
        throw new Error(`Required checks changed or became pending on serialized merge head ${mergeHead}; retry reassesses the updated protection requirements`);
      }

      if (await descriptionChanged?.()) return staleResult(run, record, 'The Task description changed before merge');
      context?.heartbeat('Merging the verified serialized merge head');
      let direct;
      try {
        direct = await github.mergePullRequest({
          number: record.target.number,
          headSha: mergeHead,
          commitTitle: `Merge PR #${record.target.number}: ${record.target.title}`.slice(0, 250),
          commitMessage: `Serialized merge approved by ${record.approvedBy}; approved implementation revision ${record.approvedRevision}; merge head ${mergeHead}.`,
        });
      } catch (error) {
        const reconciled = await github.readPullRequest(record.target);
        if (reconciled.pullRequest.merged || reconciled.pullRequest.state === 'MERGED') {
          return mergedResult(run, record, reconciled, mergeHead, true);
        }
        throw error;
      }

      if (direct.status === 'merged') {
        const confirmed = await github.readPullRequest(record.target);
        if (confirmed.pullRequest.merged || confirmed.pullRequest.state === 'MERGED') {
          return mergedResult(run, record, confirmed, mergeHead, false);
        }
        throw new Error('GitHub reported a successful direct merge but the PR is not merged on reconciliation');
      }
      if (direct.status === 'head-mismatch') {
        const reconciled = await github.readPullRequest(record.target);
        if (reconciled.pullRequest.merged || reconciled.pullRequest.state === 'MERGED') {
          return mergedResult(run, record, reconciled, mergeHead, true);
        }
        if (!sameMergeSha(reconciled.pullRequest.headSha, mergeHead)) {
          return staleResult(
            run,
            record,
            `GitHub rejected the expected merge head ${mergeHead}; current head is ${reconciled.pullRequest.headSha}: ${direct.detail}`,
          );
        }
        throw new Error(`GitHub rejected the unchanged expected merge head ${mergeHead}; reconcile before retrying: ${direct.detail}`);
      }
      if (direct.status === 'conflict') {
        const branchNow = await github.readTargetBranch(record.targetBranch);
        if (!sameMergeSha(branchNow.sha, targetBeforeUpdate.sha)) continue;
        return conflictResult(run, record, `GitHub direct merge reported a conflict after branch validation: ${direct.detail}`);
      }
      const detail = `GitHub branch protection blocked the serialized direct merge: ${direct.detail}`;
      const stored = await finish(run, record, {
        status: 'blocked', laneStatus: 'released', detail, outcome: 'blocked', mergeHeadSha: mergeHead,
      });
      return { status: 'blocked', detail, record: stored };
    }

    throw new Error(`Target branch ${record.targetBranch} kept moving during ${maxTargetRefreshes} serialized merge refreshes; retry reconciles the current state`);
  }

  return {
    async merge(run: RunIdentity, index: number, input: SerializedMergeInput): Promise<SerializedMergeActivityResult> {
      void index;
      if (!validMergeSha(input.approvedRevision)) throw new Error('Serialized merge requires a full approved head SHA.');
      const approval = await options.approvalStore.read(run);
      if (!approval?.approvedRevision || !approval.approvedBy || approval.status !== 'approved') {
        return { status: 'configuration-error', detail: 'No current supervisor-approved PR revision exists for the serialized merge fallback' };
      }
      if (!sameMergeSha(approval.approvedRevision, input.approvedRevision)) {
        return { status: 'stale', detail: `The approved revision changed from ${input.approvedRevision} to ${approval.approvedRevision} before merge` };
      }
      const github = provider();
      const existing = await options.store.read(run);
      const requestedTargetBranch = input.firstSnapshot.pullRequest.baseBranch ?? input.inspection.branch;
      const targetBranch = existing && ['waiting', 'active'].includes(existing.laneStatus)
        ? existing.targetBranch
        : requestedTargetBranch;
      const target = { ...input.target, baseBranch: targetBranch };
      const laneKey = serializedMergeLaneKey(options.repository, targetBranch);
      if (existing?.status === 'merged' && existing.mergedRevision) {
        return {
          status: 'merged',
          detail: existing.detail,
          mergeCommitSha: existing.mergeCommitSha,
          mergedAt: null,
          record: existing,
        };
      }
      if (existing?.status === 'conflict' && sameMergeSha(existing.approvedRevision, input.approvedRevision)) {
        return {
          status: 'conflict',
          detail: existing.detail,
          record: existing,
          handoff: serializedMergeConflictHandoff({
            target: existing.target,
            revision: existing.approvedRevision,
            detail: existing.detail,
            round: existing.currentRound,
          }),
        };
      }

      let base = initialSerializedMergeRecord({
        laneKey,
        repository: options.repository,
        targetBranch,
        target,
        approvedRevision: input.approvedRevision,
        approvedBy: input.approvedBy,
        protection: input.inspection.protection,
        conflictRound: input.conflictRound,
      });
      if (existing) {
        const sameLane = existing.laneKey === laneKey && existing.targetBranch === targetBranch;
        base = {
          ...base,
          attempts: existing.attempts,
          targetSha: sameLane ? existing.targetSha : null,
          mergeHeadSha: sameLane && sameMergeSha(existing.approvedRevision, input.approvedRevision) ? existing.mergeHeadSha : null,
          queuePosition: existing.queuePosition,
        };
      }

      const protectionProblem = serializedMergeProtectionProblem(input.inspection);
      if (protectionProblem) {
        const detail = `Serialized merge fallback cannot run because GitHub-enforced protections are unavailable: ${protectionProblem}`;
        const stored = await finish(run, base, {
          status: 'blocked', laneStatus: 'released', detail, outcome: 'blocked',
        });
        return { status: 'blocked', detail, record: stored };
      }

      let record = await options.store.enqueue(run, {
        ...base,
        status: 'queued',
        laneStatus: 'waiting',
        detail: 'Waiting for the serialized merge lane',
      });
      while (record.laneStatus === 'waiting') {
        currentActivityContext()?.heartbeat('Waiting for the serialized merge lane');
        await sleep(lanePollMs);
        const refreshed = await options.store.refreshAdmission(run);
        if (!refreshed) throw new Error('Serialized merge lane state disappeared while waiting');
        record = refreshed;
      }
      if (record.laneStatus !== 'active') {
        throw new Error(`Serialized merge lane entered unexpected state ${record.laneStatus}`);
      }
      record = {
        ...record,
        status: 'merging',
        detail: 'Serialized merge lane acquired; revalidating the PR, target branch and protections',
      };
      record = await saveProgress(run, record);

      const currentProtection = await inspectProtection(github, record.targetBranch);
      const currentInspection = currentProtection.inspection;
      const activeProtectionProblem = currentProtection.problem;
      if (activeProtectionProblem) {
        const detail = `Serialized merge fallback cannot run because GitHub-enforced protections are unavailable: ${activeProtectionProblem}`;
        const stored = await finish(run, record, {
          status: 'blocked', laneStatus: 'released', detail, outcome: 'blocked',
        });
        return { status: 'blocked', detail, record: stored };
      }
      record = { ...record, protection: currentInspection.protection };
      record = await saveProgress(run, record);
      try {
        return await attemptActiveMerge(run, record, github, input.descriptionChanged);
      } catch (error) {
        if (!(error instanceof MechanicalMergeValidationConfigurationError)) throw error;
        const detail = `Serialized merge cannot validate the mechanical target merge in this environment: ${error.message}`;
        const latestRecord = await options.store.read(run) ?? record;
        const stored = await finish(run, latestRecord, {
          status: 'failed', laneStatus: 'released', detail, outcome: 'configuration-error',
        });
        return { status: 'configuration-error', detail, record: stored };
      }
    },

    async cancel(run: RunIdentity): Promise<CancelSerializedMergeResult> {
      const existing = await options.store.read(run);
      if (!existing) return { status: 'not-queued', detail: 'No serialized merge lane record exists for the cancelled Run' };
      if (!['waiting', 'active'].includes(existing.laneStatus)) {
        return { status: 'already-terminal', detail: 'The serialized merge lane is already terminal' };
      }
      let github: SerializedMergeProvider;
      try {
        github = provider();
      } catch {
        return { status: 'unavailable', detail: 'Serialized merge GitHub provider is not configured' };
      }
      const snapshot = await github.readPullRequest(existing.target);
      if (snapshot.pullRequest.merged || snapshot.pullRequest.state === 'MERGED') {
        const detail = `GitHub confirms PR #${snapshot.pullRequest.number} merged before serialized merge cancellation`;
        await finish(run, existing, {
          status: 'merged',
          laneStatus: 'completed',
          detail,
          outcome: 'merged',
          mergedRevision: existing.mergeHeadSha ?? existing.approvedRevision,
          mergeCommitSha: snapshot.pullRequest.mergeCommitSha,
        });
        return { status: 'already-merged', detail };
      }
      const detail = 'Run cancellation released the serialized merge lane before GitHub merged the PR';
      await finish(run, existing, {
        status: 'blocked', laneStatus: 'released', detail, outcome: 'cancelled',
      });
      return { status: 'dequeued', detail };
    },

    async finish(run: RunIdentity, outcome: 'failed' | 'rejected', detail: string): Promise<{ status: 'recorded' }> {
      const existing = await options.store.read(run);
      if (existing && existing.status !== 'merged') {
        await options.store.finish(run, {
          ...laneInput(existing),
          status: existing.status === 'blocked' || outcome === 'rejected' ? 'blocked' : 'failed',
          laneStatus: ['completed', 'released'].includes(existing.laneStatus) ? existing.laneStatus : 'released',
          detail: detail.slice(0, 1_000),
        });
      }
      return { status: 'recorded' };
    },
  };
}
