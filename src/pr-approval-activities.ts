import { createRunSkillRecorder } from './role-skill-evidence';
import { createRunToolPermissionPolicy } from './tool-permission-store';
import { Context, sleep as activitySleep } from '@temporalio/activity';
import { resolvePinnedAgentExecution } from './agent-execution';
import type { Pool } from 'pg';
import type { RunIdentity, SimulatedTaskInput } from './contracts';
import { recordOutcome, recordStart } from './events';
import type { DecisionOutcome, DecisionRequest } from './human-decision';
import type { Effort } from './triage-rules';
import type { TaskPlanRecord } from './planner-store';
import { pgTaskPlanStore } from './planner-store';
import { pgCancellationStore } from './cancellation-store';
import { runNativeImplementation } from './implementation';
import { assertPullRequestRepositoryMatch } from './project-delivery';
import { ImplementerCancelledError } from './claude-implementer';
import { pgImplementationStore, resumeCorrectionCheckpoints } from './implementation-store';
import { pgVerificationStore } from './verification-store';
import { pgIndependentReviewStore } from './independent-review-store';
import { githubCiVerificationProvider } from './github-verification';
import { correctionAcpEnv, buildPrerequisiteHandling, type BuildPrerequisiteContext, type VerificationActivityConfig } from './verification-activities';
import {
  assessPrApprovalMergeReadiness,
  createPrApprovalEvidence,
  createPrApprovalRequest,
  independentReviewHeadSha,
  invalidateApprovedRevision,
  invalidatePendingPrApprovalRound,
  invalidatePrApproval,
  latestVerificationHeadSha,
  recordInvalidatedPrApprovalDecision,
  recordPrApprovalDecision,
  rejectedPrApprovalRound,
  rejectionHandoff,
  upsertPrApprovalRound,
  type PrApprovalLoopRecord,
} from './pr-approval';
import { pgPrApprovalStore, type PrApprovalRunRecord } from './pr-approval-store';

export interface PrApprovalProducedTaskPlan {
  record: TaskPlanRecord;
}

export type PreparePrApprovalResult =
  | {
      status: 'ready';
      target: PrApprovalLoopRecord['target'];
      revision: string;
      round: number;
      request: DecisionRequest;
      record: PrApprovalRunRecord;
    }
  | { status: 'unavailable'; detail: string }
  | { status: 'stale'; detail: string };

export type CorrectRejectedPrResult =
  | { status: 'corrected'; headSha: string; detail: string }
  | { status: 'stale' | 'not-corrected' | 'unavailable'; headSha: string | null; detail: string };

export type RecordPrApprovalDecisionResult =
  | { status: 'recorded'; record: PrApprovalRunRecord }
  | { status: 'stale'; detail: string; record: PrApprovalRunRecord };

export type ValidatePrApprovalResult = ReturnType<typeof assessPrApprovalMergeReadiness> & {
  record?: PrApprovalRunRecord;
};

function currentActivityContext(): Context | null {
  try {
    return Context.current();
  } catch {
    return null;
  }
}

function missingEvidenceDetail(parts: string[]): string {
  return `PR approval evidence is unavailable: ${parts.join(', ')}`;
}

export type ValidateNativePrApprovalRevisionResult =
  | { status: 'current'; currentHeadSha: string }
  | { status: 'stale'; currentHeadSha: string; detail: string }
  | { status: 'not-pending'; detail: string };

export function createPrApprovalActivities(pool: Pool, implementationConfig: VerificationActivityConfig = {}) {
  const cancellationStore = pgCancellationStore(pool);
  const implementationStore = pgImplementationStore(pool);
  const verificationStore = pgVerificationStore(pool);
  const reviewStore = pgIndependentReviewStore(pool);
  const planStore = pgTaskPlanStore(pool);
  const approvalStore = pgPrApprovalStore(pool);

  const resolveDeliveryForApproval = async (
    run: RunIdentity,
    pullRequestUrl: string | undefined,
    operation: 'read' | 'write',
    expectedRepository?: string,
  ) => {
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
        })
      : null;
    const github = resolved?.github ?? implementationConfig.github;
    if (github && pullRequestUrl) {
      assertPullRequestRepositoryMatch(github.repository, pullRequestUrl);
    }
    return {
      resolved,
      github,
      repositoryPath: resolved?.repositoryPath ?? implementationConfig.repositoryPath,
      workspaceRoot: resolved?.workspaceRoot ?? implementationConfig.workspaceRoot,
      environmentFile: resolved?.environmentFile ?? implementationConfig.environmentFile,
      protectedBranches: resolved?.protectedBranches ?? implementationConfig.protectedBranches,
      credentialScope: resolved
        ? {
            projectKey: resolved.scope.projectKey,
            credentialNamespace: resolved.scope.credentialNamespace,
            repository: resolved.scope.repository,
          }
        : undefined,
    };
  };

  const validateRevision = async (
    run: RunIdentity,
    revision: string,
  ): Promise<ValidateNativePrApprovalRevisionResult> => {
    const record = await approvalStore.read(run);
    if (!record) return { status: 'not-pending', detail: 'No PR approval record exists.' };
    const pending = record.rounds.find((round) => round.revision === revision && round.status === 'awaiting-decision');
    if (!pending) return { status: 'not-pending', detail: `No awaiting PR approval round exists for revision ${revision}` };
    const { github } = await resolveDeliveryForApproval(run, record.target.url, 'read');
    if (!github) return { status: 'not-pending', detail: 'GitHub CI verification is not configured.' };
    const currentHeadSha = await githubCiVerificationProvider(github).getCurrentHeadSha(record.target);
    if (currentHeadSha === revision) return { status: 'current', currentHeadSha };
    let concurrentlyDecided = false;
    await approvalStore.update(run, (latest) => {
      const stillPending = latest.rounds.find((round) => round.revision === revision && round.status === 'awaiting-decision');
      if (!stillPending) {
        concurrentlyDecided = true;
        return null;
      }
      return invalidatePendingPrApprovalRound(latest, revision, currentHeadSha, new Date());
    });
    if (concurrentlyDecided) {
      return { status: 'not-pending', detail: `No awaiting PR approval round exists for revision ${revision}` };
    }
    return {
      status: 'stale',
      currentHeadSha,
      detail: `The PR head changed from approval revision ${revision} to ${currentHeadSha} before the supervisor decided`,
    };
  };

  const activityPause = async (milliseconds: number) => {
    const context = currentActivityContext();
    if (context) return activitySleep(milliseconds);
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
  };

  return {
    async prepareNativePrApproval(
      run: RunIdentity,
      index: number,
      evidenceBaseUrl: string,
    ): Promise<PreparePrApprovalResult> {
      const [plan, implementation, verification, review, existing] = await Promise.all([
        planStore.readPlan(run),
        implementationStore.read(run),
        verificationStore.read(run),
        reviewStore.read(run),
        approvalStore.read(run),
      ]);
      const { github } = await resolveDeliveryForApproval(run, implementation?.pullRequest?.url, 'read');
      if (!github) return { status: 'unavailable', detail: 'GitHub CI verification is not configured' };
      const missing: string[] = [];
      if (!plan) missing.push('the Task plan');
      if (!implementation?.pullRequest || !implementation.branch) missing.push('the implementation PR');
      if (!verification || verification.mode !== 'native' || verification.status !== 'verified') missing.push('verified CI');
      if (!review || review.mode !== 'native' || review.status !== 'approved') missing.push('the approved independent review');
      if (missing.length) return { status: 'unavailable', detail: missingEvidenceDetail(missing) };

      const target = {
        number: implementation!.pullRequest!.number,
        url: implementation!.pullRequest!.url,
        title: implementation!.pullRequest!.title,
        branch: implementation!.branch!,
      };
      const currentHeadSha = await githubCiVerificationProvider(github).getCurrentHeadSha(target);
      const verifiedHeadSha = latestVerificationHeadSha(verification);
      const reviewedHeadSha = independentReviewHeadSha(review);
      if (!verifiedHeadSha || !reviewedHeadSha || verifiedHeadSha !== reviewedHeadSha) {
        return {
          status: 'stale',
          detail: `CI verified ${verifiedHeadSha ?? 'no complete head'} but independent review covered ${reviewedHeadSha ?? 'no complete head'}; fresh verification and review are required`,
        };
      }
      if (verifiedHeadSha !== currentHeadSha) {
        return {
          status: 'stale',
          detail: `The PR head changed from verified/reviewed revision ${verifiedHeadSha} to ${currentHeadSha}; fresh verification and review are required`,
        };
      }

      await recordStart(pool, run, index, 'human-approval', false);
      const evidence = createPrApprovalEvidence({
        plan: plan!,
        pullRequest: target,
        verification: verification!,
        independentReview: review!,
        headSha: currentHeadSha,
      });
      const upserted = upsertPrApprovalRound(existing, {
        target,
        evidence,
        revision: currentHeadSha,
        now: new Date(),
      });
      const record = await approvalStore.save(run, upserted.record);
      return {
        status: 'ready',
        target,
        revision: currentHeadSha,
        round: upserted.round.round,
        request: createPrApprovalRequest(run, evidence, evidenceBaseUrl, upserted.round.round),
        record,
      };
    },

    async recordNativePrApprovalDecision(
      run: RunIdentity,
      outcome: DecisionOutcome,
    ): Promise<RecordPrApprovalDecisionResult> {
      const existing = await approvalStore.read(run);
      if (!existing) throw new Error('Cannot record a PR approval decision before preparing approval evidence');
      const matchesOutcome = (decision: DecisionOutcome | null | undefined) => decision?.actor === outcome.actor
        && decision.action === outcome.action
        && decision.decidedAt === outcome.decidedAt;
      const prior = existing.rounds.find((round) => round.revision === outcome.revision
        && (outcome.decisionRound === undefined || round.round === outcome.decisionRound))?.decision;
      if (matchesOutcome(prior)) return { status: 'recorded', record: existing };

      const validation = await validateRevision(run, outcome.revision);
      let recorded = false;
      const staleDetail = validation.status === 'current'
        ? `The PR approval round for revision ${outcome.revision} was invalidated before the decision could be applied`
        : validation.detail;
      const stored = await approvalStore.update(run, (current) => {
        const currentPrior = current.rounds.find((round) => round.revision === outcome.revision
          && (outcome.decisionRound === undefined || round.round === outcome.decisionRound))?.decision;
        if (matchesOutcome(currentPrior)) {
          recorded = true;
          return null;
        }
        if (validation.status === 'current') {
          try {
            const applied = recordPrApprovalDecision(current, outcome);
            recorded = true;
            return applied;
          } catch (error) {
            if (!(error instanceof Error) || !error.message.includes('No awaiting PR approval round exists')) throw error;
          }
        }
        return recordInvalidatedPrApprovalDecision(current, outcome);
      });
      if (!stored) throw new Error('PR approval state disappeared while recording the decision');
      return recorded
        ? { status: 'recorded', record: stored }
        : { status: 'stale', detail: staleDetail, record: stored };
    },

    async invalidateNativePrApproval(run: RunIdentity, reason: string): Promise<void> {
      if (!await approvalStore.read(run)) return;
      await approvalStore.update(run, (record) => invalidatePrApproval(record, reason, new Date()));
    },

    async finishNativePrApproval(
      run: RunIdentity,
      index: number,
      outcome: 'approved' | 'rejected',
      detail: string,
    ): Promise<void> {
      await recordOutcome(pool, run, index, outcome === 'rejected' ? 'rejected' : 'succeeded', detail.slice(0, 500), false);
    },

    async correctHumanRejectedNativeChange(
      run: RunIdentity,
      index: number,
      task: SimulatedTaskInput | undefined,
      produced: PrApprovalProducedTaskPlan,
      outcome: DecisionOutcome,
      effort: Effort,
      prerequisiteContext?: BuildPrerequisiteContext,
    ): Promise<CorrectRejectedPrResult> {
      const command = implementationConfig.command;
      const [approvalRecord, implementation] = await Promise.all([approvalStore.read(run), implementationStore.read(run)]);
      if (!approvalRecord || !implementation?.pullRequest || !implementation.branch) {
        return { status: 'unavailable', headSha: null, detail: 'PR approval or implementation state is missing' };
      }
      const delivery = await resolveDeliveryForApproval(
        run,
        implementation.pullRequest.url,
        'write',
        task?.project?.repository,
      );
      const repositoryPath = delivery.repositoryPath;
      const workspaceRoot = delivery.workspaceRoot;
      const github = delivery.github;
      if (!command || !repositoryPath || !workspaceRoot || !github) {
        return { status: 'unavailable', headSha: null, detail: 'Native correction is not configured' };
      }
      assertPullRequestRepositoryMatch(github.repository, approvalRecord.target.url);
      const round = rejectedPrApprovalRound(approvalRecord, outcome);
      const reason = round?.decision?.reason ?? outcome.reason;
      if (!round || !reason) {
        return { status: 'not-corrected', headSha: null, detail: 'The rejected PR approval round or its reason is missing' };
      }
      const handoff = rejectionHandoff({
        target: approvalRecord.target,
        round: round.round,
        revision: outcome.revision,
        reason,
      });
      const currentHeadSha = await githubCiVerificationProvider(github).getCurrentHeadSha(approvalRecord.target);
      const correctionMarker = `Human rejection correction for revision ${outcome.revision}`;
      const correctionStarted = implementation.detail.includes(correctionMarker);
      if (currentHeadSha !== outcome.revision && correctionStarted) {
        return {
          status: 'corrected',
          headSha: currentHeadSha,
          detail: `The PR head already advanced from rejected revision ${outcome.revision} to ${currentHeadSha}; verification and review will assess it`,
        };
      }
      if (currentHeadSha !== outcome.revision && !correctionStarted) {
        return {
          status: 'stale',
          headSha: currentHeadSha,
          detail: `The PR head changed from rejected revision ${outcome.revision} to ${currentHeadSha} before the correction started; fresh verification and review are required`,
        };
      }
      const correctionBaseSha = outcome.revision;
      const correctionKey = `human:${round.round}:${correctionBaseSha}`;
      const activity = currentActivityContext();
      const heartbeats = setInterval(() => activity?.heartbeat('Human rejection correction'), 1_000);
      heartbeats.unref();
      try {
        const approval = implementation.dependency.approval;
        const pinned = await resolvePinnedAgentExecution(pool, run, 'implementer', { ...process.env, ...implementationConfig.env }, task, index);
        const prerequisite = buildPrerequisiteHandling(implementationConfig, prerequisiteContext, run, 'human-approval', index, activity?.cancellationSignal);
        const skills = await createRunSkillRecorder(pool, {
          run, index, step: 'human-approval', roleVersion: pinned.roleContractVersion,
          revision: correctionKey, model: pinned.model, provider: pinned.agent,
        });
        const correction = await runNativeImplementation({
          run,
          skillsVersion: skills.skillsVersion,
          beforeSkillPrompt: skills.invoked,
          afterSkillVerification: skills.verified,
          task: {
            ...task,
            title: `${task?.title ?? produced.record.plan.subtasks[0]?.id ?? run.jiraKey} — human rejection correction ${round.round}`.slice(0, 500),
            description: [
              task?.description ?? '',
              `You are correcting a supervisor rejection. Read this handoff first, correct the same branch/PR, and do not add dependencies.`,
              handoff,
            ].filter(Boolean).join('\n\n'),
          },
          plan: produced.record,
          acp: {
            command: pinned.command,
            args: pinned.args,
            env: correctionAcpEnv(pinned.env, effort),
            model: pinned.model,
            costModel: pinned.costModel,
            costBillingMode: pinned.costBillingMode,
            capacityAccount: pinned.capacityAccount,
            modelConfigId: pinned.modelConfigId,
            modelProvider: pinned.modelProvider,
            modelSelectionMode: pinned.agent === 'codex' ? 'exact' : 'family',
            roleContractVersion: pinned.roleContractVersion,
            reservedCostMicros: pinned.reservedCostMicros,
            authorize: pinned.authorize,
            toolPermissionPolicy: createRunToolPermissionPolicy(pool, run, index),
          },
          repositoryPath,
          workspaceRoot,
          ref: implementationConfig.ref,
          correctionHeadSha: correctionBaseSha,
          correctionKey,
          environmentFile: delivery.environmentFile,
          protectedBranches: delivery.protectedBranches,
          github,
          evidenceBaseUrl: implementationConfig.evidenceBaseUrl,
          credentialBrokerCommand: implementationConfig.credentialBrokerCommand,
          credentialScope: delivery.credentialScope,
          projectDelivery: implementationConfig.projectDelivery,
          dependencyApproval: approval ? {
            gate: 'dependency-approval',
            revision: approval.revision,
            actor: approval.actor,
            action: approval.action,
            reason: approval.reason ?? undefined,
            decidedAt: approval.decidedAt,
          } : undefined,
          cancellationSignal: activity?.cancellationSignal,
          buildPrerequisiteProposalsEnabled: prerequisite.enabled,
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
            await cancellationStore.registerRunArtifact(artifact.run, artifact.artifactType, artifact.artifactKey, artifact.detail);
          },
          onCheckpoint: async (checkpoint, state) => {
            const current = await implementationStore.read(run);
            await implementationStore.save(run, {
              status: 'in-progress',
              planSha256: produced.record.planSha256,
              baseRef: state.baseRef,
              branch: state.branch,
              detail: `${correctionMarker}: ${checkpoint.phase} checkpoint recorded: ${checkpoint.status}`,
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
          detail: `${correctionMarker}: ${correction.detail}`,
          checkpoints: correction.checkpoints,
          dependency: correction.dependency,
          modelUsage: correction.modelUsage,
          pullRequest: correction.pullRequest,
        });
        return correction.status === 'succeeded' && correction.commitSha && correction.commitSha !== correctionBaseSha
          ? { status: 'corrected', headSha: correction.commitSha, detail: correction.detail }
          : { status: 'not-corrected', headSha: null, detail: 'The human rejection correction did not produce a new PR head commit' };
      } catch (error) {
        if (error instanceof ImplementerCancelledError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        return { status: 'not-corrected', headSha: null, detail: `Human rejection correction failed: ${message.slice(0, 500)}` };
      } finally {
        clearInterval(heartbeats);
      }
    },

    async validateNativePrApprovalRevision(
      run: RunIdentity,
      revision: string,
    ): Promise<ValidateNativePrApprovalRevisionResult> {
      return validateRevision(run, revision);
    },

    async watchNativePrApprovalRevision(
      run: RunIdentity,
      revision: string,
    ): Promise<ValidateNativePrApprovalRevisionResult> {
      for (;;) {
        const validation = await validateRevision(run, revision);
        if (validation.status !== 'current') return validation;
        const context = currentActivityContext();
        for (let elapsed = 0; elapsed < 60_000; elapsed += 5_000) {
          context?.heartbeat('Watching the PR head while approval is pending');
          await activityPause(5_000);
        }
      }
    },

    async validateNativePrApproval(run: RunIdentity): Promise<ValidatePrApprovalResult> {
      const record = await approvalStore.read(run);
      if (!record) return { status: 'not-approved', detail: 'No PR approval record exists.' };
      const { github } = await resolveDeliveryForApproval(run, record.target.url, 'read');
      if (!github) return { status: 'not-approved', detail: 'GitHub CI verification is not configured.', record };
      const currentHeadSha = await githubCiVerificationProvider(github).getCurrentHeadSha(record.target);
      const readiness = assessPrApprovalMergeReadiness(record, currentHeadSha);
      if (readiness.status !== 'stale') return { ...readiness, record };
      const invalidated = await approvalStore.save(run, invalidateApprovedRevision(record, currentHeadSha, new Date()));
      return { ...readiness, record: invalidated };
    },
  };
}
