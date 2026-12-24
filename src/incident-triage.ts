import { createHash, randomUUID } from 'node:crypto';
import type { SimilarAgentTask } from './agent-task-proposals';
import { evidenceLink } from './slack-decision';
import type { IncidentTriageStore } from './incident-triage-store';

export const OPS_TRIAGE_READ_ONLY_ACTIONS = [
  'read:logs',
  'read:metrics',
  'read:traces',
  'read:deploy-history',
  'read:config',
  'read:repo',
  'read:service-health',
] as const;

export type OpsTriageReadOnlyAction = (typeof OPS_TRIAGE_READ_ONLY_ACTIONS)[number];
export const incidentSeverities = ['low', 'medium', 'high', 'critical'] as const;
export type IncidentSeverity = (typeof incidentSeverities)[number];
export type IncidentTriageStatus = 'investigating' | 'proposed' | 'duplicate' | 'create-uncertain' | 'failed';
export type IncidentProposalStatus = 'created' | 'existing' | 'create-uncertain';

export interface LiveErrorSignal {
  projectKey: string;
  signalId: string;
  service: string;
  environment: string;
  severity: IncidentSeverity;
  urgent?: boolean;
  errorType: string;
  message: string;
  stackTrace?: string;
  occurredAt: string;
  sourceUrl?: string;
  metadata?: Record<string, string>;
}

export interface IncidentEvidence {
  kind: 'log' | 'metric' | 'trace' | 'deploy' | 'health' | 'alert';
  title: string;
  summary: string;
  url?: string;
  observedAt: string;
}

export interface OpsTriagePermissionAuditEntry {
  action: string;
  target: string;
  allowed: boolean;
  reason: string;
  recordedAt: string;
}

export interface IncidentTriageRecord {
  incidentId: string;
  projectKey: string;
  signalId: string;
  fingerprint: string;
  service: string;
  environment: string;
  severity: IncidentSeverity;
  urgent: boolean;
  status: IncidentTriageStatus;
  signal: LiveErrorSignal;
  rootCauseSummary: string | null;
  evidence: IncidentEvidence[];
  permissionAudit: OpsTriagePermissionAuditEntry[];
  deniedWriteCount: number;
  proposalStatus: IncidentProposalStatus | null;
  proposedTaskKey: string | null;
  proposedTaskUrl: string | null;
  proposedTaskStatus: string | null;
  proposedTaskLabels: string[];
  urgentSlackNotifiedAt: string | null;
  urgentSlackDetail: string | null;
  detail: string;
  createdAt: string;
  updatedAt: string;
}

export class OpsTriagePermissionError extends Error {
  readonly code = 'ops-triage-write-denied';
  readonly statusCode = 403;

  constructor(
    readonly action: string,
    readonly target: string,
    message = `Ops-triage role is read-only and cannot perform '${action}' on '${target}'`,
  ) {
    super(message);
    this.name = 'OpsTriagePermissionError';
  }
}

export class UncertainIncidentJiraError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UncertainIncidentJiraError';
  }
}

export interface IncidentTelemetryReader {
  readLogs?(service: string, query: string): Promise<IncidentEvidence[]>;
  readMetrics?(service: string, query: string): Promise<IncidentEvidence[]>;
  readTraces?(service: string, query: string): Promise<IncidentEvidence[]>;
  readDeployHistory?(service: string): Promise<IncidentEvidence[]>;
  readServiceHealth?(service: string): Promise<IncidentEvidence[]>;
}

export interface OpsTriageToolbox {
  readLogs(service: string, query: string): Promise<IncidentEvidence[]>;
  readMetrics(service: string, query: string): Promise<IncidentEvidence[]>;
  readTraces(service: string, query: string): Promise<IncidentEvidence[]>;
  readDeployHistory(service: string): Promise<IncidentEvidence[]>;
  readServiceHealth(service: string): Promise<IncidentEvidence[]>;
  executeAction<T>(action: string, target: string, run: () => T): T;
  auditLog(): OpsTriagePermissionAuditEntry[];
}

export interface IncidentInvestigationResult {
  rootCauseSummary: string;
  evidence: IncidentEvidence[];
  proposedTitle: string;
}

export interface IncidentJiraBugProposalInput {
  fingerprint: string;
  issueType: 'Bug';
  title: string;
  rootCauseSummary: string;
  evidence: IncidentEvidence[];
  signal: LiveErrorSignal;
  deniedWriteCount: number;
  labels: string[];
}

export interface IncidentJiraClient {
  searchSimilar(input: { fingerprint: string; title: string }): Promise<SimilarAgentTask[]>;
  createBugProposal(input: IncidentJiraBugProposalInput): Promise<{ key: string; url?: string }>;
  ensureProposalState(key: string, enforceInactive?: boolean): Promise<{ status: string; labels: string[]; url?: string }>;
}

export interface IncidentUrgentNotificationInput {
  incidentId: string;
  signal: LiveErrorSignal;
  rootCauseSummary: string;
  evidence: IncidentEvidence[];
  taskKey: string | null;
  taskUrl?: string;
  deniedWriteCount: number;
  supervisor: string;
}

export interface IncidentUrgentNotifier {
  notifyUrgent(input: IncidentUrgentNotificationInput): Promise<void>;
}

export interface IncidentTriageDependencies {
  store: IncidentTriageStore;
  jira?: IncidentJiraClient;
  urgentNotifier?: IncidentUrgentNotifier;
  telemetry?: IncidentTelemetryReader;
  investigate?: (signal: LiveErrorSignal, toolbox: OpsTriageToolbox) => Promise<IncidentInvestigationResult>;
  supervisor?: string;
  now?: () => Date;
  sleep?: (delayMs: number) => Promise<void>;
}

function normalizeText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function similarTitle(first: string, second: string): boolean {
  if (normalizeText(first) === normalizeText(second)) return true;
  const tokens = (value: string) => new Set(normalizeText(value).match(/[a-z0-9]+/g) ?? []);
  const firstTokens = tokens(first);
  const secondTokens = tokens(second);
  const smaller = Math.min(firstTokens.size, secondTokens.size);
  if (smaller < 2) return false;
  const overlap = [...firstTokens].filter((token) => secondTokens.has(token)).length;
  return overlap / smaller >= 0.75;
}

export function incidentFingerprint(signal: Pick<LiveErrorSignal, 'projectKey' | 'service' | 'environment' | 'errorType' | 'message'>): string {
  return createHash('sha256')
    .update([
      signal.projectKey.trim().toUpperCase(),
      normalizeText(signal.service),
      normalizeText(signal.environment),
      normalizeText(signal.errorType),
      normalizeText(signal.message),
    ].join('\n'))
    .digest('hex');
}

export function incidentFingerprintLabel(fingerprint: string): string {
  return `pce-incident-${fingerprint}`;
}

export function isOpsTriageReadOnlyAction(action: string): action is OpsTriageReadOnlyAction {
  return (OPS_TRIAGE_READ_ONLY_ACTIONS as readonly string[]).includes(action);
}

export function enforceOpsTriagePermission(
  action: string,
  target: string,
  auditLog: OpsTriagePermissionAuditEntry[],
  now: () => Date = () => new Date(),
): OpsTriagePermissionAuditEntry {
  const normalizedAction = action.trim();
  const normalizedTarget = target.trim();
  const recordedAt = now().toISOString();
  if (isOpsTriageReadOnlyAction(normalizedAction)) {
    const entry: OpsTriagePermissionAuditEntry = {
      action: normalizedAction,
      target: normalizedTarget,
      allowed: true,
      reason: 'Permitted by Ops-triage read-only policy',
      recordedAt,
    };
    auditLog.push(entry);
    return entry;
  }
  const error = new OpsTriagePermissionError(normalizedAction, normalizedTarget);
  auditLog.push({
    action: normalizedAction,
    target: normalizedTarget,
    allowed: false,
    reason: error.message,
    recordedAt,
  });
  throw error;
}

export function createOpsTriageToolbox(options: {
  telemetry?: IncidentTelemetryReader;
  now?: () => Date;
  initialAudit?: OpsTriagePermissionAuditEntry[];
} = {}): OpsTriageToolbox {
  const audit: OpsTriagePermissionAuditEntry[] = options.initialAudit ? structuredClone(options.initialAudit) : [];
  const now = options.now ?? (() => new Date());
  const telemetry = options.telemetry ?? {};

  return {
    async readLogs(service, query) {
      enforceOpsTriagePermission('read:logs', `${service}?q=${query}`, audit, now);
      return telemetry.readLogs ? telemetry.readLogs(service, query) : [];
    },
    async readMetrics(service, query) {
      enforceOpsTriagePermission('read:metrics', `${service}?q=${query}`, audit, now);
      return telemetry.readMetrics ? telemetry.readMetrics(service, query) : [];
    },
    async readTraces(service, query) {
      enforceOpsTriagePermission('read:traces', `${service}?q=${query}`, audit, now);
      return telemetry.readTraces ? telemetry.readTraces(service, query) : [];
    },
    async readDeployHistory(service) {
      enforceOpsTriagePermission('read:deploy-history', service, audit, now);
      return telemetry.readDeployHistory ? telemetry.readDeployHistory(service) : [];
    },
    async readServiceHealth(service) {
      enforceOpsTriagePermission('read:service-health', service, audit, now);
      return telemetry.readServiceHealth ? telemetry.readServiceHealth(service) : [];
    },
    executeAction<T>(action: string, target: string, run: () => T): T {
      enforceOpsTriagePermission(action, target, audit, now);
      return run();
    },
    auditLog() {
      return structuredClone(audit);
    },
  };
}

function normalizeTitleSegment(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function defaultProposedTitle(signal: Pick<LiveErrorSignal, 'service' | 'environment' | 'errorType'>): string {
  return `[Incident] ${signal.service} (${signal.environment}): ${signal.errorType}`;
}

function matchesIncidentTitle(
  candidateTitle: string,
  proposedTitle: string,
  signal: Pick<LiveErrorSignal, 'service' | 'environment' | 'errorType'>,
): boolean {
  if (!similarTitle(candidateTitle, proposedTitle)) return false;
  const normalizedCandidate = ` ${normalizeTitleSegment(candidateTitle)} `;
  const requiredSegments = [signal.service, signal.environment, signal.errorType]
    .map(normalizeTitleSegment)
    .filter((segment) => segment.length > 0);
  return requiredSegments.every((segment) => normalizedCandidate.includes(` ${segment} `));
}

async function defaultInvestigate(
  signal: LiveErrorSignal,
  toolbox: OpsTriageToolbox,
): Promise<IncidentInvestigationResult> {
  const [logs, metrics, deploys, health] = await Promise.all([
    toolbox.readLogs(signal.service, signal.errorType),
    toolbox.readMetrics(signal.service, 'error_rate'),
    toolbox.readDeployHistory(signal.service),
    toolbox.readServiceHealth(signal.service),
  ]);
  const alertEvidence: IncidentEvidence = {
    kind: 'alert',
    title: `${signal.errorType} in ${signal.service} (${signal.environment})`,
    summary: signal.message.slice(0, 1_000),
    ...(signal.sourceUrl ? { url: signal.sourceUrl } : {}),
    observedAt: signal.occurredAt,
  };
  const telemetryEvidence = [...logs, ...metrics, ...deploys, ...health];
  const evidence = [alertEvidence, ...telemetryEvidence];
  const rootCauseSummary = telemetryEvidence.length > 0
    ? `Read-only Ops-triage investigation of ${signal.service} (${signal.environment}) corroborated ${signal.errorType} with ${telemetryEvidence.length} telemetry signal(s): ${telemetryEvidence.slice(0, 3).map((item) => `[${item.kind}] ${item.summary.trim().slice(0, 160)}`).join('; ')}`
    : `Preliminary alert-only Ops-triage summary for ${signal.service} (${signal.environment}) on ${signal.errorType} (no corroborating telemetry evidence returned from read-only checks): ${signal.message.trim().slice(0, 400)}`;
  return {
    rootCauseSummary,
    evidence,
    proposedTitle: defaultProposedTitle(signal),
  };
}

function defaultSleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs).unref();
  });
}

function isUrgentSignal(signal: LiveErrorSignal): boolean {
  return signal.urgent ?? signal.severity === 'critical';
}

export async function triageIncident(
  signal: LiveErrorSignal,
  dependencies: IncidentTriageDependencies,
): Promise<IncidentTriageRecord> {
  const fingerprint = incidentFingerprint(signal);
  const runLocked = () => triageIncidentUnlocked(signal, fingerprint, dependencies);
  if (dependencies.store.withFingerprintLock) {
    return dependencies.store.withFingerprintLock(signal.projectKey, fingerprint, runLocked);
  }
  return runLocked();
}

async function triageIncidentUnlocked(
  signal: LiveErrorSignal,
  fingerprint: string,
  dependencies: IncidentTriageDependencies,
): Promise<IncidentTriageRecord> {
  const now = dependencies.now ?? (() => new Date());
  const urgent = isUrgentSignal(signal);

  const priorBySignal = await dependencies.store.findBySignalId(signal.projectKey, signal.signalId);
  if (priorBySignal && priorBySignal.status !== 'create-uncertain') {
    if (urgent && dependencies.urgentNotifier && !priorBySignal.urgentSlackNotifiedAt && !priorBySignal.urgentSlackDetail) {
      const priorByFingerprint = await dependencies.store.findLatestByFingerprint(signal.projectKey, fingerprint);
      const notifiedElsewhere = priorByFingerprint
        && priorByFingerprint.incidentId !== priorBySignal.incidentId
        && priorByFingerprint.urgentSlackNotifiedAt
        ? priorByFingerprint
        : null;
      if (notifiedElsewhere) {
        const detailText = `Suppressed duplicate urgent Slack alert; fingerprint already notified in incident ${notifiedElsewhere.incidentId}`;
        if (dependencies.store.recordUrgentSlackResult) {
          return dependencies.store.recordUrgentSlackResult(priorBySignal.incidentId, priorBySignal.urgentSlackNotifiedAt, detailText);
        }
        const latest = await dependencies.store.read(priorBySignal.incidentId) ?? priorBySignal;
        return dependencies.store.save({ ...latest, urgentSlackDetail: detailText });
      }
      const supervisor = dependencies.supervisor ?? 'U_SUPERVISOR';
      await dependencies.urgentNotifier.notifyUrgent({
        incidentId: priorBySignal.incidentId,
        signal: priorBySignal.signal,
        rootCauseSummary: priorBySignal.rootCauseSummary ?? '',
        evidence: priorBySignal.evidence,
        taskKey: priorBySignal.proposedTaskKey,
        ...(priorBySignal.proposedTaskUrl ? { taskUrl: priorBySignal.proposedTaskUrl } : {}),
        deniedWriteCount: priorBySignal.deniedWriteCount,
        supervisor,
      });
      const notifiedAt = now().toISOString();
      const deliveredDetail = `Urgent Slack incident notification delivered to ${supervisor}`;
      if (dependencies.store.recordUrgentSlackResult) {
        return dependencies.store.recordUrgentSlackResult(priorBySignal.incidentId, notifiedAt, deliveredDetail);
      }
      const latest = await dependencies.store.read(priorBySignal.incidentId) ?? priorBySignal;
      return dependencies.store.save({
        ...latest,
        urgentSlackNotifiedAt: notifiedAt,
        urgentSlackDetail: deliveredDetail,
      });
    }
    return priorBySignal;
  }

  const incidentId = priorBySignal?.incidentId ?? randomUUID();
  const toolbox = createOpsTriageToolbox({
    telemetry: dependencies.telemetry,
    now,
    initialAudit: priorBySignal?.permissionAudit,
  });

  const investigation = priorBySignal?.rootCauseSummary
    ? {
        rootCauseSummary: priorBySignal.rootCauseSummary,
        evidence: priorBySignal.evidence,
        proposedTitle: defaultProposedTitle(signal),
      }
    : await (dependencies.investigate ?? defaultInvestigate)(signal, toolbox);

  const permissionAudit = toolbox.auditLog();
  const deniedWriteCount = permissionAudit.filter((entry) => !entry.allowed).length;
  const baseLabels = ['bug', 'disengaged', 'pc-erwin-ops-triage', incidentFingerprintLabel(fingerprint)];

  const priorByFingerprint = await dependencies.store.findLatestByFingerprint(signal.projectKey, fingerprint);
  const existingStoreProposal = priorByFingerprint
    && priorByFingerprint.incidentId !== incidentId
    && priorByFingerprint.status !== 'create-uncertain'
    && priorByFingerprint.status !== 'failed'
    && (priorByFingerprint.proposedTaskKey || priorByFingerprint.status === 'proposed')
    ? priorByFingerprint
    : null;

  let status: IncidentTriageStatus = 'proposed';
  let proposalStatus: IncidentProposalStatus = 'created';
  let proposedTaskKey: string | null = existingStoreProposal?.proposedTaskKey ?? null;
  let proposedTaskUrl: string | null = existingStoreProposal?.proposedTaskUrl ?? null;
  let proposedTaskStatus: string | null = existingStoreProposal?.proposedTaskStatus ?? 'Awaiting Human';
  let proposedTaskLabels: string[] = existingStoreProposal?.proposedTaskLabels.length
    ? [...existingStoreProposal.proposedTaskLabels]
    : [...baseLabels];
  let detail = '';

  if (existingStoreProposal) {
    status = 'duplicate';
    proposalStatus = 'existing';
    detail = proposedTaskKey
      ? `Duplicate incident fingerprint matched existing proposed bug Task ${proposedTaskKey}; no duplicate Task was created`
      : `Duplicate incident fingerprint matched existing triage record ${existingStoreProposal.incidentId}; no duplicate Task was created`;
  } else if (dependencies.jira) {
    const hasUncertainFingerprint = priorBySignal?.status === 'create-uncertain'
      || (priorByFingerprint?.incidentId !== incidentId && priorByFingerprint?.status === 'create-uncertain');
    let similar: SimilarAgentTask[] = [];
    for (let attempt = 0;; attempt += 1) {
      similar = await dependencies.jira.searchSimilar({ fingerprint, title: investigation.proposedTitle });
      const indexed = similar.some((task) => task.labels.includes(incidentFingerprintLabel(fingerprint)));
      if (!hasUncertainFingerprint || indexed || attempt === 3) break;
      await (dependencies.sleep ?? defaultSleep)(500 * 2 ** attempt);
    }

    const fingerprintMatch = similar.find((task) => task.labels.includes(incidentFingerprintLabel(fingerprint)));
    if (hasUncertainFingerprint && !fingerprintMatch) {
      throw new Error(`Jira has not indexed the uncertain incident bug proposal for ${investigation.proposedTitle}; retrying later avoids a duplicate Task`);
    }
    const titleMatch = similar.find((task) => matchesIncidentTitle(task.title, investigation.proposedTitle, signal));

    if (!fingerprintMatch && titleMatch) {
      status = 'duplicate';
      proposalStatus = 'existing';
      proposedTaskKey = titleMatch.key;
      proposedTaskUrl = titleMatch.url ?? null;
      proposedTaskStatus = titleMatch.status;
      proposedTaskLabels = [...titleMatch.labels];
      detail = `Similar existing Task ${titleMatch.key} already covers this incident; no duplicate Task was created`;
    } else if (fingerprintMatch) {
      proposedTaskKey = fingerprintMatch.key;
      proposedTaskUrl = fingerprintMatch.url ?? null;
      if (priorBySignal?.status === 'create-uncertain') {
        status = 'proposed';
        proposalStatus = 'created';
      } else {
        status = 'duplicate';
        proposalStatus = 'existing';
      }
      const state = await dependencies.jira.ensureProposalState(fingerprintMatch.key, true);
      proposedTaskStatus = state.status;
      proposedTaskLabels = [...state.labels];
      proposedTaskUrl = state.url ?? proposedTaskUrl;
      detail = proposalStatus === 'created'
        ? `Recovered proposed bug Task ${fingerprintMatch.key} in ${state.status} with disengaged pending human approval`
        : `Existing incident bug Task ${fingerprintMatch.key} already exists in Jira; no duplicate Task was created`;
    } else {
      try {
        const created = await dependencies.jira.createBugProposal({
          fingerprint,
          issueType: 'Bug',
          title: investigation.proposedTitle,
          rootCauseSummary: investigation.rootCauseSummary,
          evidence: investigation.evidence,
          signal,
          deniedWriteCount,
          labels: baseLabels,
        });
        proposedTaskKey = created.key;
        proposedTaskUrl = created.url ?? null;
      } catch (error) {
        if (error instanceof UncertainIncidentJiraError) {
          await dependencies.store.save({
            incidentId,
            projectKey: signal.projectKey,
            signalId: signal.signalId,
            fingerprint,
            service: signal.service,
            environment: signal.environment,
            severity: signal.severity,
            urgent,
            status: 'create-uncertain',
            signal,
            rootCauseSummary: investigation.rootCauseSummary,
            evidence: investigation.evidence,
            permissionAudit,
            deniedWriteCount,
            proposalStatus: 'create-uncertain',
            proposedTaskKey: null,
            proposedTaskUrl: null,
            proposedTaskStatus: null,
            proposedTaskLabels: [],
            urgentSlackNotifiedAt: priorBySignal?.urgentSlackNotifiedAt ?? null,
            urgentSlackDetail: priorBySignal?.urgentSlackDetail ?? null,
            detail: `Jira create response was uncertain for ${investigation.proposedTitle}; retry reconciles by fingerprint`,
          });
        }
        throw error;
      }

      const state = await dependencies.jira.ensureProposalState(proposedTaskKey, true);
      proposedTaskStatus = state.status;
      proposedTaskLabels = [...state.labels];
      proposedTaskUrl = state.url ?? proposedTaskUrl;
      status = 'proposed';
      proposalStatus = 'created';
      detail = `Proposed bug Task ${proposedTaskKey} is ${state.status} with disengaged; human activation requires removing the disengaged label and moving it to Ready`;
    }
  } else {
    status = 'proposed';
    proposalStatus = 'created';
    detail = 'Read-only Ops-triage completed; bug Task proposal recorded as Awaiting Human with disengaged (no external Jira configured)';
  }

  let record = await dependencies.store.save({
    incidentId,
    projectKey: signal.projectKey,
    signalId: signal.signalId,
    fingerprint,
    service: signal.service,
    environment: signal.environment,
    severity: signal.severity,
    urgent,
    status,
    signal,
    rootCauseSummary: investigation.rootCauseSummary,
    evidence: investigation.evidence,
    permissionAudit,
    deniedWriteCount,
    proposalStatus,
    proposedTaskKey,
    proposedTaskUrl,
    proposedTaskStatus,
    proposedTaskLabels,
    urgentSlackNotifiedAt: priorBySignal?.urgentSlackNotifiedAt ?? null,
    urgentSlackDetail: priorBySignal?.urgentSlackDetail ?? null,
    detail,
  });

  if (urgent && dependencies.urgentNotifier && !record.urgentSlackNotifiedAt) {
    if (existingStoreProposal?.urgentSlackNotifiedAt) {
      const detailText = `Suppressed duplicate urgent Slack alert; fingerprint already notified in incident ${existingStoreProposal.incidentId}`;
      record = dependencies.store.recordUrgentSlackResult
        ? await dependencies.store.recordUrgentSlackResult(record.incidentId, record.urgentSlackNotifiedAt, detailText)
        : await dependencies.store.save({ ...(await dependencies.store.read(record.incidentId) ?? record), urgentSlackDetail: detailText });
    } else {
      const supervisor = dependencies.supervisor ?? 'U_SUPERVISOR';
      await dependencies.urgentNotifier.notifyUrgent({
        incidentId: record.incidentId,
        signal,
        rootCauseSummary: investigation.rootCauseSummary,
        evidence: investigation.evidence,
        taskKey: proposedTaskKey,
        ...(proposedTaskUrl ? { taskUrl: proposedTaskUrl } : {}),
        deniedWriteCount,
        supervisor,
      });
      const notifiedAt = now().toISOString();
      const deliveredDetail = `Urgent Slack incident notification delivered to ${supervisor}`;
      record = dependencies.store.recordUrgentSlackResult
        ? await dependencies.store.recordUrgentSlackResult(record.incidentId, notifiedAt, deliveredDetail)
        : await dependencies.store.save({
            ...(await dependencies.store.read(record.incidentId) ?? record),
            urgentSlackNotifiedAt: notifiedAt,
            urgentSlackDetail: deliveredDetail,
          });
    }
  }

  return record;
}

interface JiraIssueResponse {
  key?: string;
  fields?: {
    summary?: string;
    status?: { name?: string };
    labels?: unknown;
  };
}

function jiraAdfText(text: string) {
  return {
    type: 'doc',
    version: 1,
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  };
}

export function createJiraIncidentBugClient(config: {
  baseUrl: string;
  projectKey: string;
  authorization: string;
  runField?: string;
  cloudId?: string;
  send?: typeof fetch;
}): IncidentJiraClient {
  const base = URL.parse(config.baseUrl);
  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(base?.hostname ?? '');
  if (!base || (base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback)) || base.username || base.password || base.search || base.hash) {
    throw new Error('Jira baseUrl must be an HTTPS URL, or loopback HTTP for local fixtures, without credentials, query or fragment.');
  }
  if (!/^[A-Z][A-Z0-9_]+$/.test(config.projectKey)) throw new Error('Jira projectKey is invalid.');
  if (config.runField && !/^customfield_[1-9][0-9]*$/.test(config.runField)) throw new Error('Jira runField must be a Jira custom field id.');
  const jiraBase = base;
  const root = config.cloudId
    ? `https://api.atlassian.com/ex/jira/${config.cloudId}`
    : jiraBase.href.replace(/\/+$/, '');
  const send = config.send ?? fetch;

  async function request<T = unknown>(path: string, method = 'GET', body?: unknown, uncertainWrite = false): Promise<T> {
    let response: Response;
    try {
      response = await send(`${root}${path}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
        headers: {
          Authorization: config.authorization,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      if (uncertainWrite) {
        throw new UncertainIncidentJiraError(`Jira create response was not received: ${error instanceof Error ? error.message : String(error)}`);
      }
      throw error;
    }
    if (!response.ok) {
      const message = `Jira request failed (HTTP ${response.status})`;
      if (uncertainWrite && (response.status === 408 || response.status >= 500)) {
        throw new UncertainIncidentJiraError(message);
      }
      throw new Error(message);
    }
    if (response.status === 204 || (method !== 'GET' && method !== 'POST')) return undefined as T;
    const text = await response.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  function issueUrl(key: string) {
    return `${jiraBase.href.replace(/\/+$/, '')}/browse/${encodeURIComponent(key)}`;
  }

  function similarTask(issue: JiraIssueResponse): SimilarAgentTask | null {
    if (!issue.key || !issue.fields?.summary || !issue.fields.status?.name || !Array.isArray(issue.fields.labels)) return null;
    return {
      key: issue.key,
      title: issue.fields.summary,
      status: issue.fields.status.name,
      labels: issue.fields.labels.filter((label): label is string => typeof label === 'string'),
      url: issueUrl(issue.key),
    };
  }

  return {
    async searchSimilar({ fingerprint, title }) {
      const label = incidentFingerprintLabel(fingerprint);
      const escapedTitle = title.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
      const jql = `project = "${config.projectKey}" AND (labels = "${label}" OR summary ~ "${escapedTitle}")`;
      const query = new URLSearchParams({
        jql,
        maxResults: '20',
        fields: 'summary,status,labels',
      });
      const result = await request<{ issues?: JiraIssueResponse[] }>(`/rest/api/3/search/jql?${query}`);
      return (result.issues ?? []).map(similarTask).filter((task): task is SimilarAgentTask => task !== null);
    },

    async createBugProposal(input) {
      const evidenceLines = input.evidence.map((item) => (
        `- [${item.kind}] ${item.title}: ${item.summary}${item.url ? ` (${item.url})` : ''}`
      ));
      const descriptionLines = [
        `pc-erwin-incident-fingerprint: ${input.fingerprint}`,
        `Signal ID: ${input.signal.signalId}`,
        `Service: ${input.signal.service} (${input.signal.environment}) | Severity: ${input.signal.severity}`,
        `Root-cause summary: ${input.rootCauseSummary}`,
        'Evidence:',
        ...evidenceLines,
        ...(input.deniedWriteCount > 0
          ? [`Ops-triage permission guard: denied ${input.deniedWriteCount} attempted production write(s).`]
          : []),
        'Created by PC Erwin Ops-triage as an inactive bug Task proposal.',
        'Human activation: remove the disengaged label, then move this Task to Ready.',
      ];

      const created = await request<{ key?: string }>('/rest/api/3/issue', 'POST', {
        fields: {
          project: { key: config.projectKey },
          issuetype: { name: input.issueType },
          summary: input.title.slice(0, 255),
          labels: input.labels,
          ...(config.runField ? { [config.runField]: 1 } : {}),
          description: jiraAdfText(descriptionLines.join('\n')),
        },
      }, true);
      if (!created.key) throw new Error('Jira did not return the created incident bug Task key.');
      return { key: created.key, url: issueUrl(created.key) };
    },

    async ensureProposalState(key, enforceInactive = true) {
      const issue = await request<JiraIssueResponse>(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=status,labels`);
      const labels = Array.isArray(issue.fields?.labels)
        ? issue.fields.labels.filter((label): label is string => typeof label === 'string')
        : [];
      let status = issue.fields?.status?.name ?? '';
      const activatedStatuses = new Set(['In Progress', 'Waiting', 'Blocked', 'Done', 'Cancelled', 'Failed']);
      if (enforceInactive && status !== 'Awaiting Human' && labels.includes('disengaged') && !activatedStatuses.has(status)) {
        const transitions = await request<{ transitions?: { id: string; to?: { name?: string } }[] }>(
          `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`,
        );
        const target = transitions.transitions?.find((transition) => transition.to?.name === 'Awaiting Human');
        if (!target) throw new Error(`Jira has no available transition to Awaiting Human for ${key}`);
        await request(`/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, 'POST', { transition: { id: target.id } });
        status = 'Awaiting Human';
      }
      return { status, labels, url: issueUrl(key) };
    },
  };
}

export function createIncidentUrgentSlackNotifier(
  config: { url: string; token: string },
  send = fetch,
): IncidentUrgentNotifier {
  const url = URL.parse(config.url);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Urgent incident Slack delivery requires an HTTP(S) n8n URL without credentials, query or fragment.');
  }

  return {
    async notifyUrgent(input) {
      const taskNote = input.taskKey
        ? `Proposed bug Task ${input.taskKey} (Awaiting Human + disengaged).`
        : 'Proposed bug Task recorded (Awaiting Human + disengaged).';
      const writeNote = input.deniedWriteCount > 0
        ? ` Ops-triage denied ${input.deniedWriteCount} production write attempt(s).`
        : '';
      const header = `URGENT INCIDENT [${input.signal.severity.toUpperCase()}] ${input.signal.service} (${input.signal.environment}): ${input.signal.errorType}. ${taskNote}${writeNote}`;
      const validLinks = [
        ...(input.taskUrl && evidenceLink(input.taskUrl, true) ? [{ url: input.taskUrl, text: `Open ${input.taskKey ?? 'proposed bug Task'}` }] : []),
        ...input.evidence
          .filter((item): item is IncidentEvidence & { url: string } => Boolean(item.url && evidenceLink(item.url, true)))
          .slice(0, 3)
          .map((item) => ({ url: item.url, text: item.title.slice(0, 80) })),
      ];

      const response = await send(url.href, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
        headers: {
          authorization: `Bearer ${config.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          recipient: input.supervisor,
          message: {
            text: `${header} | Root cause: ${input.rootCauseSummary.slice(0, 400)}${input.taskUrl ? ` | Task: ${input.taskUrl}` : ''}`,
            mrkdwn: false,
            unfurl_links: false,
            unfurl_media: false,
            blocks: [
              { type: 'section', text: { type: 'plain_text', text: header.slice(0, 2_500) } },
              { type: 'section', text: { type: 'plain_text', text: `Root cause: ${input.rootCauseSummary}`.slice(0, 2_500) } },
              ...(validLinks.length > 0
                ? [{
                    type: 'rich_text',
                    elements: [{
                      type: 'rich_text_section',
                      elements: validLinks.flatMap((link, index) => [
                        ...(index > 0 ? [{ type: 'text', text: ' | ' }] : []),
                        { type: 'link', url: link.url, text: link.text },
                      ]),
                    }],
                  }]
                : []),
            ],
          },
        }),
      });
      if (!response.ok) throw new Error(`n8n urgent Slack incident delivery failed (HTTP ${response.status})`);
    },
  };
}
