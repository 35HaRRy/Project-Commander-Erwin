import { createRunSkillRecorder } from './role-skill-evidence';
import { createRunToolPermissionPolicy } from './tool-permission-store';
import { ApplicationFailure, Context } from '@temporalio/activity';
import type { Pool } from 'pg';
import type { RunIdentity, SimulatedTaskInput, SimulatedVerificationInput, Step } from './contracts';
import { recordOutcome, recordStart } from './events';
import type { Effort } from './triage-rules';
import type { TaskPlanRecord } from './planner-store';
import { pgCancellationStore } from './cancellation-store';
import { runNativeImplementation, type ImplementationGitHubConfig } from './implementation';
import { assertPullRequestRepositoryMatch, type ProjectDeliveryResolver } from './project-delivery';
import { ImplementerCancelledError } from './claude-implementer';
import { pgImplementationStore, resumeCorrectionCheckpoints } from './implementation-store';
import { pgVerificationStore } from './verification-store';
import { githubCiVerificationProvider } from './github-verification';
import { defaultRequiredVerificationChecks, runSimulatedVerificationScenario } from './verification-simulation';
import { resolvePinnedAgentExecution, type PinnedAgentExecution } from './agent-execution';
import {
  runVerificationLoop,
  TransientVerificationError,
  type RequiredVerificationCheck,
  type VerificationLoopRecord,
} from './verification';

export interface BuildPrerequisiteContext { supervisor?: string }

export interface VerificationActivityConfig {
  handleBuildPrerequisite?: (run: RunIdentity, fingerprint: string, supervisor: string | undefined, step: Step, index: number, signal?: AbortSignal) => Promise<string>;
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  repositoryPath?: string;
  workspaceRoot?: string;
  ref?: string;
  environmentFile?: string;
  protectedBranches?: string[];
  github?: ImplementationGitHubConfig;
  evidenceBaseUrl?: string;
  credentialBrokerCommand?: string;
  projectDelivery?: ProjectDeliveryResolver;
  requiredVerificationChecks?: RequiredVerificationCheck[];
  /** Whether the live Task description differs in meaning from the one the PR was planned from. */
  descriptionChanged?: (run: RunIdentity, description: string) => Promise<boolean>;
}

export function buildPrerequisiteHandling(config: VerificationActivityConfig, context: BuildPrerequisiteContext | undefined,
  run: RunIdentity, step: Step, index: number, signal?: AbortSignal) {
  return {
    enabled: context !== undefined,
    onConfirmed: context && config.handleBuildPrerequisite
      ? (fingerprint: string) => config.handleBuildPrerequisite!(run, fingerprint, context.supervisor, step, index, signal)
      : undefined,
  };
}

export interface VerificationProducedTaskPlan {
  record: TaskPlanRecord;
}

function currentActivityContext(): Context | null {
  try {
    return Context.current();
  } catch {
    return null;
  }
}


function verificationHeadSha(record: Pick<VerificationLoopRecord, 'rounds'> | null | undefined): string | null {
  for (const round of [...(record?.rounds ?? [])].reverse()) {
    const headSha = round.assessment?.headSha;
    if (typeof headSha === 'string' && /^[0-9a-f]{40}$/i.test(headSha)) return headSha;
  }
  return null;
}

export function correctionAcpEnv(baseEnv: NodeJS.ProcessEnv | undefined, effort: Effort): NodeJS.ProcessEnv {
  return { ...(baseEnv ?? {}), CLAUDE_CODE_EFFORT_LEVEL: effort };
}

export function createVerificationActivities(pool: Pool, implementationConfig: VerificationActivityConfig = {}) {
  const cancellationStore = pgCancellationStore(pool);
  const implementationStore = pgImplementationStore(pool);
  const verificationStore = pgVerificationStore(pool);
  return {
    async runSimulatedVerification(
      run: RunIdentity,
      index: number,
      input: SimulatedVerificationInput,
    ): Promise<VerificationLoopRecord> {
      await recordStart(pool, run, index, 'verify');
      const persist = async (record: VerificationLoopRecord) => {
        await verificationStore.save(run, {
          mode: 'simulated',
          status: record.status,
          currentRound: record.currentRound,
          baseEffort: record.baseEffort,
          target: record.target,
          requiredChecks: record.requiredChecks,
          rounds: record.rounds,
          detail: record.detail,
          supervisorEscalation: record.supervisorEscalation,
        });
      };
      try {
        const previous = await verificationStore.read(run);
        if (previous?.mode === 'simulated' && (previous.status === 'verified' || previous.status === 'blocked')) {
          await recordOutcome(pool, run, index, previous.status === 'verified' ? 'succeeded' : 'failed', previous.detail);
          return previous;
        }
        const result = await runSimulatedVerificationScenario({ run, scenario: input.scenario, persist, resume: previous });
        await persist(result);
        await recordOutcome(pool, run, index, result.status === 'verified' ? 'succeeded' : 'failed', result.detail);
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await recordOutcome(pool, run, index, 'failed', `Simulated verification failed: ${message.slice(0, 500)}`);
        throw error;
      }
    },
    async verifyNativeChange(
      run: RunIdentity,
      index: number,
      task: SimulatedTaskInput | undefined,
      produced: VerificationProducedTaskPlan,
      baseEffort: Effort,
      forceRefresh = false,
      prerequisiteContext?: BuildPrerequisiteContext,
    ): Promise<VerificationLoopRecord | { status: 'unavailable' }> {
      const command = implementationConfig.command;
      const implementation = await implementationStore.read(run);
      if (!implementation?.pullRequest || !implementation.branch) {
        return { status: 'unavailable' };
      }
      const resolvedDelivery = implementationConfig.projectDelivery
        ? await implementationConfig.projectDelivery.resolveDelivery(run, {
            operation: 'write',
            expectedRepository: task?.project?.repository,
            pullRequestUrl: implementation.pullRequest.url,
            repositoryPath: implementationConfig.repositoryPath,
            workspaceRoot: implementationConfig.workspaceRoot,
            baseBranch: implementationConfig.github?.baseBranch,
            apiUrl: implementationConfig.github?.apiUrl,
            pushRemote: implementationConfig.github?.pushRemote,
            environmentFile: implementationConfig.environmentFile,
            protectedBranches: implementationConfig.protectedBranches,
          })
        : null;
      const repositoryPath = resolvedDelivery?.repositoryPath ?? implementationConfig.repositoryPath;
      const workspaceRoot = resolvedDelivery?.workspaceRoot ?? implementationConfig.workspaceRoot;
      const github = resolvedDelivery?.github ?? implementationConfig.github;
      const environmentFile = resolvedDelivery?.environmentFile ?? implementationConfig.environmentFile;
      const protectedBranches = resolvedDelivery?.protectedBranches ?? implementationConfig.protectedBranches;
      const credentialScope = resolvedDelivery
        ? {
            projectKey: resolvedDelivery.scope.projectKey,
            credentialNamespace: resolvedDelivery.scope.credentialNamespace,
            repository: resolvedDelivery.scope.repository,
          }
        : undefined;
      if (!command || !repositoryPath || !workspaceRoot || !github) return { status: 'unavailable' };
      assertPullRequestRepositoryMatch(github.repository, implementation.pullRequest.url);
      await recordStart(pool, run, index, 'verify', false);
      const target = {
        number: implementation.pullRequest.number,
        url: implementation.pullRequest.url,
        title: implementation.pullRequest.title,
        branch: implementation.branch,
      };
      const requiredChecks = implementationConfig.requiredVerificationChecks?.length
        ? implementationConfig.requiredVerificationChecks
        : defaultRequiredVerificationChecks;
      const persist = async (record: VerificationLoopRecord) => {
        await verificationStore.save(run, {
          mode: 'native',
          status: record.status,
          currentRound: record.currentRound,
          baseEffort: record.baseEffort,
          target: record.target,
          requiredChecks: record.requiredChecks,
          rounds: record.rounds,
          detail: record.detail,
          supervisorEscalation: record.supervisorEscalation,
        });
      };
      const resolveCorrectionImplementer = async (): Promise<PinnedAgentExecution> => {
        try {
          return await resolvePinnedAgentExecution(pool, run, 'implementer', { ...process.env, ...implementationConfig.env }, task, index);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw ApplicationFailure.nonRetryable(detail, 'ImplementerAssignmentInvalid');
        }
      };
      const activity = currentActivityContext();
      const heartbeats = setInterval(() => activity?.heartbeat('CI verification loop'), 1_000);
      heartbeats.unref();
      try {
        const resolveFreshProvider = async () => {
          if (!implementationConfig.projectDelivery) return githubCiVerificationProvider(github);
          const refreshed = await implementationConfig.projectDelivery.resolveDelivery(run, {
            operation: 'read',
            expectedRepository: task?.project?.repository,
            pullRequestUrl: target.url,
            repositoryPath: implementationConfig.repositoryPath,
            workspaceRoot: implementationConfig.workspaceRoot,
            baseBranch: implementationConfig.github?.baseBranch,
            apiUrl: implementationConfig.github?.apiUrl,
            pushRemote: implementationConfig.github?.pushRemote,
            environmentFile: implementationConfig.environmentFile,
            protectedBranches: implementationConfig.protectedBranches,
          });
          return githubCiVerificationProvider(refreshed?.github ?? github);
        };
        const provider = {
          async getCurrentHeadSha(currentTarget: typeof target) {
            return (await resolveFreshProvider()).getCurrentHeadSha(currentTarget);
          },
          async listChecks(headSha: string, currentTarget: typeof target) {
            return (await resolveFreshProvider()).listChecks(headSha, currentTarget);
          },
        };
        const previous = await verificationStore.read(run);
        const previousHeadSha = verificationHeadSha(previous);
        const currentHeadSha = previousHeadSha ? await provider.getCurrentHeadSha(target) : null;
        const previousMatchesCurrentHead = Boolean(previousHeadSha && currentHeadSha === previousHeadSha);
        if (previous?.mode === 'native' && (previous.status === 'verified' || (previous.status === 'blocked' && !forceRefresh)) && previousMatchesCurrentHead) {
          await recordOutcome(pool, run, index, previous.status === 'verified' ? 'succeeded' : 'failed', previous.detail, false);
          return previous;
        }
        const resume = previous?.mode === 'native' && previous.status === 'in-progress' ? previous : null;
        const preservedRounds = previous?.mode === 'native'
          && (previous.status === 'verified' || previous.status === 'blocked')
          && (!previousMatchesCurrentHead || forceRefresh)
          ? previous.rounds
          : [];
        const result = await runVerificationLoop({
          target,
          baseEffort,
          requiredChecks,
          provider,
          preservedRounds,
          allowExtraRound: forceRefresh,
          corrector: async (request) => {
            const pinnedImplementer = await resolveCorrectionImplementer();
            const latest = await implementationStore.read(run);
            if (!latest?.pullRequest || !latest.branch) {
              return { status: 'not-corrected', headSha: null, summary: 'native implementation state is missing its branch or PR' };
            }
            const approval = latest.dependency.approval;
            const correctionKey = `ci:${request.round}:${request.assessment.headSha}`;
            const prerequisite = buildPrerequisiteHandling(implementationConfig, prerequisiteContext, run, 'verify', index, activity?.cancellationSignal);
            const skills = await createRunSkillRecorder(pool, {
              run, index, step: 'verify', roleVersion: pinnedImplementer.roleContractVersion,
              revision: correctionKey, model: pinnedImplementer.model, provider: pinnedImplementer.agent,
            });
            const correction = await runNativeImplementation({
              run,
              skillsVersion: skills.skillsVersion,
              beforeSkillPrompt: skills.invoked,
              afterSkillVerification: skills.verified,
              task: {
                ...task,
                title: `${task?.title ?? produced.record.plan.subtasks[0]?.id ?? run.jiraKey} — CI correction round ${request.round}`.slice(0, 500),
                description: [
                  task?.description ?? '',
                  `You are correcting a failed CI verification at ${request.effort} effort. Read this handoff first, correct the same branch/PR, and do not add dependencies.`,
                  request.handoff,
                ].filter(Boolean).join('\n\n'),
              },
              plan: produced.record,
              acp: {
                command: pinnedImplementer.command,
                args: pinnedImplementer.args,
                env: correctionAcpEnv(pinnedImplementer.env, request.effort),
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
                toolPermissionPolicy: createRunToolPermissionPolicy(pool, run, index),
              },
              repositoryPath,
              workspaceRoot,
              ref: implementationConfig.ref,
              correctionHeadSha: request.assessment.headSha,
              correctionKey,
              environmentFile,
              protectedBranches,
              github,
              evidenceBaseUrl: implementationConfig.evidenceBaseUrl,
              credentialBrokerCommand: implementationConfig.credentialBrokerCommand,
              credentialScope,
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
                branch: latest.branch,
                baseRef: latest.baseRef,
                checkpoints: resumeCorrectionCheckpoints(latest, produced.record.planSha256, correctionKey),
                dependency: latest.dependency,
                modelUsage: latest.modelUsage,
                pullRequest: latest.pullRequest,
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
                  detail: `CI correction ${checkpoint.phase} checkpoint recorded: ${checkpoint.status}`,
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
              detail: correction.detail,
              checkpoints: correction.checkpoints,
              dependency: correction.dependency,
              modelUsage: correction.modelUsage,
              pullRequest: correction.pullRequest,
            });
            return correction.status === 'succeeded' && correction.commitSha && correction.commitSha !== request.assessment.headSha
              ? { status: 'corrected' as const, headSha: correction.commitSha, summary: correction.detail }
              : { status: 'not-corrected' as const, headSha: null, summary: 'The correction did not produce a new PR head commit' };
          },
          supervisor: {
            async surface() {
              // The escalation is durable in verification_runs and exposed through the Run evidence API.
            },
          },
          persist,
          resume,
        });
        await persist(result);
        await recordOutcome(pool, run, index, result.status === 'verified' ? 'succeeded' : 'failed', result.detail, false);
        return result;
      } catch (error) {
        if (error instanceof ImplementerCancelledError || error instanceof TransientVerificationError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const latest = await verificationStore.read(run).catch(() => null);
        if (latest) {
          await verificationStore.save(run, {
            mode: latest.mode,
            status: 'failed',
            currentRound: latest.currentRound,
            baseEffort: latest.baseEffort,
            target: latest.target,
            requiredChecks: latest.requiredChecks,
            rounds: latest.rounds,
            detail: `CI verification failed: ${message.slice(0, 500)}`,
            supervisorEscalation: latest.supervisorEscalation,
          }).catch(() => undefined);
        }
        await recordOutcome(pool, run, index, 'failed', `CI verification failed: ${message.slice(0, 500)}`, false);
        throw ApplicationFailure.nonRetryable(`CI verification failed: ${message}`, 'CiVerificationFailed');
      } finally {
        clearInterval(heartbeats);
      }
    },
    async notifyVerificationEscalation() {
      // Slack delivery overrides this no-op when n8n is configured; persistence remains the durable fallback surface.
    },
  };
}
