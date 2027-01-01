import type { RunKey } from './contracts';
import { evidenceLink } from './slack-decision';
import { configuredPublicOrigin } from './public-origin';

const MINUTE_MS = 60_000;
const MAX_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;

export const stuckWorkWaitKinds = ['none', 'awaiting-human', 'waiting-quota', 'terminal'] as const;
export type StuckWorkWaitKind = (typeof stuckWorkWaitKinds)[number];

export const stuckWorkReasons = ['delayed-heartbeat', 'heartbeat-timeout', 'elapsed-timeout'] as const;
export type StuckWorkReason = (typeof stuckWorkReasons)[number];

export const stuckWorkStatuses = ['alerting', 'recovered'] as const;
export type StuckWorkStatus = (typeof stuckWorkStatuses)[number];

export interface StuckWorkConfig {
  heartbeatStallThresholdMs: number;
  stepElapsedThresholdMs: number;
  repeatSuppressionMs: number;
  checkIntervalMs: number;
  publicApiBaseUrl: string;
  temporalUiBaseUrl: string;
  dashboardBaseUrl: string;
  jiraBaseUrl: string;
}

export const defaultStuckWorkConfig: Readonly<StuckWorkConfig> = Object.freeze({
  heartbeatStallThresholdMs: 5 * MINUTE_MS,
  stepElapsedThresholdMs: 30 * MINUTE_MS,
  repeatSuppressionMs: 30 * MINUTE_MS,
  checkIntervalMs: MINUTE_MS,
  publicApiBaseUrl: '',
  temporalUiBaseUrl: '',
  dashboardBaseUrl: '',
  jiraBaseUrl: '',
});

export interface WorkObservation extends RunKey {
  workflowId: string;
  executionId: string;
  step: string;
  activityId: string;
  activityType: string;
  waitKind: StuckWorkWaitKind;
  waitReason?: string;
  activityStartedAt: string | Date;
  lastHeartbeatAt?: string | Date | null;
  heartbeatTimeoutMs?: number | null;
  heartbeatTimedOut?: boolean;
  heartbeatDetail?: string;
}

export type WorkHealthEvaluation =
  | { state: 'deliberate-wait'; waitKind: 'awaiting-human' | 'waiting-quota'; reason: string }
  | { state: 'terminal' }
  | { state: 'healthy'; heartbeatAgeMs: number; elapsedMs: number }
  | { state: 'stuck'; reason: StuckWorkReason; heartbeatAgeMs: number; elapsedMs: number; detail: string };

export interface StuckWorkDiagnosticLinks {
  taskUrl?: string;
  workflowUrl?: string;
  eventsUrl?: string;
  stuckWorkUrl?: string;
  jiraUrl?: string;
}

export interface StuckWorkIncidentKey extends RunKey {
  workflowId: string;
  executionId: string;
  step: string;
  activityId: string;
}

export interface StuckWorkIncident extends StuckWorkIncidentKey {
  incidentId: string;
  activityType: string;
  status: StuckWorkStatus;
  reason: StuckWorkReason;
  lastHeartbeatAt: string | null;
  activityStartedAt: string;
  heartbeatAgeMs: number;
  elapsedMs: number;
  firstDetectedAt: string;
  lastEvaluatedAt: string;
  lastAlertedAt: string | null;
  alertCount: number;
  suppressedCount: number;
  recoveredAt: string | null;
  recoveryDetail: string | null;
  diagnosticLinks: StuckWorkDiagnosticLinks;
  detail: string;
  createdAt: string;
  updatedAt: string;
}

export type StuckWorkAlertAction = 'noop' | 'alert' | 'suppress' | 'recover';

export interface StuckWorkAlertSummary {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  step: string;
  activityId: string;
  activityType: string;
  reason: StuckWorkReason;
  heartbeatAgeMs: number;
  elapsedMs: number;
  alertCount: number;
  diagnosticLinks: StuckWorkDiagnosticLinks;
  detail: string;
}

function parsePositiveMs(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^[1-9][0-9]*$/.test(raw.trim())) {
    throw new Error(`${name} must be a positive integer in milliseconds.`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_THRESHOLD_MS) {
    throw new Error(`${name} must be between 1 and ${MAX_THRESHOLD_MS} milliseconds.`);
  }
  return value;
}

function parseOptionalBaseUrl(raw: string | undefined, name: string): string {
  if (!raw || raw.trim() === '') return '';
  const url = evidenceLink(raw.trim(), true);
  if (!url || url.search || url.hash) {
    throw new Error(`${name} must be an HTTPS URL (or loopback HTTP for local use) without credentials, query, or fragment.`);
  }
  return url.href.replace(/\/+$/, '');
}

export function stuckWorkConfigFromEnv(env: NodeJS.ProcessEnv): StuckWorkConfig {
  const production = env.ERWIN_DEPLOYMENT_MODE?.trim().toLowerCase() === 'production';
  const publicOrigin = production ? configuredPublicOrigin(env.PC_ERWIN_PUBLIC_API_URL, true) : undefined;
  return {
    heartbeatStallThresholdMs: parsePositiveMs(
      env.STUCK_WORK_HEARTBEAT_THRESHOLD_MS,
      'STUCK_WORK_HEARTBEAT_THRESHOLD_MS',
      defaultStuckWorkConfig.heartbeatStallThresholdMs,
    ),
    stepElapsedThresholdMs: parsePositiveMs(
      env.STUCK_WORK_ELAPSED_THRESHOLD_MS,
      'STUCK_WORK_ELAPSED_THRESHOLD_MS',
      defaultStuckWorkConfig.stepElapsedThresholdMs,
    ),
    repeatSuppressionMs: parsePositiveMs(
      env.STUCK_WORK_REPEAT_SUPPRESSION_MS,
      'STUCK_WORK_REPEAT_SUPPRESSION_MS',
      defaultStuckWorkConfig.repeatSuppressionMs,
    ),
    checkIntervalMs: parsePositiveMs(
      env.STUCK_WORK_CHECK_INTERVAL_MS,
      'STUCK_WORK_CHECK_INTERVAL_MS',
      defaultStuckWorkConfig.checkIntervalMs,
    ),
    publicApiBaseUrl: publicOrigin ?? parseOptionalBaseUrl(env.PC_ERWIN_PUBLIC_API_URL, 'PC_ERWIN_PUBLIC_API_URL'),
    temporalUiBaseUrl: production ? '' : parseOptionalBaseUrl(env.TEMPORAL_UI_URL, 'TEMPORAL_UI_URL'),
    dashboardBaseUrl: publicOrigin ?? parseOptionalBaseUrl(env.STUCK_WORK_DASHBOARD_URL, 'STUCK_WORK_DASHBOARD_URL'),
    jiraBaseUrl: parseOptionalBaseUrl(env.JIRA_BASE_URL, 'JIRA_BASE_URL'),
  };
}

function toEpochMs(value: string | Date, field: string): number {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new Error(`${field} must be a valid timestamp.`);
  }
  return ms;
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes > 0) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return `${seconds}s`;
}

export function evaluateWorkHealth(
  observation: WorkObservation,
  config: StuckWorkConfig,
  nowMs: number,
): WorkHealthEvaluation {
  if (observation.waitKind === 'awaiting-human' || observation.waitKind === 'waiting-quota') {
    const defaultReason = observation.waitKind === 'awaiting-human'
      ? 'Deliberate human wait (reminders follow ADR-0011 24h/7d schedule)'
      : 'Deliberate provider quota or rate-limit wait';
    return {
      state: 'deliberate-wait',
      waitKind: observation.waitKind,
      reason: observation.waitReason?.trim() || defaultReason,
    };
  }
  if (observation.waitKind === 'terminal') {
    return { state: 'terminal' };
  }

  const startedMs = toEpochMs(observation.activityStartedAt, 'activityStartedAt');
  const lastHeartbeatMs = observation.lastHeartbeatAt != null
    ? toEpochMs(observation.lastHeartbeatAt, 'lastHeartbeatAt')
    : null;
  const heartbeatAnchorMs = lastHeartbeatMs ?? startedMs;
  const heartbeatAgeMs = Math.max(0, nowMs - heartbeatAnchorMs);
  const elapsedMs = Math.max(0, nowMs - startedMs);

  const heartbeatTimeoutExceeded = observation.heartbeatTimedOut === true
    || (typeof observation.heartbeatTimeoutMs === 'number'
      && observation.heartbeatTimeoutMs > 0
      && heartbeatAgeMs >= observation.heartbeatTimeoutMs);

  if (heartbeatTimeoutExceeded) {
    return {
      state: 'stuck',
      reason: 'heartbeat-timeout',
      heartbeatAgeMs,
      elapsedMs,
      detail: `Activity heartbeat timed out after ${formatDuration(heartbeatAgeMs)} on ${observation.step} (${observation.activityType}); total elapsed ${formatDuration(elapsedMs)}.`,
    };
  }

  if (elapsedMs >= config.stepElapsedThresholdMs) {
    return {
      state: 'stuck',
      reason: 'elapsed-timeout',
      heartbeatAgeMs,
      elapsedMs,
      detail: `Step ${observation.step} (${observation.activityType}) exceeded elapsed threshold (${formatDuration(elapsedMs)} >= ${formatDuration(config.stepElapsedThresholdMs)}).`,
    };
  }

  if (heartbeatAgeMs >= config.heartbeatStallThresholdMs) {
    return {
      state: 'stuck',
      reason: 'delayed-heartbeat',
      heartbeatAgeMs,
      elapsedMs,
      detail: `No activity heartbeat for ${formatDuration(heartbeatAgeMs)} on ${observation.step} (${observation.activityType}); threshold is ${formatDuration(config.heartbeatStallThresholdMs)}.`,
    };
  }

  return { state: 'healthy', heartbeatAgeMs, elapsedMs };
}

function reasonSeverity(reason: StuckWorkReason): number {
  return reason === 'delayed-heartbeat' ? 1 : 2;
}

export function decideAlertAction(
  evaluation: WorkHealthEvaluation,
  activeIncident: Pick<StuckWorkIncident, 'reason' | 'lastAlertedAt'> | null,
  config: Pick<StuckWorkConfig, 'repeatSuppressionMs'>,
  nowMs: number,
): StuckWorkAlertAction {
  if (evaluation.state !== 'stuck') {
    return activeIncident ? 'recover' : 'noop';
  }
  if (!activeIncident) return 'alert';
  if (reasonSeverity(evaluation.reason) > reasonSeverity(activeIncident.reason)) {
    return 'alert';
  }
  if (!activeIncident.lastAlertedAt) return 'alert';
  const lastAlertedMs = toEpochMs(activeIncident.lastAlertedAt, 'lastAlertedAt');
  if (nowMs - lastAlertedMs >= config.repeatSuppressionMs) {
    return 'alert';
  }
  return 'suppress';
}

function validatedLink(raw: string): string {
  const parsed = evidenceLink(raw, true);
  if (!parsed) {
    throw new Error(`Diagnostic link must be an HTTPS URL or loopback HTTP URL without credentials: ${raw}`);
  }
  return parsed.href;
}

export function buildDiagnosticLinks(
  observation: Pick<WorkObservation, 'jiraKey' | 'run' | 'workflowId' | 'executionId'>,
  config: Pick<StuckWorkConfig, 'publicApiBaseUrl' | 'temporalUiBaseUrl' | 'dashboardBaseUrl' | 'jiraBaseUrl'>,
): StuckWorkDiagnosticLinks {
  const links: StuckWorkDiagnosticLinks = {};
  const taskBase = config.dashboardBaseUrl || config.publicApiBaseUrl;
  if (taskBase) {
    links.taskUrl = validatedLink(
      `${taskBase}/dashboard/tasks/${encodeURIComponent(observation.jiraKey)}/${observation.run}`,
    );
  }
  if (config.temporalUiBaseUrl) {
    links.workflowUrl = validatedLink(
      `${config.temporalUiBaseUrl}/namespaces/default/workflows/${encodeURIComponent(observation.workflowId)}/${encodeURIComponent(observation.executionId)}`,
    );
  }
  if (config.publicApiBaseUrl) {
    links.eventsUrl = validatedLink(
      `${config.publicApiBaseUrl}/simulated-runs/${encodeURIComponent(observation.jiraKey)}/${observation.run}/events`,
    );
    links.stuckWorkUrl = validatedLink(
      `${config.publicApiBaseUrl}/runs/${encodeURIComponent(observation.jiraKey)}/${observation.run}/stuck-work`,
    );
  }
  if (config.jiraBaseUrl) {
    links.jiraUrl = validatedLink(
      `${config.jiraBaseUrl}/browse/${encodeURIComponent(observation.jiraKey)}`,
    );
  }
  return links;
}

function plain(text: string) {
  return { type: 'plain_text' as const, text };
}

export function buildStuckWorkSlackPayload(incident: StuckWorkAlertSummary, supervisor: string) {
  const repeatPrefix = incident.alertCount > 1 ? `Repeat stuck-work alert (#${incident.alertCount}): ` : 'Stuck work detected: ';
  const headline = `${repeatPrefix}${incident.jiraKey} Run ${incident.run} (${incident.reason}) on step ${incident.step} [${incident.activityType}]`;
  const contextLine = `Workflow: ${incident.workflowId} (execution ${incident.executionId}) | Heartbeat age: ${formatDuration(incident.heartbeatAgeMs)} | Elapsed: ${formatDuration(incident.elapsedMs)}`;
  const guidance = 'Action: Inspect the workflow and timeline diagnostics below; cancel or recover manually if needed (PC Erwin never auto-cancels).';

  const linkEntries: { label: string; url: string }[] = [];
  if (incident.diagnosticLinks.taskUrl) {
    linkEntries.push({ label: 'Open Task diagnostics', url: validatedLink(incident.diagnosticLinks.taskUrl) });
  }
  if (incident.diagnosticLinks.workflowUrl) {
    linkEntries.push({ label: 'Open Temporal workflow', url: validatedLink(incident.diagnosticLinks.workflowUrl) });
  }
  if (incident.diagnosticLinks.eventsUrl) {
    linkEntries.push({ label: 'Open Run timeline', url: validatedLink(incident.diagnosticLinks.eventsUrl) });
  }
  if (incident.diagnosticLinks.stuckWorkUrl) {
    linkEntries.push({ label: 'Open stuck-work history', url: validatedLink(incident.diagnosticLinks.stuckWorkUrl) });
  }
  if (incident.diagnosticLinks.jiraUrl) {
    linkEntries.push({ label: 'Open Jira Task', url: validatedLink(incident.diagnosticLinks.jiraUrl) });
  }

  const linksText = linkEntries.map((entry) => `${entry.label}: ${entry.url}`).join(' | ');
  const text = [headline, contextLine, incident.detail, guidance, linksText].filter(Boolean).join(' | ').slice(0, 3_000);

  const blocks: Record<string, unknown>[] = [
    { type: 'section', text: plain(headline.slice(0, 2_500)) },
    { type: 'section', text: plain(`${contextLine}\n${incident.detail}\n${guidance}`.slice(0, 2_500)) },
  ];

  if (linkEntries.length > 0) {
    blocks.push({
      type: 'rich_text',
      elements: linkEntries.map((entry) => ({
        type: 'rich_text_section',
        elements: [{ type: 'link', url: entry.url, text: entry.label }],
      })),
    });
  }

  return {
    recipient: supervisor,
    message: {
      text,
      mrkdwn: false,
      unfurl_links: false,
      unfurl_media: false,
      blocks,
    },
  };
}
