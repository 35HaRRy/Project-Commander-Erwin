import { deliverBackgroundNotification, NotificationRejected, type BackgroundNotificationStore } from './background-notifications';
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

export const STUCK_WORK_NOTIFICATION_KIND = 'stuck-work';
export function stuckWorkNotificationScope(key: { jiraKey: string; run: number }): string {
  return `${key.jiraKey}/${key.run}`;
}

export interface StuckWorkStore {
  notifications: BackgroundNotificationStore;
  withObservationLock<T>(key: StuckWorkIncidentKey, work: (store: StuckWorkStore) => Promise<T>): Promise<T>;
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
  notifyStuckWork(input: { incident: StuckWorkAlertSummary; supervisor: string; notificationId?: string }): Promise<void>;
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
    async notifyStuckWork({ incident, supervisor, notificationId }) {
      const payload = buildStuckWorkSlackPayload(incident, supervisor);
      if (notificationId) {
        // Stable visible reference also allows reconciliation after an ambiguous
        // Slack/n8n response, without introducing more Slack token scopes.
        payload.message.text += ` | Alert reference: ${notificationId}`;
        payload.message.blocks.push({ type: 'context', elements: [{ type: 'plain_text', text: `Alert reference: ${notificationId}` }] });
      }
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
        // The managed n8n webhook returns 422 only for a definite Slack
        // rejection. A 5xx/timeout can mean the message was actually sent.
        if ([401, 403, 404, 422, 429].includes(response.status)) {
          throw new NotificationRejected('Slack delivery was rejected');
        }
        throw new Error('Slack delivery outcome is uncertain');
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
  onDeliveryError?: () => void;
}) {
  const now = options.now ?? Date.now;

  return {
    async evaluateObservation(observation: WorkObservation): Promise<StuckWorkEvaluationResult> {
      const nowMs = now();
      const evaluatedAt = new Date(nowMs).toISOString();
      const evaluation = evaluateWorkHealth(observation, options.config, nowMs);
      const result = await options.store.withObservationLock(observation, async (store): Promise<StuckWorkEvaluationResult & { notificationId?: string }> => {
        const activeIncident = await store.findActiveIncident(observation);
        // A slow scan must not roll a more recent evaluation backwards.
        if (activeIncident && Date.parse(activeIncident.lastEvaluatedAt) > nowMs) {
          return { action: 'noop', evaluation, incident: activeIncident, alertSent: false };
        }
        const action = decideAlertAction(evaluation, activeIncident, options.config, nowMs);
        if (action === 'noop') return { action, evaluation, incident: null, alertSent: false };

        if (action === 'recover' && activeIncident) {
          const recoveryDetail = evaluation.state === 'deliberate-wait'
            ? `Transitioned to deliberate wait (${evaluation.waitKind}): ${evaluation.reason}`
            : evaluation.state === 'terminal'
              ? 'Workflow or step reached a terminal state.'
              : `Fresh heartbeat received (heartbeat age ${evaluation.heartbeatAgeMs}ms).`;
          const recovered = await store.markRecovered(activeIncident.incidentId, evaluatedAt, recoveryDetail);
          await store.notifications.cancelPending(STUCK_WORK_NOTIFICATION_KIND, `stuck-work:${activeIncident.incidentId}:`);
          return { action, evaluation, incident: recovered, alertSent: false };
        }

        if (evaluation.state !== 'stuck') return { action: 'noop', evaluation, incident: null, alertSent: false };

        if (action === 'suppress' && activeIncident) {
          const updated = await store.incrementSuppressed(
            activeIncident.incidentId, evaluatedAt, evaluation.heartbeatAgeMs, evaluation.elapsedMs,
          );
          return { action, evaluation, incident: updated, alertSent: false };
        }

        const diagnosticLinks = buildDiagnosticLinks(observation, options.config);
        const persisted = await store.openOrUpdateAlertingIncident({
          jiraKey: observation.jiraKey, run: observation.run, workflowId: observation.workflowId,
          executionId: observation.executionId, step: observation.step, activityId: observation.activityId,
          activityType: observation.activityType, reason: evaluation.reason,
          lastHeartbeatAt: observation.lastHeartbeatAt != null ? isoString(observation.lastHeartbeatAt) : null,
          activityStartedAt: isoString(observation.activityStartedAt),
          heartbeatAgeMs: evaluation.heartbeatAgeMs, elapsedMs: evaluation.elapsedMs,
          evaluatedAt, alertedAt: evaluatedAt, diagnosticLinks, detail: evaluation.detail,
        });

        let notificationId: string | undefined;
        if (options.notifier && options.supervisor) {
          // The incident generation + ordinal identifies each actual alert,
          // including legitimate escalations and repeats after the suppression window.
          const incident: StuckWorkAlertSummary = {
            jiraKey: persisted.jiraKey, run: persisted.run, workflowId: persisted.workflowId,
            executionId: persisted.executionId, step: persisted.step, activityId: persisted.activityId,
            activityType: persisted.activityType, reason: persisted.reason, heartbeatAgeMs: persisted.heartbeatAgeMs,
            elapsedMs: persisted.elapsedMs, alertCount: persisted.alertCount,
            diagnosticLinks: persisted.diagnosticLinks, detail: persisted.detail,
          };
          notificationId = await store.notifications.reserve({
            eventKey: `stuck-work:${persisted.incidentId}:${persisted.alertCount}`,
            kind: STUCK_WORK_NOTIFICATION_KIND, scopeKey: stuckWorkNotificationScope(persisted),
            payload: { supervisor: options.supervisor, incident },
          });
        }
        return { action: 'alert', evaluation, incident: persisted, alertSent: false, notificationId };
      });

      const { notificationId, ...response } = result;
      if (notificationId && options.notifier) {
        const outcome = await deliverStuckWorkAlert(options.store, options.notifier, notificationId);
        response.alertSent = outcome === 'delivered';
        if (outcome !== 'delivered' && outcome !== 'none') options.onDeliveryError?.();
      }
      return response;
    },
  };
}

export async function deliverStuckWorkAlert(store: StuckWorkStore, notifier: StuckWorkNotifier, notificationId?: string) {
  return deliverBackgroundNotification({
    store: store.notifications, kind: STUCK_WORK_NOTIFICATION_KIND, notificationId,
    send: async (claim) => {
      const { supervisor, incident } = claim.payload as unknown as { supervisor: string; incident: StuckWorkAlertSummary };
      await notifier.notifyStuckWork({ supervisor, incident, notificationId: claim.notificationId });
    },
  });
}

export async function recoverStuckWorkNotifications(store: StuckWorkStore, notifier?: StuckWorkNotifier, onUnresolved?: () => void): Promise<number> {
  await store.notifications.expireClaims(STUCK_WORK_NOTIFICATION_KIND, new Date());
  if (!notifier) return 0;
  let delivered = 0;
  for (let i = 0; i < 20; i += 1) {
    const result = await deliverStuckWorkAlert(store, notifier);
    if (result === 'none') break;
    if (result === 'delivered') delivered += 1;
    else onUnresolved?.();
  }
  return delivered;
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
  evaluate?: (observation: WorkObservation, work: () => Promise<StuckWorkEvaluationResult>) => Promise<StuckWorkEvaluationResult>;
}): Promise<StuckWorkPollSummary> {
  const now = options.now ?? Date.now;
  const monitor = createStuckWorkMonitor({
    store: options.store,
    config: options.config,
    supervisor: options.supervisor,
    notifier: options.notifier,
    onDeliveryError: () => options.onError?.(new Error('Stuck-work notification remains unresolved')),
    now,
  });

  const executionKey = (workflowId: string, executionId: string) => JSON.stringify([workflowId, executionId]);
  const activityKey = (work: Pick<WorkObservation, 'workflowId' | 'executionId' | 'activityId'>) => JSON.stringify([work.workflowId, work.executionId, work.activityId]);
  const inspectedRunningWorkflows = new Set<string>();
  const failedWorkflows = new Set<string>();
  const seenActivities = new Set<string>();
  let workflowsChecked = 0;
  let activitiesEvaluated = 0;
  let alertsSent = 0;
  const scanStartedAt = now();
  let recovered = 0;

  for await (const execution of options.temporal.workflow.list({ query: 'ExecutionStatus = "Running"' })) {
    const parsed = parseLeadWorkflowId(execution.workflowId);
    if (!parsed) continue;
    workflowsChecked += 1;

    try {
      const description = await options.temporal.workflow.getHandle(execution.workflowId, execution.runId).describe();
      const pendingActivities = description.raw?.pendingActivities ?? [];
      if (pendingActivities.length === 0) {
        inspectedRunningWorkflows.add(executionKey(execution.workflowId, execution.runId));
        continue;
      }

      const { waitKind, waitReason } = await options.lookupWaitKind({
        jiraKey: parsed.jiraKey,
        run: parsed.run,
        executionId: execution.runId,
      });
      inspectedRunningWorkflows.add(executionKey(execution.workflowId, execution.runId));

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
        seenActivities.add(activityKey(observation));
        try {
          const work = () => monitor.evaluateObservation(observation);
          const result = options.evaluate ? await options.evaluate(observation, work) : await work();
          activitiesEvaluated += 1;
          if (result.alertSent) alertsSent += 1;
          if (result.action === 'recover') recovered += 1;
        } catch (error) {
          options.onError?.(error);
        }
      }
    } catch (error) {
      failedWorkflows.add(executionKey(execution.workflowId, execution.runId));
      options.onError?.(error);
    }
  }

  const activeIncidents = await options.store.listActive(200, 0);
  const nowIso = new Date(now()).toISOString();
  async function recoverIfCurrent(incident: StuckWorkIncident, detail: string): Promise<boolean> {
    return options.store.withObservationLock(incident, async (locked) => {
      const current = await locked.findActiveIncident(incident);
      if (!current || current.incidentId !== incident.incidentId || current.executionId !== incident.executionId
        || Date.parse(current.lastEvaluatedAt) > scanStartedAt) return false;
      await locked.markRecovered(current.incidentId, nowIso, detail);
      await locked.notifications.cancelPending(STUCK_WORK_NOTIFICATION_KIND, `stuck-work:${current.incidentId}:`);
      return true;
    });
  }
  for (const incident of activeIncidents) {
    if (!parseLeadWorkflowId(incident.workflowId)) continue;
    if (failedWorkflows.has(executionKey(incident.workflowId, incident.executionId))) continue;
    if (seenActivities.has(activityKey(incident))) continue;

    if (inspectedRunningWorkflows.has(executionKey(incident.workflowId, incident.executionId))) {
      if (await recoverIfCurrent(incident, `Activity ${incident.activityType} (${incident.activityId}) is no longer pending in running workflow.`)) recovered += 1;
      continue;
    }

    try {
      const description = await options.temporal.workflow.getHandle(incident.workflowId, incident.executionId).describe();
      const statusName = description.status?.name ?? '';
      if (statusName && statusName !== 'RUNNING') {
        if (await recoverIfCurrent(incident, `Workflow reached terminal status (${statusName}).`)) recovered += 1;
      }
    } catch {
      // Workflow does not exist in Temporal (e.g. externally evaluated observation); leave incident untouched.
    }
  }

  alertsSent += await recoverStuckWorkNotifications(options.store, options.notifier, () => options.onError?.(new Error('Stuck-work notification remains unresolved')));
  return { workflowsChecked, activitiesEvaluated, alertsSent, recovered };
}
