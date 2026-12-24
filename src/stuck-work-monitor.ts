import {
  buildDiagnosticLinks,
  buildStuckWorkSlackPayload,
  decideAlertAction,
  evaluateWorkHealth,
  type StuckWorkAlertAction,
  type StuckWorkAlertSummary,
  type StuckWorkConfig,
  type StuckWorkDiagnosticLinks,
  type StuckWorkIncident,
  type StuckWorkIncidentKey,
  type StuckWorkReason,
  type StuckWorkStatus,
  type StuckWorkWaitKind,
  type WorkHealthEvaluation,
  type WorkObservation,
} from './stuck-work';

export interface StuckWorkStore {
  findActiveIncident(key: StuckWorkIncidentKey): Promise<StuckWorkIncident | null>;
  openOrUpdateAlertingIncident(input: {
    jiraKey: string;
    run: number;
    workflowId: string;
    executionId: string;
    step: string;
    activityId: string;
    activityType: string;
    reason: StuckWorkReason;
    lastHeartbeatAt: string | null;
    activityStartedAt: string;
    heartbeatAgeMs: number;
    elapsedMs: number;
    evaluatedAt: string;
    alertedAt: string;
    diagnosticLinks: StuckWorkDiagnosticLinks;
    detail: string;
  }): Promise<StuckWorkIncident>;
  incrementSuppressed(
    incidentId: string,
    evaluatedAt: string,
    heartbeatAgeMs: number,
    elapsedMs: number,
  ): Promise<StuckWorkIncident>;
  markRecovered(incidentId: string, recoveredAt: string, recoveryDetail: string): Promise<StuckWorkIncident>;
  listByRun(runKey: { jiraKey: string; run: number }): Promise<StuckWorkIncident[]>;
  listActive(limit?: number, offset?: number): Promise<StuckWorkIncident[]>;
  listRecent(limit?: number, offset?: number, status?: StuckWorkStatus): Promise<StuckWorkIncident[]>;
}

export interface StuckWorkNotifier {
  notifyStuckWork(input: { incident: StuckWorkAlertSummary; supervisor: string }): Promise<void>;
}

export interface StuckWorkEvaluationResult {
  action: StuckWorkAlertAction;
  evaluation: WorkHealthEvaluation;
  incident: StuckWorkIncident | null;
  alertSent: boolean;
}

export function createStuckWorkSlackNotifier(
  config: { url: string; token: string },
  send: typeof fetch = fetch,
): StuckWorkNotifier {
  return {
    async notifyStuckWork({ incident, supervisor }) {
      const payload = buildStuckWorkSlackPayload(incident, supervisor);
      const response = await send(config.url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.token}`,
        },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        throw new Error(`n8n Slack stuck-work alert failed (HTTP ${response.status})`);
      }
    },
  };
}

function isoString(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(Date.parse(value)).toISOString();
}

export function createStuckWorkMonitor(options: {
  store: StuckWorkStore;
  config: StuckWorkConfig;
  supervisor?: string;
  notifier?: StuckWorkNotifier;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;

  return {
    async evaluateObservation(observation: WorkObservation): Promise<StuckWorkEvaluationResult> {
      const nowMs = now();
      const evaluatedAt = new Date(nowMs).toISOString();
      const evaluation = evaluateWorkHealth(observation, options.config, nowMs);
      const activeIncident = await options.store.findActiveIncident({
        jiraKey: observation.jiraKey,
        run: observation.run,
        workflowId: observation.workflowId,
        step: observation.step,
        activityId: observation.activityId,
      });

      const action = decideAlertAction(evaluation, activeIncident, options.config, nowMs);

      if (action === 'noop') {
        return { action, evaluation, incident: null, alertSent: false };
      }

      if (action === 'recover' && activeIncident) {
        const recoveryDetail = evaluation.state === 'deliberate-wait'
          ? `Transitioned to deliberate wait (${evaluation.waitKind}): ${evaluation.reason}`
          : evaluation.state === 'terminal'
            ? 'Workflow or step reached a terminal state.'
            : `Fresh heartbeat received (heartbeat age ${evaluation.heartbeatAgeMs}ms).`;
        const recovered = await options.store.markRecovered(activeIncident.incidentId, evaluatedAt, recoveryDetail);
        return { action, evaluation, incident: recovered, alertSent: false };
      }

      if (evaluation.state !== 'stuck') {
        return { action: 'noop', evaluation, incident: null, alertSent: false };
      }

      if (action === 'suppress' && activeIncident) {
        const updated = await options.store.incrementSuppressed(
          activeIncident.incidentId,
          evaluatedAt,
          evaluation.heartbeatAgeMs,
          evaluation.elapsedMs,
        );
        return { action, evaluation, incident: updated, alertSent: false };
      }

      const diagnosticLinks = buildDiagnosticLinks(observation, options.config);
      const nextAlertCount = (activeIncident?.alertCount ?? 0) + 1;
      let alertSent = false;

      if (options.notifier && options.supervisor) {
        await options.notifier.notifyStuckWork({
          supervisor: options.supervisor,
          incident: {
            jiraKey: observation.jiraKey,
            run: observation.run,
            workflowId: observation.workflowId,
            executionId: observation.executionId,
            step: observation.step,
            activityId: observation.activityId,
            activityType: observation.activityType,
            reason: evaluation.reason,
            heartbeatAgeMs: evaluation.heartbeatAgeMs,
            elapsedMs: evaluation.elapsedMs,
            alertCount: nextAlertCount,
            diagnosticLinks,
            detail: evaluation.detail,
          },
        });
        alertSent = true;
      }

      const persisted = await options.store.openOrUpdateAlertingIncident({
        jiraKey: observation.jiraKey,
        run: observation.run,
        workflowId: observation.workflowId,
        executionId: observation.executionId,
        step: observation.step,
        activityId: observation.activityId,
        activityType: observation.activityType,
        reason: evaluation.reason,
        lastHeartbeatAt: observation.lastHeartbeatAt != null ? isoString(observation.lastHeartbeatAt) : null,
        activityStartedAt: isoString(observation.activityStartedAt),
        heartbeatAgeMs: evaluation.heartbeatAgeMs,
        elapsedMs: evaluation.elapsedMs,
        evaluatedAt,
        alertedAt: evaluatedAt,
        diagnosticLinks,
        detail: evaluation.detail,
      });

      return { action: 'alert', evaluation, incident: persisted, alertSent };
    },
  };
}

export interface TemporalTimestampLike {
  seconds?: number | bigint | { toNumber?: () => number } | null;
  nanos?: number | null;
}

export interface TemporalPendingActivityLike {
  activityId?: string | null;
  activityType?: { name?: string | null } | string | null;
  scheduledTime?: TemporalTimestampLike | Date | null;
  lastStartedTime?: TemporalTimestampLike | Date | null;
  lastHeartbeatTime?: TemporalTimestampLike | Date | null;
  lastFailure?: {
    message?: string | null;
    timeoutFailureInfo?: { timeoutType?: number | string | null } | null;
  } | null;
}

function temporalTimestampToIso(value: TemporalTimestampLike | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const rawSeconds = value.seconds;
  if (rawSeconds === undefined || rawSeconds === null) return null;
  const seconds = typeof rawSeconds === 'number'
    ? rawSeconds
    : typeof rawSeconds === 'bigint'
      ? Number(rawSeconds)
      : typeof rawSeconds.toNumber === 'function'
        ? rawSeconds.toNumber()
        : Number(rawSeconds);
  const nanos = typeof value.nanos === 'number' ? value.nanos : 0;
  if (!Number.isFinite(seconds)) return null;
  return new Date(seconds * 1000 + Math.floor(nanos / 1_000_000)).toISOString();
}

export function observationFromTemporalPendingActivity(input: {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  step: string;
  waitKind: StuckWorkWaitKind;
  waitReason?: string;
  pendingActivity: TemporalPendingActivityLike;
  heartbeatTimeoutMs?: number | null;
}): WorkObservation {
  const { pendingActivity } = input;
  const activityType = typeof pendingActivity.activityType === 'string'
    ? pendingActivity.activityType
    : pendingActivity.activityType?.name ?? 'unknown';
  const startedIso = temporalTimestampToIso(pendingActivity.lastStartedTime)
    ?? temporalTimestampToIso(pendingActivity.scheduledTime)
    ?? new Date(0).toISOString();
  const heartbeatIso = temporalTimestampToIso(pendingActivity.lastHeartbeatTime);
  const timeoutType = pendingActivity.lastFailure?.timeoutFailureInfo?.timeoutType;
  const failureMessage = pendingActivity.lastFailure?.message ?? '';
  const heartbeatTimedOut = timeoutType === 3
    || timeoutType === 'TIMEOUT_TYPE_HEARTBEAT'
    || /heartbeat/i.test(failureMessage);

  return {
    jiraKey: input.jiraKey,
    run: input.run,
    workflowId: input.workflowId,
    executionId: input.executionId,
    step: input.step,
    activityId: pendingActivity.activityId || activityType,
    activityType,
    waitKind: input.waitKind,
    ...(input.waitReason ? { waitReason: input.waitReason } : {}),
    activityStartedAt: startedIso,
    lastHeartbeatAt: heartbeatIso,
    heartbeatTimeoutMs: input.heartbeatTimeoutMs ?? null,
    heartbeatTimedOut,
  };
}

const leadWorkflowPattern = /^(?:jira-)?lead\/([A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9})\/([1-9][0-9]{0,9})$/;

export function parseLeadWorkflowId(workflowId: string): { jiraKey: string; run: number } | null {
  const match = leadWorkflowPattern.exec(workflowId);
  if (!match) return null;
  const run = Number(match[2]);
  if (!Number.isSafeInteger(run) || run < 1 || run > 2_147_483_647) return null;
  return { jiraKey: match[1], run };
}

export interface TemporalStuckWorkClient {
  workflow: {
    list(options?: { query?: string }): AsyncIterable<{ workflowId: string; runId: string }>;
    getHandle(workflowId: string, runId?: string): {
      describe(): Promise<{
        status?: { name?: string };
        raw?: { pendingActivities?: TemporalPendingActivityLike[] | null };
      }>;
    };
  };
}

export type StuckWorkWaitLookup = (input: {
  jiraKey: string;
  run: number;
  executionId: string;
}) => Promise<{ waitKind: StuckWorkWaitKind; waitReason?: string }>;

export interface StuckWorkPollSummary {
  workflowsChecked: number;
  activitiesEvaluated: number;
  alertsSent: number;
  recovered: number;
}

export async function pollTemporalStuckWork(options: {
  temporal: TemporalStuckWorkClient;
  store: StuckWorkStore;
  config: StuckWorkConfig;
  lookupWaitKind: StuckWorkWaitLookup;
  supervisor?: string;
  notifier?: StuckWorkNotifier;
  now?: () => number;
  onError?: (error: unknown) => void;
}): Promise<StuckWorkPollSummary> {
  const now = options.now ?? Date.now;
  const monitor = createStuckWorkMonitor({
    store: options.store,
    config: options.config,
    supervisor: options.supervisor,
    notifier: options.notifier,
    now,
  });

  const inspectedRunningWorkflows = new Set<string>();
  const failedWorkflows = new Set<string>();
  const seenActivities = new Set<string>();
  let workflowsChecked = 0;
  let activitiesEvaluated = 0;
  let alertsSent = 0;
  let recovered = 0;

  for await (const execution of options.temporal.workflow.list({ query: 'ExecutionStatus = "Running"' })) {
    const parsed = parseLeadWorkflowId(execution.workflowId);
    if (!parsed) continue;
    workflowsChecked += 1;

    try {
      const description = await options.temporal.workflow.getHandle(execution.workflowId, execution.runId).describe();
      const pendingActivities = description.raw?.pendingActivities ?? [];
      if (pendingActivities.length === 0) {
        inspectedRunningWorkflows.add(execution.workflowId);
        continue;
      }

      const { waitKind, waitReason } = await options.lookupWaitKind({
        jiraKey: parsed.jiraKey,
        run: parsed.run,
        executionId: execution.runId,
      });
      inspectedRunningWorkflows.add(execution.workflowId);

      for (const pendingActivity of pendingActivities) {
        const activityType = typeof pendingActivity.activityType === 'string'
          ? pendingActivity.activityType
          : pendingActivity.activityType?.name ?? 'unknown';
        const observation = observationFromTemporalPendingActivity({
          jiraKey: parsed.jiraKey,
          run: parsed.run,
          workflowId: execution.workflowId,
          executionId: execution.runId,
          step: activityType,
          waitKind,
          waitReason,
          pendingActivity,
        });
        seenActivities.add(`${observation.workflowId}::${observation.activityId}`);
        try {
          const result = await monitor.evaluateObservation(observation);
          activitiesEvaluated += 1;
          if (result.alertSent) alertsSent += 1;
          if (result.action === 'recover') recovered += 1;
        } catch (error) {
          options.onError?.(error);
        }
      }
    } catch (error) {
      failedWorkflows.add(execution.workflowId);
      options.onError?.(error);
    }
  }

  const activeIncidents = await options.store.listActive(200, 0);
  const nowIso = new Date(now()).toISOString();
  for (const incident of activeIncidents) {
    if (!parseLeadWorkflowId(incident.workflowId)) continue;
    if (failedWorkflows.has(incident.workflowId)) continue;
    if (seenActivities.has(`${incident.workflowId}::${incident.activityId}`)) continue;

    if (inspectedRunningWorkflows.has(incident.workflowId)) {
      await options.store.markRecovered(
        incident.incidentId,
        nowIso,
        `Activity ${incident.activityType} (${incident.activityId}) is no longer pending in running workflow.`,
      );
      recovered += 1;
      continue;
    }

    try {
      const description = await options.temporal.workflow.getHandle(incident.workflowId, incident.executionId).describe();
      const statusName = description.status?.name ?? '';
      if (statusName && statusName !== 'RUNNING') {
        await options.store.markRecovered(
          incident.incidentId,
          nowIso,
          `Workflow reached terminal status (${statusName}).`,
        );
        recovered += 1;
      }
    } catch {
      // Workflow does not exist in Temporal (e.g. externally evaluated observation); leave incident untouched.
    }
  }

  return { workflowsChecked, activitiesEvaluated, alertsSent, recovered };
}
