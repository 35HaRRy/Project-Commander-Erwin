import { jiraTaskReference, pgTaskIdentityStore, pgTrackerStepCommentStore } from './task-tracker';
import { createHash } from 'node:crypto';
import { ApplicationFailure, CancelledFailure, Context, sleep as activitySleep } from '@temporalio/activity';
import { Pool, type PoolClient } from 'pg';
import type { RunIdentity, RunKey, SimulatedTaskInput } from './contracts';
import { readTimeline as readStoredTimeline, recordOutcome, recordStart } from './events';
import type { ImplementationGitHubConfig } from './implementation';
import { assertPullRequestRepositoryMatch, type ProjectDeliveryResolver } from './project-delivery';
import { pgVerificationStore, type VerificationStore } from './verification-store';
import { pgIndependentReviewStore, type IndependentReviewStore } from './independent-review-store';
import { pgPrApprovalStore, type PrApprovalStore } from './pr-approval-store';
import { pgMergeQueueStore, type MergeQueueStore } from './merge-queue-store';
import { pgSerializedMergeStore, type SerializedMergeStore } from './serialized-merge-store';
import { pgAgentTaskProposalStore, type AgentTaskProposalStore } from './agent-task-proposals';
import {
  buildPostMergeMetrics,
  deliveryJiraStatus,
  documentationChangesForFiles,
  ingestConfirmedMerge,
  renderRunSummary,
  retroProposalLinks,
  type BudgetMetricReservation,
  type ConfirmedMergeEvent,
  type PostMergeDeployment,
  type PostMergeRecord,
  type TimelineMetricEvent,
  type HumanWaitMetricRecord,
} from './post-merge';
import { pgPostMergeStore, type PostMergeStore } from './post-merge-store';
import { toPostMergeDeployment } from './deployment';
import { pgDeploymentStore, type DeploymentStore } from './deployment-store';
import { validJiraBaseUrl } from './post-merge-config';
import {
  githubPostMergeProvider,
  jiraPostMergeClient,
  type JiraPostMergeClient,
  type JiraPostMergeConfig,
  type PostMergeGitHubProvider,
  type FetchLike,
  type JiraPostMergeHooks,
} from './github-post-merge';

export interface PostMergeActivityConfig {
  github?: ImplementationGitHubConfig;
  projectDelivery?: ProjectDeliveryResolver;
  jira?: Omit<JiraPostMergeConfig, 'baseUrl'> & { baseUrl?: string };
  evidenceBaseUrl?: string;
  readPilot?: (run?: RunIdentity) => Promise<unknown>;
  jiraFetch?: FetchLike;
  fencePool?: Pick<Pool, 'connect'>;
}

export type CompletePostMergeResult =
  | { status: 'summarized'; duplicate: boolean; detail: string; record: PostMergeRecord }
  | { status: 'unavailable'; detail: string };

export type CloseMergedRunResult =
  | { status: 'closed'; duplicate: boolean; detail: string; record: PostMergeRecord }
  | { status: 'unavailable'; detail: string };

export interface PostMergeSpendProjection {
  projectedPostCloseSpendMicros: number;
}

export interface PostMergeActivityOptions {
  postMergeStore?: PostMergeStore;
  deploymentStore?: Pick<DeploymentStore, 'read'>;
  mergeQueueStore?: MergeQueueStore;
  serializedMergeStore?: Pick<SerializedMergeStore, 'read'>;
  verificationStore?: Pick<VerificationStore, 'read'>;
  independentReviewStore?: Pick<IndependentReviewStore, 'read'>;
  prApprovalStore?: Pick<PrApprovalStore, 'read'>;
  agentTaskProposalStore?: Pick<AgentTaskProposalStore, 'list'>;
  provider?: PostMergeGitHubProvider;
  jira?: JiraPostMergeClient;
  jiraFetch?: FetchLike;
  readTimeline?: (run: RunKey) => Promise<TimelineMetricEvent[]>;
  readBudgetReservations?: (run: RunKey) => Promise<BudgetMetricReservation[]>;
  readReadyAt?: (run: RunKey, intakeStartedAt?: string) => Promise<string | null>;
  readHumanWaits?: (run: RunIdentity) => Promise<HumanWaitMetricRecord[]>;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => Date;
  maxDeploymentPolls?: number;
  deploymentPollMs?: number;
  recordEvents?: boolean;
}

function currentActivityContext(): Context | null {
  try {
    return Context.current();
  } catch {
    return null;
  }
}

function jiraActivityHooks(): JiraPostMergeHooks {
  return {
    progress() {
      currentActivityContext()?.heartbeat('Jira post-merge close request');
    },
    cancellationSignal() {
      return currentActivityContext()?.cancellationSignal;
    },
    throwIfCancelled() {
      const context = currentActivityContext();
      if (context?.cancellationSignal.aborted) {
        throw new CancelledFailure('Jira post-merge close was cancelled');
      }
    },
  };
}

function includesDeployLabel(task?: SimulatedTaskInput): boolean {
  return task?.labels?.some((label) => label.trim().toLowerCase() === 'deploy') === true;
}

async function connectCloseFenceClient(fencePool: Pick<Pool, 'connect'>): Promise<PoolClient> {
  const context = currentActivityContext();
  if (context?.cancellationSignal.aborted) throw new CancelledFailure('Jira post-merge close was cancelled');
  const connectPromise = fencePool.connect();
  if (!context) return connectPromise;
  const signal = context.cancellationSignal;
  let onCancel: (() => void) | undefined;
  const cancellation = new Promise<never>((_resolve, reject) => {
    onCancel = () => reject(new CancelledFailure('Jira post-merge close was cancelled'));
    signal.addEventListener('abort', onCancel, { once: true });
  });
  try {
    return await Promise.race([connectPromise, cancellation]);
  } catch (error) {
    if (signal.aborted) void connectPromise.then((client) => client.release(), () => undefined);
    throw error;
  } finally {
    if (onCancel) signal.removeEventListener('abort', onCancel);
  }
}

function summaryUrl(config: PostMergeActivityConfig, run: RunKey): string {
  const base = config.evidenceBaseUrl?.trim().replace(/\/+$/, '');
  if (!base) return `urn:pc-erwin:run-summary:${encodeURIComponent(run.jiraKey)}:${run.run}`;
  return `${base}/runs/${encodeURIComponent(run.jiraKey)}/${run.run}/post-merge`;
}

export function createPostMergeActivities(
  pool: Pool | null,
  config: PostMergeActivityConfig = {},
  options: PostMergeActivityOptions = {},
) {
  if (!pool && (!options.postMergeStore || !options.mergeQueueStore)) {
    throw new Error('createPostMergeActivities requires a PostgreSQL pool or injected stores.');
  }
  const postMergeStore = options.postMergeStore ?? pgPostMergeStore(pool!);
  const deploymentStore = options.deploymentStore ?? (pool ? pgDeploymentStore(pool) : null);
  const mergeQueueStore = options.mergeQueueStore ?? pgMergeQueueStore(pool!);
  const serializedMergeStore = options.serializedMergeStore ?? (pool ? pgSerializedMergeStore(pool) : null);
  const verificationStore = options.verificationStore ?? (pool ? pgVerificationStore(pool) : null);
  const independentReviewStore = options.independentReviewStore ?? (pool ? pgIndependentReviewStore(pool) : null);
  const prApprovalStore = options.prApprovalStore ?? (pool ? pgPrApprovalStore(pool) : null);
  const agentTaskProposalStore = options.agentTaskProposalStore ?? (pool ? pgAgentTaskProposalStore(pool) : null);
  const provider = options.provider ?? (config.github ? githubPostMergeProvider(config.github) : null);
  const fencePool = config.fencePool ?? pool;
  const staticJira = options.jira ?? (config.jira?.baseUrl
    ? jiraPostMergeClient({ ...config.jira, baseUrl: config.jira.baseUrl }, options.jiraFetch ?? config.jiraFetch, jiraActivityHooks())
    : null);
  const recordEvents = options.recordEvents ?? pool !== null;
  const now = options.now ?? (() => new Date());
  const maxDeploymentPolls = options.maxDeploymentPolls ?? 2_880;
  const deploymentPollMs = options.deploymentPollMs ?? 30_000;
  const sleep = options.sleep ?? (async (milliseconds: number) => {
    const context = currentActivityContext();
    if (context) return activitySleep(milliseconds);
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
  });


  async function jiraForRun(run: RunIdentity): Promise<JiraPostMergeClient | null> {
    if (staticJira) return staticJira;
    if (!config.jira) return null;
    if (!config.readPilot) {
      throw ApplicationFailure.nonRetryable('Jira post-merge close requires project routing when JIRA_BASE_URL is not static', 'JiraProjectConfigurationInvalid');
    }
    const record = await config.readPilot(run) as {
      version?: number;
      project?: { jira?: { baseUrl?: unknown; projectKey?: unknown; cloudId?: unknown } };
      readiness?: { canAcceptWork?: boolean; jiraCloudId?: unknown };
    } | null;
    const pilot = record?.project?.jira;
    const projectKey = run.jiraKey.split('-')[0];
    if (record?.version !== 1 || typeof pilot?.baseUrl !== 'string' || pilot.projectKey !== projectKey) {
      throw ApplicationFailure.nonRetryable(`Jira post-merge close has no valid admitted project routing for ${projectKey}`, 'JiraProjectConfigurationInvalid');
    }
    const pilotCloudId = pilot.cloudId !== undefined ? pilot.cloudId : record.readiness?.jiraCloudId;
    const cloudId = pilotCloudId === null ? undefined : pilotCloudId ?? config.jira.cloudId;
    if (cloudId !== undefined && (typeof cloudId !== 'string'
      || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(cloudId))) {
      throw ApplicationFailure.nonRetryable('The admitted project has an invalid Jira cloud ID', 'JiraProjectConfigurationInvalid');
    }
    return jiraPostMergeClient({
      baseUrl: validJiraBaseUrl(pilot.baseUrl),
      authorization: config.jira.authorization,
      runField: config.jira.runField,
      ...(cloudId ? { cloudId } : {}),
    }, options.jiraFetch ?? config.jiraFetch, jiraActivityHooks());
  }

  function closeFenceKey(run: RunKey): [number, number] {
    const digest = createHash('sha256').update(`post-merge-close:${run.jiraKey}:${run.run}`).digest();
    return [digest.readInt32BE(0), digest.readInt32BE(4)];
  }

  async function acquireCloseFence(run: RunKey): Promise<{ client: PoolClient; release: () => Promise<void> } | null> {
    if (!fencePool || typeof fencePool.connect !== 'function') return null;
    const client = await connectCloseFenceClient(fencePool);
    const key = closeFenceKey(run);
    try {
      if (currentActivityContext()?.cancellationSignal.aborted) {
        throw new CancelledFailure('Jira post-merge close was cancelled');
      }
      const { rows } = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock($1, $2) AS acquired',
        key,
      );
      if (rows[0]?.acquired !== true) throw new Error('The PostgreSQL advisory close fence is held by another post-merge execution');
    } catch (error) {
      client.release();
      throw error;
    }
    return {
      client,
      async release() {
        try {
          await client.query('SELECT pg_advisory_unlock($1, $2)', key);
        } finally {
          client.release();
        }
      },
    };
  }

  async function timeline(run: RunKey): Promise<TimelineMetricEvent[]> {
    if (options.readTimeline) return options.readTimeline(run);
    if (!pool) return [];
    const rows = await readStoredTimeline(pool, run);
    return rows.map((row) => ({ step: row.step, outcome: row.outcome, occurredAt: new Date(row.occurredAt).toISOString() }));
  }

  async function budgetReservations(run: RunKey): Promise<BudgetMetricReservation[]> {
    if (options.readBudgetReservations) return options.readBudgetReservations(run);
    if (!pool) return [];
    const { rows } = await pool.query<{ actual_cost_micros: string | number | null }>(
      `SELECT actual_cost_micros FROM step_budget_reservations
       WHERE jira_key = $1 AND run = $2 AND status = 'settled'`,
      [run.jiraKey, run.run],
    );
    return rows.map((row) => ({ actualCostMicros: row.actual_cost_micros === null ? null : Number(row.actual_cost_micros) }));
  }


  async function readyAt(run: RunKey, intakeStartedAt?: string): Promise<string | null> {
    if (options.readReadyAt) return options.readReadyAt(run, intakeStartedAt);
    if (!pool) return null;
    if (intakeStartedAt) {
      const readyEvents = await pool.query<{ ready_at: string }>(
        `SELECT detail->>'occurredAt' AS ready_at
         FROM task_scheduler_events
         WHERE event = 'jira-blocker-updated'
           AND detail->>'jiraKey' = $1
           AND detail->>'status' = 'ready'
           AND detail->>'transitionedTo' = 'ready'
           AND (detail->>'occurredAt')::timestamptz <= $2::timestamptz
         ORDER BY (detail->>'occurredAt')::timestamptz DESC
         LIMIT 1`,
        [run.jiraKey, intakeStartedAt],
      );
      const value = readyEvents.rows[0]?.ready_at;
      if (value) return new Date(value).toISOString();
      const observedReady = await pool.query<{ ready_at: string }>(
        `SELECT detail->>'occurredAt' AS ready_at
         FROM task_scheduler_events
         WHERE event = 'jira-blocker-updated'
           AND detail->>'jiraKey' = $1
           AND detail->>'status' = 'ready'
           AND (detail->>'occurredAt')::timestamptz <= $2::timestamptz
         ORDER BY (detail->>'occurredAt')::timestamptz ASC
         LIMIT 1`,
        [run.jiraKey, intakeStartedAt],
      );
      const observed = observedReady.rows[0]?.ready_at;
      if (observed) return new Date(observed).toISOString();
    }
    return null;
  }

  async function humanWaits(run: RunIdentity): Promise<HumanWaitMetricRecord[]> {
    if (options.readHumanWaits) return options.readHumanWaits(run);
    if (!pool) return [];
    const { rows } = await pool.query<{ requested_at: Date | string; decided_at: Date | string }>(
      `SELECT request.requested_at, decision.decided_at
       FROM human_decision_requests request
       JOIN human_decisions decision
         ON decision.execution_id = request.execution_id
        AND decision.gate = request.gate
        AND decision.revision = request.revision
        AND decision.decision_round = request.decision_round
       WHERE request.jira_key = $1 AND request.run = $2 AND request.execution_id = $3`,
      [run.jiraKey, run.run, run.executionId],
    );
    return rows.map((row) => ({
      requestedAt: new Date(row.requested_at).toISOString(),
      decidedAt: new Date(row.decided_at).toISOString(),
    }));
  }

  function confirmedEvent(
    confirmation: Awaited<ReturnType<PostMergeGitHubProvider['confirmMerge']>>,
    target: { number: number },
    storedMergeCommitSha: string | null,
    repository: string,
  ): ConfirmedMergeEvent {
    if (!confirmation.merged || !confirmation.mergedAt) {
      throw new Error(`GitHub has not confirmed the merge of PR #${target.number}; retrying post-merge reconciliation`);
    }
    const mergeCommitSha = confirmation.mergeCommitSha ?? storedMergeCommitSha;
    const mergeSha = confirmation.headSha;
    return {
      eventId: `github:${repository}:${target.number}:${mergeSha}`,
      repository,
      pullRequest: {
        number: target.number,
        url: confirmation.url,
        title: confirmation.title,
        branch: confirmation.branch,
        headSha: confirmation.headSha,
      },
      mergedRevision: confirmation.headSha,
      mergeCommitSha,
      mergedAt: confirmation.mergedAt,
      observedAt: now().toISOString(),
    };
  }

  async function configuredDeploymentTarget(run: RunIdentity): Promise<string | undefined> {
    if (!config.readPilot) return undefined;
    const record = await config.readPilot(run) as {
      project?: {
        jira?: { projectKey?: unknown };
        deploy?: { enabled?: unknown; target?: unknown };
      };
    } | null;
    if (record?.project?.jira?.projectKey !== run.jiraKey.split('-')[0]) return undefined;
    const deploy = record.project.deploy;
    if (deploy?.enabled !== true) return undefined;
    if (typeof deploy.target !== 'string' || !deploy.target.trim() || deploy.target.length > 200) {
      throw ApplicationFailure.nonRetryable('The admitted project deployment target is invalid', 'PostMergeDeploymentTargetInvalid');
    }
    return deploy.target.trim();
  }

  async function terminalDeployment(required: boolean, mergeCommitSha: string | null, target?: string): Promise<PostMergeDeployment> {
    if (!required) {
      return { required: false, status: 'skipped', detail: 'No deploy label; deployment is not required', url: null };
    }
    if (!mergeCommitSha) {
      throw new Error('GitHub has not yet reported the merge commit SHA required for deployment evidence; retrying post-merge reconciliation');
    }
    if (!provider) throw ApplicationFailure.nonRetryable('GitHub post-merge evidence is not configured', 'PostMergeGitHubUnavailable');
    const context = currentActivityContext();
    for (let poll = 0; poll < maxDeploymentPolls; poll += 1) {
      context?.heartbeat('Waiting for the post-merge deployment result');
      const observed = await provider.deploymentForSha(mergeCommitSha, target);
      if (observed.state === 'success') {
        return { required: true, status: 'succeeded', detail: observed.detail.slice(0, 1_000), url: observed.url };
      }
      if (observed.state === 'failure') {
        return { required: true, status: 'failed', detail: observed.detail.slice(0, 1_000), url: observed.url };
      }
      if (poll + 1 < maxDeploymentPolls) await sleep(deploymentPollMs);
    }
    throw new Error('The post-merge deployment did not reach a terminal result before the activity deadline; retrying continues reconciliation');
  }

  async function confirmedMergeRecord(run: RunKey): Promise<{ target: { number: number; url?: string }; mergedRevision: string; mergeCommitSha: string | null } | null> {
    const queued = await mergeQueueStore.read(run);
    if (queued?.status === 'merged' && queued.mergedRevision) return { ...queued, mergedRevision: queued.mergedRevision };
    const serialized = await serializedMergeStore?.read(run);
    if (serialized?.status === 'merged' && serialized.mergedRevision) return { ...serialized, mergedRevision: serialized.mergedRevision };
    return null;
  }

  async function complete(run: RunIdentity, index: number, task?: SimulatedTaskInput, spendProjection?: PostMergeSpendProjection): Promise<CompletePostMergeResult> {
    try {
      const mergeRecord = await confirmedMergeRecord(run);
      if (!mergeRecord) {
        return { status: 'unavailable', detail: 'No confirmed merged revision exists in the durable merge evidence' };
      }
      const resolvedDelivery = config.projectDelivery
        ? await config.projectDelivery.resolveDelivery(run, {
            operation: 'read',
            expectedRepository: task?.project?.repository,
            pullRequestUrl: mergeRecord.target.url,
            baseBranch: config.github?.baseBranch,
            apiUrl: config.github?.apiUrl,
            pushRemote: config.github?.pushRemote,
            requireRepositoryPath: false,
          })
        : null;
      const effectiveGithub = resolvedDelivery?.github ?? config.github;
      const effectiveProvider = options.provider ?? (effectiveGithub ? githubPostMergeProvider(effectiveGithub) : provider);
      if (!effectiveProvider) return { status: 'unavailable', detail: 'GitHub post-merge evidence is not configured' };
      if (effectiveGithub && mergeRecord.target.url) {
        assertPullRequestRepositoryMatch(effectiveGithub.repository, mergeRecord.target.url);
      }
      if (pool && recordEvents) await recordStart(pool, run, index, 'post-merge', false);
      const confirmation = await effectiveProvider.confirmMerge(mergeRecord.target);
      if (effectiveGithub) {
        assertPullRequestRepositoryMatch(effectiveGithub.repository, confirmation.url);
      }
      if (confirmation.merged && confirmation.headSha.toLowerCase() !== mergeRecord.mergedRevision.toLowerCase()) {
        throw ApplicationFailure.nonRetryable(
          `Confirmed PR head ${confirmation.headSha} does not match the approved revision ${mergeRecord.mergedRevision}`,
          'PostMergeApprovedRevisionMismatch',
        );
      }
      if (confirmation.merged && mergeRecord.mergeCommitSha && confirmation.mergeCommitSha
        && mergeRecord.mergeCommitSha.toLowerCase() !== confirmation.mergeCommitSha.toLowerCase()) {
        throw ApplicationFailure.nonRetryable(
          `Confirmed merge commit ${confirmation.mergeCommitSha} does not match the stored merge commit ${mergeRecord.mergeCommitSha}`,
          'PostMergeCommitMismatch',
        );
      }
      const repository = effectiveGithub?.repository ?? 'fixture/repository';
      const event = confirmedEvent(confirmation, mergeRecord.target, mergeRecord.mergeCommitSha, repository);
      const existing = await postMergeStore.read(run);
      const ingestion = ingestConfirmedMerge(existing, event);
      if (ingestion.status === 'duplicate' && existing && ['summarized', 'closing', 'closed'].includes(existing.status)) {
        if (pool && recordEvents) await recordOutcome(pool, run, index, 'succeeded', 'Duplicate confirmed merge delivery reused the durable Run summary', false);
        return { status: 'summarized', duplicate: true, detail: 'Duplicate confirmed merge delivery reused the durable Run summary', record: existing };
      }

      const recordedDeployment = await deploymentStore?.read(run) ?? null;
      const deployRequired = includesDeployLabel(task);
      const deploymentTarget = !recordedDeployment && deployRequired ? await configuredDeploymentTarget(run) : undefined;
      const recorded = recordedDeployment ? toPostMergeDeployment(recordedDeployment) : null;
      if (recorded?.status === 'pending') {
        throw new Error('The recorded deployment has not reached a terminal result; retrying continues reconciliation');
      }
      const deployment: PostMergeDeployment = recorded
        ? recorded.required || !deployRequired ? recorded : {
            ...recorded,
            required: true,
            status: 'failed',
            resolution: 'intervention-required',
            detail: `The Task is labelled deploy but has no deployment evidence: ${recorded.detail}`.slice(0, 1_000),
          }
        : await terminalDeployment(deployRequired, ingestion.mergeEvent.mergeCommitSha, deploymentTarget);
      const outcome = deliveryJiraStatus(deployment) === 'Done' ? 'merged' : 'failed';
      const changedFiles = await effectiveProvider.listChangedFiles(mergeRecord.target);
      const timelineRows = await timeline(run);
      const intakeStartedAt = timelineRows.find((event) => event.step === 'intake' && event.outcome === 'started')?.occurredAt;
      const [mergeReadyAt, decisionWaits, reservations, verification, independentReview, prApproval, proposals] = await Promise.all([
        readyAt(run, intakeStartedAt),
        humanWaits(run),
        budgetReservations(run),
        verificationStore?.read(run) ?? Promise.resolve(null),
        independentReviewStore?.read(run) ?? Promise.resolve(null),
        prApprovalStore?.read(run) ?? Promise.resolve(null),
        agentTaskProposalStore?.list(run) ?? Promise.resolve([]),
      ]);
      const projectedPostCloseSpendMicros = spendProjection?.projectedPostCloseSpendMicros ?? 0;
      if (!Number.isSafeInteger(projectedPostCloseSpendMicros) || projectedPostCloseSpendMicros < 0) {
        throw ApplicationFailure.nonRetryable('Projected post-merge close spend is invalid', 'PostMergeSpendProjectionInvalid');
      }
      const spendEvidence = projectedPostCloseSpendMicros
        ? [...reservations, { actualCostMicros: projectedPostCloseSpendMicros }]
        : reservations;
      const metrics = buildPostMergeMetrics({
        mergeEvent: ingestion.mergeEvent,
        readyAt: mergeReadyAt,
        timeline: timelineRows,
        verification,
        independentReview,
        prApproval,
        humanWaits: decisionWaits,
        budgetReservations: spendEvidence,
        changedFiles,
        deployment,
        outcome,
      });
      const links = { summaryUrl: summaryUrl(config, run) };
      const retroProposals = retroProposalLinks({
        run,
        apiBaseUrl: config.evidenceBaseUrl,
        agentTaskProposals: proposals,
        metrics,
      });
      const documentationChanges = documentationChangesForFiles(metrics.changedFiles, ingestion.mergeEvent.pullRequest.url);
      const summary = renderRunSummary({
        run,
        mergeEvent: ingestion.mergeEvent,
        deployment,
        metrics,
        documentationChanges,
        retroProposals,
        links,
      });
      const reportSha256 = createHash('sha256').update(summary).digest('hex');
      const saved = await postMergeStore.save(run, {
        status: 'summarized',
        mergeEvent: ingestion.mergeEvent,
        deployment,
        metrics,
        documentationChanges,
        retroProposals,
        links,
        summary,
        reportSha256,
        jiraSync: { status: 'pending', attempts: 0, commentId: null, transitionedAt: null, lastError: null },
        detail: deployment.required
          ? `Post-merge summary recorded after deployment ${deployment.status}`
          : 'Post-merge summary recorded; no deploy label required deployment evidence',
      });
      const detail = `${saved.detail}; summary ${saved.reportSha256.slice(0, 12)}`;
      if (pool && recordEvents) await recordOutcome(pool, run, index, 'succeeded', detail, false);
      return { status: 'summarized', duplicate: false, detail, record: saved };
    } catch (error) {
      if (pool && recordEvents && error instanceof ApplicationFailure && error.nonRetryable) {
        await recordOutcome(pool, run, index, 'failed', error.message.slice(0, 500), false);
      }
      throw error;
    }
  }

  function activitiesWith(jira?: JiraPostMergeClient) {
    async function close(run: RunIdentity, index: number): Promise<CloseMergedRunResult> {
      const existing = await postMergeStore.read(run);
      if (!existing || !['summarized', 'closing', 'closed'].includes(existing.status)) {
        return { status: 'unavailable', detail: 'No durable post-merge Run summary exists for Jira close' };
      }
      if (existing.status === 'closed' && existing.jiraSync.status === 'done') {
        if (pool && recordEvents) {
          await recordStart(pool, run, index, 'close', false);
          await recordOutcome(pool, run, index, 'succeeded', 'Duplicate close reused the confirmed Jira synchronization', false);
        }
        return { status: 'closed', duplicate: true, detail: 'Duplicate close reused the confirmed Jira synchronization', record: existing };
      }
      if (!jira && !staticJira && !config.jira) {
        return { status: 'unavailable', detail: 'Jira post-merge close is not configured' };
      }
      if (pool && recordEvents) await recordStart(pool, run, index, 'close', false);
      const attempt = existing.jiraSync.attempts + 1;
      const context = currentActivityContext();
      context?.heartbeat('Jira post-merge close started');
      const heartbeats = context ? setInterval(() => context.heartbeat('Jira post-merge close in progress'), 500) : null;
      heartbeats?.unref();
      let fence: { client: PoolClient; release: () => Promise<void> } | null = null;
      try {
        fence = await acquireCloseFence(run);
        const closeStore = fence && !options.postMergeStore ? pgPostMergeStore(fence.client) : postMergeStore;
        const eventPool = (fence ? fence.client as unknown as Pool : pool) as Pool;
        const closing = await closeStore.beginClose(run, {
          jiraSync: { ...existing.jiraSync, status: 'in-progress', attempts: attempt },
          detail: `Jira close synchronization attempt ${attempt} started`,
        }, 600_000);
        if (!closing) {
          throw new Error('Jira close is already reserved by an overlapping post-merge execution');
        }
        try {
          const closeJira = jira ?? await jiraForRun(run);
          if (!closeJira) {
            throw ApplicationFailure.nonRetryable('Jira post-merge close is not configured', 'JiraPostMergeUnavailable');
          }
          const commentDelivery = pool && !jira && !options.jira && !options.postMergeStore && typeof pool.connect === 'function'
            ? pgTrackerStepCommentStore(eventPool, (await pgTaskIdentityStore(eventPool).ensure(jiraTaskReference(run.jiraKey))).taskId)
            : undefined;
          const result = await closeJira.closeRun({
            run,
            outcome: closing.metrics.outcome,
            targetStatus: deliveryJiraStatus(closing.deployment),
            summary: closing.summary,
            summaryUrl: closing.links.summaryUrl,
            reportSha256: closing.reportSha256,
            ...(commentDelivery ? {commentDelivery} : {}),
          });
          const closed = await closeStore.update(run, (record) => ({
            ...record,
            status: 'closed',
            jiraSync: {
              ...record.jiraSync,
              status: 'done',
              attempts: attempt,
              commentId: result.commentId,
              transitionedAt: result.transitioned ? now().toISOString() : record.jiraSync.transitionedAt,
              lastError: null,
            },
            detail: result.transitioned
              ? `Jira close completed with report comment ${result.commentId}`
              : `Jira was already closed; report comment ${result.commentId} reconciled`,
          }));
          if (pool && recordEvents) await recordOutcome(eventPool, run, index, 'succeeded', closed.detail, false);
          return { status: 'closed', duplicate: false, detail: closed.detail, record: closed };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await closeStore.update(run, (record) => ({
            ...record,
            status: 'summarized',
            jiraSync: { ...record.jiraSync, status: 'failed', attempts: attempt, lastError: message.slice(0, 1_000) },
            detail: `Jira close synchronization attempt ${attempt} failed; durable report ${record.reportSha256} remains stored`,
          }));
          if (pool && recordEvents && error instanceof ApplicationFailure && error.nonRetryable) {
            await recordOutcome(eventPool, run, index, 'failed', message.slice(0, 500), false);
          }
          throw error;
        }
      } finally {
        if (heartbeats) clearInterval(heartbeats);
        await fence?.release();
      }
    }

    return {
      completePostMerge: complete,
      closeMergedRun: close,
      withJira(next: JiraPostMergeClient) {
        return activitiesWith(next);
      },
    };
  }

  return activitiesWith();
}
