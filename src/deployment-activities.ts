import { ApplicationFailure, Context } from '@temporalio/activity';
import type { Pool } from 'pg';
import type { RunIdentity, RunKey, SimulatedTaskInput } from './contracts';
import { recordOutcome, recordStart } from './events';
import type { DecisionOutcome } from './human-decision';
import { pgMergeQueueStore, type MergeQueueStore } from './merge-queue-store';
import { pgSerializedMergeStore, type SerializedMergeStore } from './serialized-merge-store';
import { githubPostMergeProvider, type PostMergeGitHubProvider } from './github-post-merge';
import {
  buildRollbackProposal,
  deploymentIdempotencyKey,
  evaluateDeployEligibility,
  httpDeploymentProvider,
  rollbackIdempotencyKey,
  type DeploymentProvider,
  type DeploymentRunRecord,
  type ProjectDeployConfig,
} from './deployment';
import type { DeploymentActivityConfig } from './deployment-config';
import { pgDeploymentStore, type DeploymentStore } from './deployment-store';

export type DeployConfirmedMergeResult =
  | { status: 'skipped'; duplicate: boolean; detail: string; record: DeploymentRunRecord }
  | { status: 'succeeded'; duplicate: boolean; detail: string; record: DeploymentRunRecord }
  | { status: 'rollback-proposed'; duplicate: boolean; detail: string; record: DeploymentRunRecord }
  | { status: 'unavailable'; detail: string };

export type ExecuteApprovedRollbackResult =
  | { status: 'rolled-back'; duplicate: boolean; detail: string; record: DeploymentRunRecord }
  | { status: 'rollback-failed'; duplicate: boolean; detail: string; record: DeploymentRunRecord };

export interface RecordRollbackRejectionResult {
  status: 'intervention-required';
  duplicate: boolean;
  detail: string;
  record: DeploymentRunRecord;
}

export interface DeploymentActivityOptions {
  store?: DeploymentStore;
  mergeQueueStore?: Pick<MergeQueueStore, 'read'>;
  serializedMergeStore?: Pick<SerializedMergeStore, 'read'>;
  provider?: DeploymentProvider;
  githubProvider?: Pick<PostMergeGitHubProvider, 'confirmMerge'>;
  readMergeCommitSha?: (run: RunKey) => Promise<string | null>;
  now?: () => Date;
  recordEvents?: boolean;
}

function currentActivityContext(): Context | null {
  try {
    return Context.current();
  } catch {
    return null;
  }
}

function deploymentEvidenceUrl(config: DeploymentActivityConfig, run: RunKey): string {
  const base = config.evidenceBaseUrl?.trim().replace(/\/+$/, '');
  const path = `/runs/${encodeURIComponent(run.jiraKey)}/${run.run}/deployment`;
  return base ? `${base}${path}` : `http://127.0.0.1:3000${path}`;
}

export function createDeploymentActivities(
  pool: Pool | null,
  config: DeploymentActivityConfig = {},
  options: DeploymentActivityOptions = {},
) {
  if (!pool && !options.store) {
    throw new Error('createDeploymentActivities requires a PostgreSQL pool or injected DeploymentStore.');
  }
  const store = options.store ?? pgDeploymentStore(pool!);
  const mergeQueueStore = options.mergeQueueStore ?? (pool ? pgMergeQueueStore(pool) : null);
  const serializedMergeStore = options.serializedMergeStore ?? (pool ? pgSerializedMergeStore(pool) : null);
  const now = options.now ?? (() => new Date());
  const provider = options.provider ?? (config.provider ? httpDeploymentProvider(config.provider, fetch, now) : null);
  const githubProvider = options.githubProvider ?? (config.github ? githubPostMergeProvider(config.github) : null);
  const recordEvents = options.recordEvents ?? pool !== null;

  async function projectDeployConfig(run: RunIdentity): Promise<ProjectDeployConfig | null> {
    if (!config.readPilot) return null;
    const record = await config.readPilot(run) as {
      project?: {
        jira?: { projectKey?: unknown };
        deploy?: { enabled?: unknown; target?: unknown };
      };
    } | null;
    if (record?.project?.jira?.projectKey !== run.jiraKey.split('-')[0]) return null;
    const deploy = record.project.deploy;
    if (!deploy || typeof deploy.enabled !== 'boolean') return null;
    return {
      enabled: deploy.enabled,
      target: typeof deploy.target === 'string' && deploy.target.trim() ? deploy.target.trim() : null,
    };
  }

  async function mergeCommitShaForRun(run: RunKey): Promise<string | null> {
    if (options.readMergeCommitSha) return options.readMergeCommitSha(run);
    const queued = await mergeQueueStore?.read(run);
    if (queued?.status === 'merged') {
      if (queued.mergeCommitSha) return queued.mergeCommitSha;
      if (githubProvider && queued.target) {
        const confirmation = await githubProvider.confirmMerge(queued.target);
        if (confirmation.merged && confirmation.mergeCommitSha) return confirmation.mergeCommitSha;
      }
      return null;
    }
    const serialized = await serializedMergeStore?.read(run);
    if (serialized?.status === 'merged') {
      if (serialized.mergeCommitSha) return serialized.mergeCommitSha;
      if (githubProvider && serialized.target) {
        const confirmation = await githubProvider.confirmMerge(serialized.target);
        if (confirmation.merged && confirmation.mergeCommitSha) return confirmation.mergeCommitSha;
      }
      return null;
    }
    return null;
  }

  async function deployConfirmedMerge(
    run: RunIdentity,
    index: number,
    task?: SimulatedTaskInput,
    mergeCommitShaOverride?: string | null,
  ): Promise<DeployConfirmedMergeResult> {
    const existing = await store.read(run);
    if (existing) {
      if (existing.status === 'skipped') {
        return { status: 'skipped', duplicate: true, detail: existing.detail, record: existing };
      }
      if (existing.status === 'succeeded') {
        return { status: 'succeeded', duplicate: true, detail: existing.detail, record: existing };
      }
      if (existing.status === 'rollback-proposed') {
        return { status: 'rollback-proposed', duplicate: true, detail: existing.detail, record: existing };
      }
    }

    const deployConfig = await projectDeployConfig(run);
    const eligibility = evaluateDeployEligibility(task, deployConfig);

    if (!eligibility.shouldDeploy || !eligibility.target) {
      const saved = await store.save(run, {
        status: 'skipped',
        deployRequired: false,
        target: null,
        mergeCommitSha: mergeCommitShaOverride ?? null,
        idempotencyKey: null,
        deployment: null,
        smokeCheck: null,
        rollbackProposal: null,
        rollbackDecision: null,
        rollbackExecution: null,
        recoveryCheck: null,
        interventionRequired: false,
        interventionDetail: null,
        detail: eligibility.reason,
      });
      return { status: 'skipped', duplicate: false, detail: saved.detail, record: saved };
    }

    if (!provider) {
      return { status: 'unavailable', detail: 'Deployment provider is not configured for labelled deployment' };
    }
    const mergeCommitSha = mergeCommitShaOverride ?? await mergeCommitShaForRun(run);
    if (!mergeCommitSha) {
      throw new Error('Confirmed merge commit SHA is not yet available for deployment; retrying');
    }

    const idempotencyKey = deploymentIdempotencyKey(run, eligibility.target, mergeCommitSha);
    const byKey = await store.readByIdempotencyKey(idempotencyKey);
    if (byKey && byKey.jiraKey === run.jiraKey && byKey.run === run.run) {
      if (byKey.status === 'succeeded') {
        return { status: 'succeeded', duplicate: true, detail: byKey.detail, record: byKey };
      }
      if (byKey.status === 'rollback-proposed') {
        return { status: 'rollback-proposed', duplicate: true, detail: byKey.detail, record: byKey };
      }
    }

    currentActivityContext()?.heartbeat(`Deploying ${mergeCommitSha.slice(0, 12)} to ${eligibility.target}`);

    let deploymentResult = existing?.deployment ?? null;
    if (!deploymentResult) {
      await store.save(run, {
        status: 'deploying',
        deployRequired: true,
        target: eligibility.target,
        mergeCommitSha,
        idempotencyKey,
        deployment: null,
        smokeCheck: null,
        rollbackProposal: null,
        rollbackDecision: null,
        rollbackExecution: null,
        recoveryCheck: null,
        interventionRequired: false,
        interventionDetail: null,
        detail: `Deploying ${mergeCommitSha.slice(0, 12)} to ${eligibility.target}`,
      });
      deploymentResult = await provider.deploy({
        run,
        target: eligibility.target,
        revision: mergeCommitSha,
        idempotencyKey,
      });
    }

    if (deploymentResult.status === 'failed') {
      const proposal = buildRollbackProposal({
        run,
        target: eligibility.target,
        failedRevision: mergeCommitSha,
        rollbackToRevision: deploymentResult.previousRevision,
        reason: `Deployment failed: ${deploymentResult.detail}`,
        proposedAt: now().toISOString(),
        evidenceUrl: deploymentEvidenceUrl(config, run),
      });
      const saved = await store.save(run, {
        status: 'rollback-proposed',
        deployRequired: true,
        target: eligibility.target,
        mergeCommitSha,
        idempotencyKey,
        deployment: deploymentResult,
        smokeCheck: null,
        rollbackProposal: proposal,
        rollbackDecision: null,
        rollbackExecution: null,
        recoveryCheck: null,
        interventionRequired: false,
        interventionDetail: null,
        detail: `Deployment to ${eligibility.target} failed; rollback proposed for human approval`,
      });
      return { status: 'rollback-proposed', duplicate: false, detail: saved.detail, record: saved };
    }

    currentActivityContext()?.heartbeat(`Running post-deploy smoke check for ${eligibility.target}`);
    const smokeCheck = await provider.runSmokeCheck({
      run,
      target: eligibility.target,
      revision: mergeCommitSha,
      phase: 'post-deploy',
    });

    if (smokeCheck.status === 'passed') {
      const saved = await store.save(run, {
        status: 'succeeded',
        deployRequired: true,
        target: eligibility.target,
        mergeCommitSha,
        idempotencyKey,
        deployment: deploymentResult,
        smokeCheck,
        rollbackProposal: null,
        rollbackDecision: null,
        rollbackExecution: null,
        recoveryCheck: null,
        interventionRequired: false,
        interventionDetail: null,
        detail: `Deployment to ${eligibility.target} and smoke check succeeded`,
      });
      if (pool && recordEvents) {
        await recordStart(pool, run, index, 'merge-and-deploy', false);
        await recordOutcome(pool, run, index, 'succeeded', saved.detail, false);
      }
      return { status: 'succeeded', duplicate: false, detail: saved.detail, record: saved };
    }

    const proposal = buildRollbackProposal({
      run,
      target: eligibility.target,
      failedRevision: mergeCommitSha,
      rollbackToRevision: deploymentResult.previousRevision,
      reason: `Post-deploy smoke check failed: ${smokeCheck.detail}`,
      proposedAt: now().toISOString(),
      evidenceUrl: deploymentEvidenceUrl(config, run),
    });
    const saved = await store.save(run, {
      status: 'rollback-proposed',
      deployRequired: true,
      target: eligibility.target,
      mergeCommitSha,
      idempotencyKey,
      deployment: deploymentResult,
      smokeCheck,
      rollbackProposal: proposal,
      rollbackDecision: null,
      rollbackExecution: null,
      recoveryCheck: null,
      interventionRequired: false,
      interventionDetail: null,
      detail: `Post-deploy smoke check failed on ${eligibility.target}; rollback proposed for human approval`,
    });
    return { status: 'rollback-proposed', duplicate: false, detail: saved.detail, record: saved };
  }

  async function executeApprovedRollback(
    run: RunIdentity,
    index: number,
    decision: DecisionOutcome,
  ): Promise<ExecuteApprovedRollbackResult> {
    if (decision.action !== 'approve' || !decision.actor.trim()) {
      throw ApplicationFailure.nonRetryable(
        'Rollback execution requires explicit human approval',
        'RollbackApprovalRequired',
      );
    }
    const existing = await store.read(run);
    if (!existing || !existing.rollbackProposal) {
      throw ApplicationFailure.nonRetryable(
        `No rollback proposal exists for ${run.jiraKey} Run ${run.run}`,
        'RollbackProposalMissing',
      );
    }
    if (existing.status === 'rolled-back') {
      return { status: 'rolled-back', duplicate: true, detail: existing.detail, record: existing };
    }
    if (existing.status === 'rollback-failed') {
      return { status: 'rollback-failed', duplicate: true, detail: existing.detail, record: existing };
    }
    if (!provider) {
      throw ApplicationFailure.nonRetryable('Deployment provider is not configured for rollback', 'DeploymentProviderUnavailable');
    }

    const proposal = existing.rollbackProposal;
    const rbKey = rollbackIdempotencyKey(run, proposal.target, proposal.rollbackToRevision);
    const recordedDecision = {
      action: 'approve' as const,
      actor: decision.actor,
      decidedAt: decision.decidedAt,
    };

    currentActivityContext()?.heartbeat(`Executing approved rollback on ${proposal.target}`);
    await store.update(run, (record) => ({
      ...record,
      status: 'rolling-back',
      rollbackDecision: recordedDecision,
      detail: `Rollback approved by ${decision.actor}; executing rollback on ${proposal.target}`,
    }));

    const rollbackExecution = existing.rollbackExecution ?? await provider.rollback({
      run,
      target: proposal.target,
      failedRevision: proposal.failedRevision,
      rollbackToRevision: proposal.rollbackToRevision,
      idempotencyKey: rbKey,
      approvedBy: decision.actor,
    });

    if (rollbackExecution.status === 'failed') {
      const interventionDetail = `Approved rollback on ${proposal.target} failed: ${rollbackExecution.detail}; manual intervention required`;
      const failed = await store.update(run, (record) => ({
        ...record,
        status: 'rollback-failed',
        rollbackDecision: recordedDecision,
        rollbackExecution,
        interventionRequired: true,
        interventionDetail,
        detail: interventionDetail,
      }));
      if (pool && recordEvents) {
        await recordStart(pool, run, index, 'merge-and-deploy', false);
        await recordOutcome(pool, run, index, 'failed', interventionDetail, false);
      }
      return { status: 'rollback-failed', duplicate: false, detail: failed.detail, record: failed };
    }

    currentActivityContext()?.heartbeat(`Verifying service recovery on ${proposal.target}`);
    const recoveryCheck = await provider.runSmokeCheck({
      run,
      target: proposal.target,
      revision: rollbackExecution.restoredRevision,
      phase: 'post-rollback',
    });

    if (recoveryCheck.status === 'passed') {
      const detail = `Rollback approved by ${decision.actor} and recovery verified on ${proposal.target}`;
      const recovered = await store.update(run, (record) => ({
        ...record,
        status: 'rolled-back',
        rollbackDecision: recordedDecision,
        rollbackExecution,
        recoveryCheck,
        interventionRequired: false,
        interventionDetail: null,
        detail,
      }));
      if (pool && recordEvents) {
        await recordStart(pool, run, index, 'merge-and-deploy', false);
        await recordOutcome(pool, run, index, 'failed', detail, false);
      }
      return { status: 'rolled-back', duplicate: false, detail: recovered.detail, record: recovered };
    }

    const interventionDetail = `Rollback executed by ${decision.actor} on ${proposal.target}, but recovery smoke check failed: ${recoveryCheck.detail}; manual intervention required`;
    const failedRecovery = await store.update(run, (record) => ({
      ...record,
      status: 'rollback-failed',
      rollbackDecision: recordedDecision,
      rollbackExecution,
      recoveryCheck,
      interventionRequired: true,
      interventionDetail,
      detail: interventionDetail,
    }));
    if (pool && recordEvents) {
      await recordStart(pool, run, index, 'merge-and-deploy', false);
      await recordOutcome(pool, run, index, 'failed', interventionDetail, false);
    }
    return { status: 'rollback-failed', duplicate: false, detail: failedRecovery.detail, record: failedRecovery };
  }

  async function recordRollbackRejection(
    run: RunIdentity,
    index: number,
    decision: DecisionOutcome,
  ): Promise<RecordRollbackRejectionResult> {
    const existing = await store.read(run);
    if (!existing) {
      throw ApplicationFailure.nonRetryable(
        `No deployment record exists for ${run.jiraKey} Run ${run.run}`,
        'DeploymentRecordMissing',
      );
    }
    if (existing.status === 'intervention-required' && existing.rollbackDecision?.action === 'reject') {
      return { status: 'intervention-required', duplicate: true, detail: existing.detail, record: existing };
    }
    const reason = decision.reason?.trim() || 'No rejection reason provided';
    const interventionDetail = `Rollback rejected by ${decision.actor}: ${reason}; operator intervention required`;
    const saved = await store.update(run, (record) => ({
      ...record,
      status: 'intervention-required',
      rollbackDecision: {
        action: 'reject',
        actor: decision.actor,
        reason,
        decidedAt: decision.decidedAt,
      },
      interventionRequired: true,
      interventionDetail,
      detail: interventionDetail,
    }));
    if (pool && recordEvents) {
      await recordStart(pool, run, index, 'merge-and-deploy', false);
      await recordOutcome(pool, run, index, 'failed', interventionDetail, false);
    }
    return { status: 'intervention-required', duplicate: false, detail: saved.detail, record: saved };
  }

  async function recordDeploymentIntervention(
    run: RunIdentity,
    index: number,
    detail: string,
  ): Promise<RecordRollbackRejectionResult> {
    const interventionDetail = detail.trim().slice(0, 4_000) || 'Deployment requires operator intervention';
    const existing = await store.read(run);
    const saved = existing
      ? await store.update(run, (record) => ({
          ...record,
          status: 'intervention-required',
          interventionRequired: true,
          interventionDetail,
          detail: interventionDetail,
        }))
      : await store.save(run, {
          status: 'intervention-required',
          deployRequired: true,
          target: null,
          mergeCommitSha: null,
          idempotencyKey: null,
          deployment: null,
          smokeCheck: null,
          rollbackProposal: null,
          rollbackDecision: null,
          rollbackExecution: null,
          recoveryCheck: null,
          interventionRequired: true,
          interventionDetail,
          detail: interventionDetail,
        });
    if (pool && recordEvents) {
      await recordStart(pool, run, index, 'merge-and-deploy', false);
      await recordOutcome(pool, run, index, 'failed', interventionDetail, false);
    }
    return { status: 'intervention-required', duplicate: false, detail: saved.detail, record: saved };
  }

  return {
    deployConfirmedMerge,
    executeApprovedRollback,
    recordRollbackRejection,
    recordDeploymentIntervention,
  };
}
