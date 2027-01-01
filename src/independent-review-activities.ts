import { createRunSkillRecorder } from './role-skill-evidence';
import { createRunToolPermissionPolicy } from './tool-permission-store';
import { resolveReviewStandards, reviewStandardsMatch, standardPaths, type StandardPath } from './review-standards';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import type { Pool } from 'pg';
import { decisionStore } from './decision-store';
import type { DecisionOutcome, DecisionRequest } from './human-decision';
import type { RunIdentity, SimulatedTaskInput } from './contracts';
import { recordOutcome, recordStart } from './events';
import type { Tier, Effort } from './triage-rules';
import type { TaskPlanRecord } from './planner-store';
import { pgCancellationStore } from './cancellation-store';
import { runNativeImplementation, type NativeImplementationOptions } from './implementation';
import { assertPullRequestRepositoryMatch } from './project-delivery';
import { ImplementerCancelledError } from './claude-implementer';
import { pgImplementationStore, resumeCorrectionCheckpoints } from './implementation-store';
import { restoreWorkspaceCheckpoint } from './workspace-checkpoint';
import { pgVerificationStore } from './verification-store';
import { githubCiVerificationProvider } from './github-verification';
import { defaultRequiredVerificationChecks } from './verification-simulation';
import { correctionAcpEnv, buildPrerequisiteHandling, type BuildPrerequisiteContext, type VerificationActivityConfig } from './verification-activities';
import { runVerificationLoop, TransientVerificationError, type VerificationLoopRecord } from './verification';
import { ReviewConsentChangedError, ReviewerAccountInterruptedError, runReadOnlyReviewer, ReviewerCancelledError } from './codex-reviewer';
import {
  runIndependentReviewLoop,
  reviewDiscussionRequest,
  validDiscussionDecision,
  type IndependentReviewContext,
  type IndependentReviewLoopRecord,
} from './independent-review';
import { pgIndependentReviewStore } from './independent-review-store';
import { resolvePinnedAgentExecution, resolveReviewerExecution, roleContractFailure, type PinnedAgentExecution } from './agent-execution';
import type { ReviewAuthorization } from './review-consent';
import { readActiveReviewConsent, recordReviewHold, releaseReviewHold } from './review-consent-store';
import { projectKeyFromJiraKey } from './auth';

/** A revoked or expired consent stops the session before its prompt; the next attempt selects again. */
async function assertReviewStillAuthorized(pool: Pool, run: RunIdentity, authorization: ReviewAuthorization): Promise<void> {
  if (!authorization.consentId) return;
  const active = await readActiveReviewConsent(pool, projectKeyFromJiraKey(run.jiraKey));
  if (active?.consentId !== authorization.consentId) throw new ReviewConsentChangedError();
}

export interface IndependentReviewActivityConfig extends VerificationActivityConfig {
  reviewerCommand?: string;
  reviewerArgs?: string[];
  reviewerEnv?: NodeJS.ProcessEnv;
  verificationRunner?: NativeImplementationOptions['verificationRunner'];
}

export interface IndependentReviewProducedTaskPlan {
  record: TaskPlanRecord;
}

function currentActivityContext(): Context | null {
  try {
    return Context.current();
  } catch {
    return null;
  }
}

function effortForTier(tier: Tier): Effort {
  return tier === 'cheap' ? 'low' : tier === 'mid' ? 'medium' : 'high';
}

function latestVerificationHead(record: VerificationLoopRecord | null): string | null {
  return record?.rounds.at(-1)?.assessment.headSha ?? null;
}

function reviewContextHeadSha(ciEvidence: Record<string, unknown>): string | null {
  if (!Array.isArray(ciEvidence.rounds)) return null;
  for (const round of [...ciEvidence.rounds].reverse()) {
    if (typeof round !== 'object' || round === null) continue;
    const assessment = (round as Record<string, unknown>).assessment;
    if (typeof assessment !== 'object' || assessment === null) continue;
    const headSha = (assessment as Record<string, unknown>).headSha;
    if (typeof headSha === 'string' && headSha.trim()) return headSha;
  }
  return null;
}


function independentReviewRecordHeadSha(record: { context: IndependentReviewContext } | null | undefined): string | null {
  const changeEvidence = record?.context.changeEvidence;
  if (typeof changeEvidence === 'object' && changeEvidence !== null) {
    const headSha = (changeEvidence as Record<string, unknown>).headSha;
    if (typeof headSha === 'string' && /^[0-9a-f]{40}$/i.test(headSha)) return headSha;
  }
  const ciEvidence = record?.context.ciEvidence;
  return typeof ciEvidence === 'object' && ciEvidence !== null
    ? reviewContextHeadSha(ciEvidence as Record<string, unknown>)
    : null;
}

function redactSecret(value: string, secret?: string): string {
  return secret ? value.split(secret).join('[redacted]') : value;
}

export function independentReviewGitArgs(cwd: string, args: string[]): string[] {
  const absoluteCwd = resolve(cwd);
  return ['-c', `safe.directory=${absoluteCwd}`, '-C', absoluteCwd, ...args];
}

function gitOutput(args: string[], cwd: string, secret?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', independentReviewGitArgs(cwd, args), { cwd, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp' } });
    let stdout = '';
    let stderr = '';
    let outputLimitHit = false;
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`git ${args[0] ?? 'command'} timed out`));
    }, 30_000);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > 120_000) {
        outputLimitHit = true;
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      if (code === 0 || outputLimitHit) resolve(stdout);
      else reject(new Error(`git ${args[0] ?? 'command'} failed: ${redactSecret(stderr.slice(0, 500), secret)}`));
    });
  });
}

/** Read only regular tracked blobs from the trusted target commit, never the PR worktree. */
export async function collectEffectiveReviewStandards(repositoryPath: string, baseSha: string) {
  if (!/^[0-9a-f]{40}$/i.test(baseSha)) throw new Error('Review standards require a pinned Project base commit.');
  await gitOutput(['cat-file', '-e', `${baseSha}^{commit}`], repositoryPath);
  const files: Partial<Record<StandardPath, string>> = {};
  for (const path of standardPaths) {
    const listing = await gitOutput(['ls-tree', baseSha, '--', path], repositoryPath);
    if (!listing.trim()) continue;
    const match = /^(100644|100755) blob ([0-9a-f]{40})\t([^\r\n]+)\r?\n?$/.exec(listing);
    if (!match || match[3] !== path) throw new Error('Project standard is not a regular tracked file: ' + path);
    const size = Number((await gitOutput(['cat-file', '-s', match[2]], repositoryPath)).trim());
    if (!Number.isSafeInteger(size) || size < 0 || size > 16_384) throw new Error('Project standard exceeds the size limit: ' + path);
    files[path] = await gitOutput(['cat-file', 'blob', match[2]], repositoryPath);
  }
  return resolveReviewStandards(baseSha, files);
}

async function gitDiff(workspace: string, baseRef: string, headSha: string, paths: string[], extraArgs: string[]): Promise<string> {
  const suffix = paths.length ? ['--', ...paths] : [];
  return gitOutput(['diff', ...extraArgs, `${baseRef}...${headSha}`, ...suffix], workspace);
}

export async function collectIndependentReviewChangeEvidence(input: {
  workspace: string;
  baseRef: string;
  headSha: string;
  intendedFiles: string[];
}): Promise<Record<string, unknown>> {
  const stat = await gitDiff(input.workspace, input.baseRef, input.headSha, input.intendedFiles, ['--stat', '--no-ext-diff', '--no-color']);
  const patch = await gitDiff(input.workspace, input.baseRef, input.headSha, input.intendedFiles, ['--no-ext-diff', '--no-color', '--unified=3']);
  const truncated = patch.length > 50_000;
  return {
    baseRef: input.baseRef,
    headSha: input.headSha,
    intendedFiles: input.intendedFiles,
    stat: stat.slice(0, 10_000),
    diff: patch.slice(0, 50_000),
    diffTruncated: truncated,
  };
}

async function lsRemoteBranchHead(input: {
  repositoryPath: string;
  remote: string;
  branch: string;
  secret?: string;
}): Promise<string> {
  const listing = await gitOutput(['ls-remote', '--heads', input.remote, input.branch], input.repositoryPath, input.secret);
  const line = listing.split('\n').find((candidate) => candidate.endsWith(`\trefs/heads/${input.branch}`));
  const headSha = line?.split(/\s+/, 1)[0];
  if (!headSha || !/^[0-9a-f]{40}$/i.test(headSha)) {
    throw new Error(`Remote branch ${input.branch} was not found at ${input.remote}`);
  }
  return headSha;
}

export async function fetchRemoteBranchHead(input: {
  repositoryPath: string;
  remote: string;
  branch: string;
  secret?: string;
}): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const beforeFetch = await lsRemoteBranchHead(input);
    await gitOutput([
      'fetch', '--no-tags', '--no-write-fetch-head', input.remote,
      `refs/heads/${input.branch}`,
    ], input.repositoryPath, input.secret);
    const afterFetch = await lsRemoteBranchHead(input);
    if (beforeFetch !== afterFetch) continue;
    try {
      await gitOutput(['cat-file', '-e', `${afterFetch}^{commit}`], input.repositoryPath);
      return afterFetch;
    } catch {
      // A concurrent rewrite can leave the agreed tip out of the fetched objects; fetch it again.
    }
  }
  throw new Error(`Remote branch ${input.branch} at ${input.remote} did not converge while fetching its head`);
}

export function resumableCorrectionHeadSha(
  record: Pick<IndependentReviewLoopRecord, 'rounds'> | null | undefined,
): string | null {
  for (const round of [...(record?.rounds ?? [])].reverse()) {
    if (round.correction?.status === 'corrected' && round.correction.headSha && !round.verification) {
      return round.correction.headSha;
    }
  }
  return null;
}

/** The reviewed head is stale, but only because this review's own correction replaced it. */
export function correctionProducedHead(
  record: Pick<IndependentReviewLoopRecord, 'rounds'>,
  verifiedHeadSha: string | null,
): boolean {
  return verifiedHeadSha !== null && record.rounds.at(-1)?.correction?.headSha === verifiedHeadSha;
}

/** CI already passed for this exact head, so a retry must not spend another verification round on it. */
export function verifiedNativeHead(
  record: (Pick<VerificationLoopRecord, 'status' | 'rounds'> & { mode: string }) | null,
  headSha: string,
): boolean {
  return record?.mode === 'native' && record.status === 'verified'
    && record.rounds.at(-1)?.assessment.headSha === headSha;
}

export async function fetchVerifiedIndependentReviewHead(input: {
  repositoryPath: string;
  remote: string;
  branch: string;
  headSha: string;
  secret?: string;
}): Promise<string> {
  const remoteHead = await fetchRemoteBranchHead({
    repositoryPath: input.repositoryPath,
    remote: input.remote,
    branch: input.branch,
    secret: input.secret,
  });
  if (remoteHead !== input.headSha) {
    throw new Error(`The PR head changed from verified revision ${input.headSha} to ${remoteHead}; independent review cannot use stale evidence.`);
  }
  return remoteHead;
}

export async function correctionStartedInCheckout(input: {
  workspace: string;
  reviewedHeadSha: string;
  currentHeadSha: string;
}): Promise<boolean> {
  if (input.currentHeadSha === input.reviewedHeadSha) return false;
  try {
    await gitOutput(['merge-base', '--is-ancestor', input.reviewedHeadSha, input.currentHeadSha], input.workspace);
    return true;
  } catch {
    return false;
  }
}

function githubRepositoryParts(repository: string): { owner: string; name: string } {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repository);
  if (!match) throw new Error('github.repository must be a GitHub owner/name.');
  return { owner: match[1], name: match[2] };
}

export async function fetchGitHubPullRequestBaseBranch(input: {
  apiUrl?: string;
  repository: string;
  token: string;
  pullRequestNumber: number;
}): Promise<string> {
  const apiUrl = (input.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const { owner, name } = githubRepositoryParts(input.repository);
  const response = await fetch(`${apiUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${input.pullRequestNumber}`, {
    headers: {
      Authorization: `Bearer ${input.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`GitHub pull request base lookup returned HTTP ${response.status}`);
  const data = await response.json() as { base?: { ref?: unknown } };
  if (typeof data.base?.ref !== 'string' || !data.base.ref.trim()) {
    throw new Error('GitHub pull request base lookup did not include base.ref.');
  }
  return data.base.ref;
}

export async function resolveIndependentReviewBaseRef(input: {
  repositoryPath: string;
  remote: string;
  baseBranch: string;
  secret?: string;
}): Promise<string> {
  return fetchRemoteBranchHead({
    repositoryPath: input.repositoryPath,
    remote: input.remote,
    branch: input.baseBranch,
    secret: input.secret,
  });
}

function tierForEffort(effort: Effort): Tier {
  return effort === 'low' ? 'cheap' : effort === 'medium' ? 'mid' : 'top';
}

export function independentCorrectionAcpEnv(baseEnv: NodeJS.ProcessEnv | undefined, tier: Tier): NodeJS.ProcessEnv {
  return correctionAcpEnv(baseEnv, effortForTier(tier));
}

export function createIndependentReviewActivities(pool: Pool, implementationConfig: IndependentReviewActivityConfig = {}) {
  const cancellationStore = pgCancellationStore(pool);
  const implementationStore = pgImplementationStore(pool);
  const verificationStore = pgVerificationStore(pool);
  const reviewStore = pgIndependentReviewStore(pool);
  return {
    async validateReviewDiscussionDecision(run: RunIdentity, request: DecisionRequest): Promise<boolean> {
      const [record, implementation, verified] = await Promise.all([
        reviewStore.read(run), implementationStore.read(run), verificationStore.read(run),
      ]);
      const pending = record && reviewDiscussionRequest(record, '');
      if (!pending || record?.mode !== 'native' || record.executionId !== run.executionId || pending.gate !== request.gate
        || pending.revision !== request.revision || pending.decisionRound !== request.decisionRound
        || !implementation?.pullRequest || !implementation.branch || !verifiedNativeHead(verified, pending.revision)
        || record.target.number !== implementation.pullRequest.number || record.target.url !== implementation.pullRequest.url
        || record.target.branch !== implementation.branch) return false;
      const resolved = implementationConfig.projectDelivery
        ? await implementationConfig.projectDelivery.resolveDelivery(run, {
          operation: 'read', pullRequestUrl: implementation.pullRequest.url,
          repositoryPath: implementationConfig.repositoryPath, workspaceRoot: implementationConfig.workspaceRoot,
          baseBranch: implementationConfig.github?.baseBranch, apiUrl: implementationConfig.github?.apiUrl,
          pushRemote: implementationConfig.github?.pushRemote, environmentFile: implementationConfig.environmentFile,
          protectedBranches: implementationConfig.protectedBranches,
        }) : null;
      const github = resolved?.github ?? implementationConfig.github;
      if (!github) return false;
      assertPullRequestRepositoryMatch(github.repository, implementation.pullRequest.url);
      const head = await githubCiVerificationProvider(github).getCurrentHeadSha(record.target);
      return head === pending.revision;
    },
    async reviewNativeChange(
      run: RunIdentity,
      index: number,
      task: SimulatedTaskInput | undefined,
      produced: IndependentReviewProducedTaskPlan,
      implementationTier: Tier,
      securitySensitive: boolean,
      forceRefresh = false,
      discussionDecision?: DecisionOutcome,
      prerequisiteContext?: BuildPrerequisiteContext,
    ): Promise<IndependentReviewLoopRecord | { status: 'unavailable'; detail?: string } | { status: 'held' | 'reselect-reviewer' }> {
      const command = implementationConfig.command;
      const reviewerCommand = implementationConfig.reviewerCommand;
      const implementation = await implementationStore.read(run);
      const verified = await verificationStore.read(run);
      const previous = await reviewStore.read(run);
      const verifiedHeadSha = latestVerificationHead(verified);
      const previousHeadSha = previous?.mode === 'native' ? independentReviewRecordHeadSha(previous) : null;
      const previousMatchesVerifiedHead = Boolean(previousHeadSha && verifiedHeadSha && previousHeadSha === verifiedHeadSha);
      const pendingDiscussion = previous && reviewDiscussionRequest(previous, '');
      let acceptedDiscussion: DecisionOutcome | undefined;
      if (discussionDecision) {
        const binding = { ...run, gate: discussionDecision.gate, revision: discussionDecision.revision, decisionRound: discussionDecision.decisionRound };
        const stored = await decisionStore(pool).readHumanDecision(binding);
        const historical = previous?.rounds.some(round => round.discussionDecision?.gate === discussionDecision.gate
          && round.discussionDecision.revision === discussionDecision.revision && round.discussionDecision.decisionRound === discussionDecision.decisionRound);
        const exact = stored && stored.gate === discussionDecision.gate && stored.revision === discussionDecision.revision
          && stored.decisionRound === discussionDecision.decisionRound && stored.actor === discussionDecision.actor
          && stored.action === discussionDecision.action && stored.reason === discussionDecision.reason && stored.decidedAt === discussionDecision.decidedAt;
        if (previous?.executionId !== run.executionId || !exact || (!historical && (!pendingDiscussion
          || !previousMatchesVerifiedHead || !validDiscussionDecision(pendingDiscussion, stored)))) {
          throw ApplicationFailure.nonRetryable('Review discussion decision is stale or not durably authorized', 'ReviewDiscussionDecisionStale');
        }
        if (!historical) acceptedDiscussion = stored;
      }
      const resumeRecord = previous?.mode === 'native' && (previous.status === 'in-progress' || Boolean(acceptedDiscussion))
        && (previousMatchesVerifiedHead || correctionProducedHead(previous, verifiedHeadSha))
        ? previous
        : null;
      const resumedContext = resumeRecord?.context ?? null;
      const initialHeadSha = verifiedHeadSha;
      if (!implementation?.pullRequest || !implementation.branch || !implementation.baseRef || !verified || !initialHeadSha) {
        return { status: 'unavailable' };
      }
      if (!resumedContext && (verified?.status !== 'verified' || verified.mode !== 'native')) {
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
      if (!command || !reviewerCommand || !repositoryPath || !workspaceRoot || !github) return { status: 'unavailable' };
      assertPullRequestRepositoryMatch(github.repository, implementation.pullRequest.url);
      const workspace = join(workspaceRoot, run.jiraKey, String(run.run), 'implementer', 'worktree');
      await recordStart(pool, run, index, 'independent-review', false);
      let implementationAgent: PinnedAgentExecution['agent'];
      let pinnedReviewer: PinnedAgentExecution;
      let reviewAuthorization: ReviewAuthorization;
      try {
        const reviewer = await resolveReviewerExecution(pool, run, securitySensitive ? 'top' : 'mid', process.env, task, index);
        if (reviewer.status === 'held') {
          await recordReviewHold(pool, run, 'independent-review', reviewer.hold);
          return { status: 'held' };
        }
        await releaseReviewHold(pool, run);
        implementationAgent = reviewer.implementationAgent;
        pinnedReviewer = reviewer.execution;
        reviewAuthorization = reviewer.authorization;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        await recordOutcome(pool, run, index, 'failed', detail, false);
        throw ApplicationFailure.nonRetryable(detail, 'ReviewerAssignmentInvalid');
      }
      const pullRequestNumber = implementation.pullRequest.number;
      const target = {
        number: pullRequestNumber,
        url: implementation.pullRequest.url,
        title: implementation.pullRequest.title,
        branch: implementation.branch,
      };
      if (acceptedDiscussion && (previous?.target.number !== target.number || previous.target.url !== target.url
        || previous.target.branch !== target.branch
        || await githubCiVerificationProvider(github).getCurrentHeadSha(target) !== acceptedDiscussion.revision)) {
        throw ApplicationFailure.nonRetryable('Review discussion target changed before correction', 'ReviewDiscussionDecisionStale');
      }
      const resolveCurrentReviewBaseRef = async () => resolveIndependentReviewBaseRef({
        repositoryPath,
        remote: github.pushRemote ?? 'origin',
        baseBranch: await fetchGitHubPullRequestBaseBranch({
          apiUrl: github.apiUrl,
          repository: github.repository,
          token: github.token,
          pullRequestNumber,
        }),
        secret: github.token,
      });
      const requiredChecks = implementationConfig.requiredVerificationChecks?.length
        ? implementationConfig.requiredVerificationChecks
        : defaultRequiredVerificationChecks;
      const ciEvidence = {
        status: verified.status,
        detail: verified.detail,
        currentRound: verified.currentRound,
        requiredChecks: verified.requiredChecks,
        target: verified.target,
        rounds: verified.rounds.map((round) => ({
          round: round.round,
          effort: round.effort,
          assessment: round.assessment,
          correction: round.correction,
        })),
      };
      const context = {
        specification: produced.record.plan.specification,
        acceptanceCriteria: produced.record.plan.acceptanceCriteria,
        ciEvidence,
      };
      const persist = async (record: IndependentReviewLoopRecord) => {
        await reviewStore.save(run, {
          mode: 'native',
          status: record.status,
          currentRound: record.currentRound,
          implementationProvider: record.implementationProvider,
          implementationTier: record.implementationTier,
          reviewerProvider: record.reviewerProvider,
          reviewerTier: record.reviewerTier,
          reviewerModel: record.reviewerModel,
          reviewAuthorization: record.reviewAuthorization,
          target: record.target,
          context: record.context,
          rounds: record.rounds,
          detail: record.detail,
          supervisorEscalation: record.supervisorEscalation,
        });
      };
      const activity = currentActivityContext();
      const heartbeats = setInterval(() => activity?.heartbeat('independent review loop'), 1_000);
      heartbeats.unref();
      let correctionTier: Tier = [...(previous?.rounds ?? [])].reverse().find((round) => round.correction)?.correction?.tier ?? implementationTier;

      const correctImplementation = async (input: {
        round: number;
        effort: Effort;
        handoff: string;
        headSha: string;
        source: 'independent-review' | 'ci-verification';
      }) => {
        const latest = await implementationStore.read(run);
        if (!latest?.pullRequest || !latest.branch) {
          return { status: 'not-corrected' as const, headSha: null, summary: 'native implementation state is missing its branch or PR' };
        }
        const currentHead = (await gitOutput(['rev-parse', 'HEAD'], workspace).catch(() => null))?.trim();
        const correctionStarted = currentHead && currentHead !== input.headSha
          ? await correctionStartedInCheckout({
            workspace,
            reviewedHeadSha: input.headSha,
            currentHeadSha: currentHead,
          })
          : false;
        if (correctionStarted) {
          const remoteHead = await fetchRemoteBranchHead({
            repositoryPath,
            remote: github.pushRemote ?? 'origin',
            branch: latest.branch,
            secret: github.token,
          });
          if (remoteHead !== input.headSha) {
            return {
              status: 'corrected' as const,
              headSha: remoteHead,
              summary: 'The pushed branch already advanced past the reviewed head before this correction retry',
            };
          }
        }
        const approval = latest.dependency.approval;
        const correctionKey = `review:${input.source}:${input.round}:${input.headSha}`;
        // A completed implementation can be reviewed while its account is unavailable.
        // Only an actual correction model call needs current Implementer execution authorization.
        const pinnedImplementer = await resolvePinnedAgentExecution(pool, run, 'implementer', process.env, task, index);
        const prerequisite = buildPrerequisiteHandling(implementationConfig, prerequisiteContext, run, 'independent-review', index, activity?.cancellationSignal);
        const skills = await createRunSkillRecorder(pool, {
          run, index, step: 'independent-review', roleVersion: pinnedImplementer.roleContractVersion,
          revision: correctionKey, model: pinnedImplementer.model, provider: pinnedImplementer.agent,
        });
        const correction = await runNativeImplementation({
          run,
          skillsVersion: skills.skillsVersion,
          beforeSkillPrompt: skills.invoked,
          afterSkillVerification: skills.verified,
          task: {
            ...task,
            title: `${task?.title ?? produced.record.plan.subtasks[0]?.id ?? run.jiraKey} — ${input.source} correction round ${input.round}`.slice(0, 500),
            description: [
              task?.description ?? '',
              `You are correcting blocking ${input.source === 'independent-review' ? 'independent review' : 'CI verification'} findings at ${input.effort} effort. Read this handoff first, correct the same branch/PR in the same Run, and do not add dependencies or create a replacement Task.`,
              input.handoff,
            ].filter(Boolean).join('\n\n'),
          },
          plan: produced.record,
          acp: {
            command: pinnedImplementer.command,
            args: pinnedImplementer.args,
            env: independentCorrectionAcpEnv(pinnedImplementer.env, tierForEffort(input.effort)),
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
          correctionHeadSha: input.headSha,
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
              detail: `${input.source} correction ${checkpoint.phase} checkpoint recorded: ${checkpoint.status}`,
              checkpoints: state.checkpoints,
              dependency: {},
              modelUsage: { ...(current?.modelUsage ?? {}), ...state.modelUsage },
              pullRequest: current?.pullRequest ?? null,
            });
          },
          ...(implementationConfig.verificationRunner ? { verificationRunner: implementationConfig.verificationRunner } : {}),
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
        return correction.status === 'succeeded' && correction.commitSha && correction.commitSha !== input.headSha
          ? { status: 'corrected' as const, headSha: correction.commitSha, summary: correction.detail }
          : { status: 'not-corrected' as const, headSha: null, summary: 'The correction did not produce a new PR head commit' };
      };

      const persistVerification = async (record: VerificationLoopRecord) => {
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

      try {
        const reviewBaseRef = await resolveCurrentReviewBaseRef();
        const initialStandards = await collectEffectiveReviewStandards(repositoryPath, reviewBaseRef);
        const previousStandardsMatch = reviewStandardsMatch(previous?.context.standardsRevision, initialStandards.revision);
        // A correction already pushed before a retry must finish CI even if the base
        // standards changed. Its old rejection remains evidence, not permission to
        // approve; the next fresh Reviewer uses the new target's standards.
        const resumeCorrection = resumableCorrectionHeadSha(resumeRecord) !== null;
        const usableResume = resumeRecord && (previousStandardsMatch || resumeCorrection) ? resumeRecord : null;
        if (acceptedDiscussion && !usableResume) throw ApplicationFailure.nonRetryable('Review discussion standards changed before correction', 'ReviewDiscussionDecisionStale');
        if (previous?.mode === 'native' && previousMatchesVerifiedHead
          && ((previous.status === 'approved' && previousStandardsMatch) || (previous.status === 'blocked' && !acceptedDiscussion && (!forceRefresh || Boolean(pendingDiscussion))))) {
          await fetchVerifiedIndependentReviewHead({
            repositoryPath, remote: github.pushRemote ?? 'origin', branch: implementation.branch,
            headSha: initialHeadSha, secret: github.token,
          });
          if (await resolveCurrentReviewBaseRef() !== reviewBaseRef) {
            throw new Error('The PR target changed while validating cached review standards.');
          }
          if (!pendingDiscussion) await recordOutcome(pool, run, index, previous.status === 'approved' ? 'succeeded' : 'failed', previous.detail, false);
          return previous;
        }
        await fetchVerifiedIndependentReviewHead({
          repositoryPath,
          remote: github.pushRemote ?? 'origin',
          branch: implementation.branch,
          headSha: resumableCorrectionHeadSha(resumeRecord) ?? initialHeadSha,
          secret: github.token,
        });
        const initialChangeEvidence = await collectIndependentReviewChangeEvidence({
          workspace: repositoryPath,
          baseRef: reviewBaseRef,
          headSha: initialHeadSha,
          intendedFiles: produced.record.plan.intendedFiles,
        });
        const result = await runIndependentReviewLoop({
          implementationProvider: implementationAgent,
          implementationTier,
          reviewerProvider: pinnedReviewer.agent,
          reviewerModel: pinnedReviewer.model,
          reviewAuthorization,
          securitySensitive,
          target,
          specification: resumedContext?.specification ?? context.specification,
          acceptanceCriteria: resumedContext?.acceptanceCriteria ?? context.acceptanceCriteria,
          ciEvidence: resumedContext?.ciEvidence ?? ciEvidence,
          changeEvidence: initialChangeEvidence,
          standardsRevision: initialStandards.revision,
          reviewer: {
            review: async (request) => {
              const latestVerification = await verificationStore.read(run);
              const latestImplementation = await implementationStore.read(run);
              const headSha = latestVerificationHead(latestVerification);
              if (!latestVerification || !latestImplementation?.baseRef || !latestImplementation.branch || !headSha || !verifiedNativeHead(latestVerification, headSha)) {
                throw new Error('Review evidence is missing the implementation base ref or verified PR head.');
              }
              const implementationBranch = latestImplementation.branch;
              const assertReviewedHeadCurrent = async () => {
                const remoteHead = await fetchRemoteBranchHead({
                  repositoryPath,
                  remote: github.pushRemote ?? 'origin',
                  branch: implementationBranch,
                  secret: github.token,
                });
                if (remoteHead !== headSha) {
                  throw new Error(`The PR head changed to ${remoteHead} after CI verified ${headSha}; independent review cannot use stale evidence.`);
                }
              };
              await assertReviewedHeadCurrent();
              const revision = latestImplementation.checkpoints.green?.workspaceRevision;
              if (revision?.commitSha !== headSha || latestImplementation.planSha256 !== produced.record.planSha256) {
                throw new Error('Independent review cannot recover a workspace without the verified Git checkpoint.');
              }
              await restoreWorkspaceCheckpoint(repositoryPath, workspace, {
                ...run, repository: github.repository, planSha256: produced.record.planSha256, step: 'implement-green',
              }, revision);
              const roundBaseRef = await resolveCurrentReviewBaseRef();
              const effectiveStandards = await collectEffectiveReviewStandards(repositoryPath, roundBaseRef);
              const changeEvidence = await collectIndependentReviewChangeEvidence({
                workspace,
                baseRef: roundBaseRef,
                headSha,
                intendedFiles: produced.record.plan.intendedFiles,
              });
              const workspaceState = async () => [
                await gitOutput(['rev-parse', 'HEAD'], workspace),
                await gitOutput(['status', '--porcelain', '--untracked-files=all'], workspace),
                await gitOutput(['diff', 'HEAD', '--no-ext-diff', '--no-color'], workspace),
              ].join('\n');
              const stateBeforeReview = await workspaceState();
              const assertWorkspaceUnchanged = async () => {
                if (await workspaceState() !== stateBeforeReview) {
                  throw new Error('The reviewer changed the review workspace; its read-only evidence is invalid.');
                }
              };
              const reviewerSkills = await createRunSkillRecorder(pool, {
                run, index, step: 'independent-review', roleVersion: pinnedReviewer.roleContractVersion,
                revision: JSON.stringify([request.round, headSha]), model: pinnedReviewer.model, provider: pinnedReviewer.agent,
              });
              const reviewed = await runReadOnlyReviewer({
                skillsVersion: reviewerSkills.skillsVersion,
                beforePrompt: () => reviewerSkills.invoked('review'),
                command: pinnedReviewer.command,
                args: pinnedReviewer.agent === 'codex'
                  ? [...(implementationConfig.reviewerArgs ?? []), ...pinnedReviewer.args]
                  : pinnedReviewer.args,
                cwd: workspace,
                env: pinnedReviewer.env,
                model: pinnedReviewer.model,
                costModel: pinnedReviewer.costModel,
                costBillingMode: pinnedReviewer.costBillingMode,
                capacityAccount: pinnedReviewer.capacityAccount,
                modelConfigId: pinnedReviewer.modelConfigId,
                modelSelectionMode: pinnedReviewer.agent === 'codex' ? 'exact' : 'family',
                roleContractVersion: pinnedReviewer.roleContractVersion,
                toolPermissionPolicy: createRunToolPermissionPolicy(pool, run, index),
                reservedCostMicros: pinnedReviewer.reservedCostMicros,
                authorize: async () => {
                  await pinnedReviewer.authorize();
                  await assertReviewStillAuthorized(pool, run, reviewAuthorization);
                },
                request: {
                  ...request,
                  effectiveStandards,
                  ciEvidence: {
                    status: latestVerification.status,
                    detail: latestVerification.detail,
                    currentRound: latestVerification.currentRound,
                    requiredChecks: latestVerification.requiredChecks,
                    target: latestVerification.target,
                    rounds: latestVerification.rounds,
                  },
                  changeEvidence,
                },
                cancellationSignal: activity?.cancellationSignal,
              }).catch(async (error: unknown) => {
                reviewerSkills.verified('review', false);
                // An interrupted session cannot bypass the read-only and head integrity gates.
                if (error instanceof ReviewerAccountInterruptedError) {
                  await assertWorkspaceUnchanged();
                  await assertReviewedHeadCurrent();
                }
                throw error;
              });
              await assertWorkspaceUnchanged();
              await assertReviewedHeadCurrent();
              const postReviewBaseRef = await resolveCurrentReviewBaseRef();
              if (postReviewBaseRef !== roundBaseRef) {
                throw new Error(`The PR target branch advanced to ${postReviewBaseRef} while ${roundBaseRef} was being reviewed; independent review cannot use stale evidence.`);
              }
              reviewerSkills.verified('review', true);
              return reviewed;
            },
          },
          corrector: async (request) => {
            correctionTier = request.toTier;
            const headSha = latestVerificationHead(await verificationStore.read(run));
            if (!headSha) return { status: 'not-corrected', headSha: null, summary: 'verified CI evidence is missing the reviewed PR head' };
            return correctImplementation({
              round: request.round,
              effort: effortForTier(request.toTier),
              handoff: request.handoff,
              headSha,
              source: 'independent-review',
            });
          },
          verifier: async ({ headSha }) => {
            const verificationResume = await verificationStore.read(run);
            if (verifiedNativeHead(verificationResume, headSha)) {
              return { status: 'verified', detail: verificationResume!.detail };
            }
            const result = await runVerificationLoop({
              target,
              baseEffort: effortForTier(correctionTier),
              requiredChecks,
              provider: githubCiVerificationProvider(github),
              corrector: async (ciRequest) => correctImplementation({
                round: ciRequest.round,
                effort: ciRequest.effort,
                handoff: ciRequest.handoff,
                headSha: ciRequest.assessment.headSha,
                source: 'ci-verification',
              }),
              supervisor: {
                async surface() {
                  // Durable escalation is stored in verification_runs and reflected in the independent review evidence.
                },
              },
              persist: persistVerification,
              resume: verificationResume?.mode === 'native' && verificationResume.status === 'in-progress' ? verificationResume : null,
              preservedRounds: verificationResume?.mode === 'native'
                && (verificationResume.status === 'verified' || verificationResume.status === 'blocked')
                ? verificationResume.rounds
                : [],
            });
            await persistVerification(result);
            return result.status === 'in-progress'
              ? { status: 'failed' as const, detail: 'CI verification returned without a terminal result' }
              : { status: result.status, detail: result.detail };
          },
          persist,
          resume: usableResume,
          discussionDecision: acceptedDiscussion,
          preservedRounds: previous?.mode === 'native'
            && ((!previousStandardsMatch && !usableResume) || ((previous.status === 'approved' || previous.status === 'blocked')
            && (!previousMatchesVerifiedHead || forceRefresh)))
            ? previous.rounds
            : [],
          allowExtraRound: forceRefresh || Boolean(previous?.mode === 'native' && previous.status === 'approved' && !previousStandardsMatch),
        });
        await persist(result);
        if (!reviewDiscussionRequest(result, '')) {
          await recordOutcome(pool, run, index, result.status === 'approved' ? 'succeeded' : 'failed', result.detail, false);
        }
        return result;
      } catch (error) {
        if (error instanceof ImplementerCancelledError || error instanceof ReviewerCancelledError || error instanceof TransientVerificationError) throw error;
        if (error instanceof ReviewConsentChangedError) return { status: 'reselect-reviewer' };
        if (error instanceof ReviewerAccountInterruptedError
          && await pinnedReviewer.recordVerifiedAccountInterruption?.()) {
          return { status: 'reselect-reviewer' };
        }
        const message = error instanceof Error ? error.message : String(error);
        const latest = await reviewStore.read(run).catch(() => null);
        if (latest) {
          await reviewStore.save(run, {
            mode: latest.mode,
            status: 'failed',
            currentRound: latest.currentRound,
            implementationProvider: latest.implementationProvider,
            implementationTier: latest.implementationTier,
            reviewerProvider: latest.reviewerProvider,
            reviewerTier: latest.reviewerTier,
            reviewerModel: latest.reviewerModel,
            reviewAuthorization: latest.reviewAuthorization,
            target: latest.target,
            context: latest.context,
            rounds: latest.rounds,
            detail: `Independent review failed: ${message.slice(0, 500)}`,
            supervisorEscalation: latest.supervisorEscalation,
          }).catch(() => undefined);
        }
        await recordOutcome(pool, run, index, 'failed', `Independent review failed: ${message.slice(0, 500)}`, false);
        // An exhausted role ceiling/invalid output is not an infrastructure
        // fault. Do not start a fresh model session by automatically retrying it.
        throw roleContractFailure(error) ?? error;
      } finally {
        clearInterval(heartbeats);
      }
    },
  };
}
