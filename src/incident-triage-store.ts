import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  IncidentEvidence,
  IncidentProposalStatus,
  IncidentSeverity,
  IncidentTriageRecord,
  IncidentTriageStatus,
  LiveErrorSignal,
  OpsTriagePermissionAuditEntry,
} from './incident-triage';

export type IncidentTriageSaveInput = Omit<IncidentTriageRecord, 'createdAt' | 'updatedAt'>;

export interface IncidentTriageListFilter {
  projectKey?: string;
  status?: IncidentTriageStatus;
  limit?: number;
  offset?: number;
}

export interface IncidentTriageStore {
  read(incidentId: string): Promise<IncidentTriageRecord | null>;
  findBySignalId(projectKey: string, signalId: string): Promise<IncidentTriageRecord | null>;
  findLatestByFingerprint(projectKey: string, fingerprint: string): Promise<IncidentTriageRecord | null>;
  save(record: IncidentTriageSaveInput): Promise<IncidentTriageRecord>;
  recordUrgentSlackResult?(
    incidentId: string,
    urgentSlackNotifiedAt: string | null,
    urgentSlackDetail: string,
  ): Promise<IncidentTriageRecord>;
  list(filter?: IncidentTriageListFilter): Promise<IncidentTriageRecord[]>;
  withFingerprintLock?<T>(projectKey: string, fingerprint: string, run: () => Promise<T>): Promise<T>;
}

function copy<T>(value: T): T {
  return structuredClone(value);
}

export function inMemoryIncidentTriageStore(): IncidentTriageStore {
  const records = new Map<string, IncidentTriageRecord>();
  const locks = new Map<string, Promise<void>>();
  return {
    async withFingerprintLock<T>(projectKey: string, fingerprint: string, run: () => Promise<T>): Promise<T> {
      const key = `${projectKey}:${fingerprint}`;
      const previous = locks.get(key) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolve) => { release = resolve; });
      const chained = previous.then(() => current);
      locks.set(key, chained);
      await previous;
      try {
        return await run();
      } finally {
        release();
        if (locks.get(key) === chained) locks.delete(key);
      }
    },
    async read(incidentId) {
      const found = records.get(incidentId);
      return found ? copy(found) : null;
    },
    async findBySignalId(projectKey, signalId) {
      for (const record of records.values()) {
        if (record.projectKey === projectKey && record.signalId === signalId) {
          return copy(record);
        }
      }
      return null;
    },
    async findLatestByFingerprint(projectKey, fingerprint) {
      const matches = [...records.values()]
        .filter((record) => record.projectKey === projectKey && record.fingerprint === fingerprint)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return matches[0] ? copy(matches[0]) : null;
    },
    async save(input) {
      const existing = records.get(input.incidentId);
      const now = new Date().toISOString();
      const record: IncidentTriageRecord = {
        ...copy(input),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      records.set(record.incidentId, copy(record));
      return copy(record);
    },
    async recordUrgentSlackResult(incidentId, urgentSlackNotifiedAt, urgentSlackDetail) {
      const existing = records.get(incidentId);
      if (!existing) throw new Error(`Incident triage record ${incidentId} not found`);
      const updated: IncidentTriageRecord = {
        ...copy(existing),
        urgentSlackNotifiedAt,
        urgentSlackDetail,
        updatedAt: new Date().toISOString(),
      };
      records.set(incidentId, copy(updated));
      return copy(updated);
    },
    async list(filter = {}) {
      const limit = Math.min(200, Math.max(1, filter.limit ?? 50));
      const offset = Math.max(0, filter.offset ?? 0);
      return [...records.values()]
        .filter((record) => (!filter.projectKey || record.projectKey === filter.projectKey)
          && (!filter.status || record.status === filter.status))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(offset, offset + limit)
        .map(copy);
    },
  };
}

interface IncidentTriageRow {
  incident_id: string;
  project_key: string;
  signal_id: string;
  fingerprint: string;
  service: string;
  environment: string;
  severity: IncidentSeverity;
  urgent: boolean;
  status: IncidentTriageStatus;
  signal: LiveErrorSignal;
  root_cause_summary: string | null;
  evidence: IncidentEvidence[];
  permission_audit: OpsTriagePermissionAuditEntry[];
  denied_write_count: number;
  proposal_status: IncidentProposalStatus | null;
  proposed_task_key: string | null;
  proposed_task_url: string | null;
  proposed_task_status: string | null;
  proposed_task_labels: string[];
  urgent_slack_notified_at: Date | string | null;
  urgent_slack_detail: string | null;
  detail: string;
  created_at: Date | string;
  updated_at: Date | string;
}

const incidentColumns = `incident_id, project_key, signal_id, fingerprint, service, environment, severity,
  urgent, status, signal, root_cause_summary, evidence, permission_audit, denied_write_count,
  proposal_status, proposed_task_key, proposed_task_url, proposed_task_status, proposed_task_labels,
  urgent_slack_notified_at, urgent_slack_detail, detail, created_at, updated_at`;

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function rowToRecord(row: IncidentTriageRow): IncidentTriageRecord {
  return {
    incidentId: row.incident_id,
    projectKey: row.project_key,
    signalId: row.signal_id,
    fingerprint: row.fingerprint,
    service: row.service,
    environment: row.environment,
    severity: row.severity,
    urgent: row.urgent,
    status: row.status,
    signal: row.signal,
    rootCauseSummary: row.root_cause_summary,
    evidence: Array.isArray(row.evidence) ? row.evidence : [],
    permissionAudit: Array.isArray(row.permission_audit) ? row.permission_audit : [],
    deniedWriteCount: row.denied_write_count,
    proposalStatus: row.proposal_status,
    proposedTaskKey: row.proposed_task_key,
    proposedTaskUrl: row.proposed_task_url,
    proposedTaskStatus: row.proposed_task_status,
    proposedTaskLabels: Array.isArray(row.proposed_task_labels) ? row.proposed_task_labels : [],
    urgentSlackNotifiedAt: row.urgent_slack_notified_at ? iso(row.urgent_slack_notified_at) : null,
    urgentSlackDetail: row.urgent_slack_detail,
    detail: row.detail,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

type PgQueryable = {
  query<T = unknown>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
};

export function pgIncidentTriageStore(pool: PgQueryable & {
  connect?: () => Promise<PgQueryable & { release(): void }>;
}): IncidentTriageStore {
  const lockedClient = new AsyncLocalStorage<PgQueryable>();
  const localLocks = new Map<string, Promise<void>>();
  const activeDb = () => lockedClient.getStore() ?? pool;

  return {
    async withFingerprintLock<T>(projectKey: string, fingerprint: string, run: () => Promise<T>): Promise<T> {
      const lockKey = `incident-triage:${projectKey}:${fingerprint}`;
      const previous = localLocks.get(lockKey) ?? Promise.resolve();
      let releaseLocal!: () => void;
      const current = new Promise<void>((resolve) => { releaseLocal = resolve; });
      const chained = previous.then(() => current);
      localLocks.set(lockKey, chained);
      await previous;
      try {
        if (!pool.connect) return await run();
        const client = await pool.connect();
        try {
          await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey]);
          return await lockedClient.run(client, run);
        } finally {
          try {
            await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]);
          } finally {
            client.release();
          }
        }
      } finally {
        releaseLocal();
        if (localLocks.get(lockKey) === chained) localLocks.delete(lockKey);
      }
    },
    async read(incidentId) {
      const { rows } = await activeDb().query<IncidentTriageRow>(
        `SELECT ${incidentColumns} FROM incident_triage_runs WHERE incident_id = $1`,
        [incidentId],
      );
      return rows[0] ? rowToRecord(rows[0]) : null;
    },
    async findBySignalId(projectKey, signalId) {
      const { rows } = await activeDb().query<IncidentTriageRow>(
        `SELECT ${incidentColumns} FROM incident_triage_runs WHERE project_key = $1 AND signal_id = $2`,
        [projectKey, signalId],
      );
      return rows[0] ? rowToRecord(rows[0]) : null;
    },
    async findLatestByFingerprint(projectKey, fingerprint) {
      const { rows } = await activeDb().query<IncidentTriageRow>(
        `SELECT ${incidentColumns}
         FROM incident_triage_runs
         WHERE project_key = $1 AND fingerprint = $2
         ORDER BY created_at DESC
         LIMIT 1`,
        [projectKey, fingerprint],
      );
      return rows[0] ? rowToRecord(rows[0]) : null;
    },
    async save(record) {
      const { rows } = await activeDb().query<IncidentTriageRow>(
        `INSERT INTO incident_triage_runs (
          incident_id, project_key, signal_id, fingerprint, service, environment, severity,
          urgent, status, signal, root_cause_summary, evidence, permission_audit, denied_write_count,
          proposal_status, proposed_task_key, proposed_task_url, proposed_task_status, proposed_task_labels,
          urgent_slack_notified_at, urgent_slack_detail, detail
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12::jsonb,$13::jsonb,$14,$15,$16,$17,$18,$19::jsonb,$20,$21,$22
        )
        ON CONFLICT (incident_id) DO UPDATE SET
          status = EXCLUDED.status,
          root_cause_summary = EXCLUDED.root_cause_summary,
          evidence = EXCLUDED.evidence,
          permission_audit = EXCLUDED.permission_audit,
          denied_write_count = EXCLUDED.denied_write_count,
          proposal_status = EXCLUDED.proposal_status,
          proposed_task_key = EXCLUDED.proposed_task_key,
          proposed_task_url = EXCLUDED.proposed_task_url,
          proposed_task_status = EXCLUDED.proposed_task_status,
          proposed_task_labels = EXCLUDED.proposed_task_labels,
          urgent_slack_notified_at = EXCLUDED.urgent_slack_notified_at,
          urgent_slack_detail = EXCLUDED.urgent_slack_detail,
          detail = EXCLUDED.detail,
          updated_at = clock_timestamp()
        RETURNING ${incidentColumns}`,
        [
          record.incidentId,
          record.projectKey,
          record.signalId,
          record.fingerprint,
          record.service,
          record.environment,
          record.severity,
          record.urgent,
          record.status,
          JSON.stringify(record.signal),
          record.rootCauseSummary,
          JSON.stringify(record.evidence),
          JSON.stringify(record.permissionAudit),
          record.deniedWriteCount,
          record.proposalStatus,
          record.proposedTaskKey,
          record.proposedTaskUrl,
          record.proposedTaskStatus,
          JSON.stringify(record.proposedTaskLabels),
          record.urgentSlackNotifiedAt,
          record.urgentSlackDetail,
          record.detail,
        ],
      );
      return rowToRecord(rows[0]);
    },
    async recordUrgentSlackResult(incidentId, urgentSlackNotifiedAt, urgentSlackDetail) {
      const { rows } = await activeDb().query<IncidentTriageRow>(
        `UPDATE incident_triage_runs
         SET urgent_slack_notified_at = $2,
             urgent_slack_detail = $3,
             updated_at = clock_timestamp()
         WHERE incident_id = $1
         RETURNING ${incidentColumns}`,
        [incidentId, urgentSlackNotifiedAt, urgentSlackDetail],
      );
      if (!rows[0]) throw new Error(`Incident triage record ${incidentId} not found`);
      return rowToRecord(rows[0]);
    },
    async list(filter = {}) {
      const conditions: string[] = [];
      const values: unknown[] = [];
      if (filter.projectKey) {
        values.push(filter.projectKey);
        conditions.push(`project_key = $${values.length}`);
      }
      if (filter.status) {
        values.push(filter.status);
        conditions.push(`status = $${values.length}`);
      }
      const limit = Math.min(200, Math.max(1, filter.limit ?? 50));
      const offset = Math.max(0, filter.offset ?? 0);
      values.push(limit, offset);
      const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const { rows } = await activeDb().query<IncidentTriageRow>(
        `SELECT ${incidentColumns}
         FROM incident_triage_runs
         ${where}
         ORDER BY created_at DESC
         LIMIT $${values.length - 1} OFFSET $${values.length}`,
        values,
      );
      return rows.map(rowToRecord);
    },
  };
}
