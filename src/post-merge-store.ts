import type { Pool } from 'pg';
import type { RunKey, RunIdentity } from './contracts';
import type { PostMergeRecord } from './post-merge';

export type PostMergeRecordInput = Omit<PostMergeRecord, 'jiraKey' | 'run' | 'workflowId' | 'executionId' | 'createdAt' | 'updatedAt'>;

export type PostMergeRecordUpdate = Pick<PostMergeRecordInput, 'status' | 'jiraSync' | 'detail'>;

export interface PostMergeCloseReservation {
  jiraSync: PostMergeRecordInput['jiraSync'];
  detail: string;
}

export interface PostMergeStore {
  read(run: RunKey): Promise<PostMergeRecord | null>;
  save(identity: RunIdentity, input: PostMergeRecordInput): Promise<PostMergeRecord>;
  update(run: RunKey, update: (record: PostMergeRecord) => PostMergeRecordUpdate): Promise<PostMergeRecord>;
  beginClose(run: RunKey, reservation: PostMergeCloseReservation, leaseMs: number): Promise<PostMergeRecord | null>;
}

interface PostMergeRow {
  jira_key: string;
  run: number;
  workflow_id: string;
  execution_id: string;
  status: PostMergeRecord['status'];
  merge_event: unknown;
  deployment: unknown;
  metrics: unknown;
  documentation_changes: unknown;
  retro_proposals: unknown;
  links: unknown;
  summary: string;
  report_sha256: string;
  jira_sync: unknown;
  detail: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function json<T>(value: unknown, column: string): T {
  if (!value || typeof value !== 'object') throw new Error(`post_merge_runs.${column} is not a JSON object`);
  return value as T;
}

function recordFromRow(row: PostMergeRow): PostMergeRecord {
  return {
    jiraKey: row.jira_key,
    run: row.run,
    workflowId: row.workflow_id,
    executionId: row.execution_id,
    status: row.status,
    mergeEvent: json<PostMergeRecord['mergeEvent']>(row.merge_event, 'merge_event'),
    deployment: json<PostMergeRecord['deployment']>(row.deployment, 'deployment'),
    metrics: json<PostMergeRecord['metrics']>(row.metrics, 'metrics'),
    documentationChanges: Array.isArray(row.documentation_changes) ? row.documentation_changes as PostMergeRecord['documentationChanges'] : [],
    retroProposals: Array.isArray(row.retro_proposals) ? row.retro_proposals as PostMergeRecord['retroProposals'] : [],
    links: json<PostMergeRecord['links']>(row.links, 'links'),
    summary: row.summary,
    reportSha256: row.report_sha256,
    jiraSync: json<PostMergeRecord['jiraSync']>(row.jira_sync, 'jira_sync'),
    detail: row.detail,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function inputValues(identity: RunIdentity, input: PostMergeRecordInput): unknown[] {
  return [
    identity.jiraKey,
    identity.run,
    identity.workflowId,
    identity.executionId,
    input.status,
    JSON.stringify(input.mergeEvent),
    JSON.stringify(input.deployment),
    JSON.stringify(input.metrics),
    JSON.stringify(input.documentationChanges),
    JSON.stringify(input.retroProposals),
    JSON.stringify(input.links),
    input.summary,
    input.reportSha256,
    JSON.stringify(input.jiraSync),
    input.detail,
  ];
}

export function pgPostMergeStore(pool: Pick<Pool, 'query'>): PostMergeStore {
  const sql = `SELECT * FROM post_merge_runs WHERE jira_key = $1 AND run = $2`;
  return {
    async read(run) {
      const result = await pool.query<PostMergeRow>(sql, [run.jiraKey, run.run]);
      return result.rows[0] ? recordFromRow(result.rows[0]) : null;
    },

    async save(identity, input) {
      const result = await pool.query<PostMergeRow>(
        `INSERT INTO post_merge_runs
         (jira_key, run, workflow_id, execution_id, status, merge_event, deployment, metrics,
          documentation_changes, retro_proposals, links, summary, report_sha256, jira_sync, detail)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13,$14::jsonb,$15)
         ON CONFLICT (jira_key, run) DO NOTHING
         RETURNING *`,
        inputValues(identity, input),
      );
      if (result.rows[0]) return recordFromRow(result.rows[0]);
      const existing = await this.read(identity);
      if (!existing) throw new Error(`post-merge record disappeared for ${identity.jiraKey} Run ${identity.run}`);
      return existing;
    },

    async update(run, update) {
      const existing = await this.read(run);
      if (!existing) throw new Error(`No post-merge record for ${run.jiraKey} Run ${run.run}`);
      const next = update(existing);
      const result = await pool.query<PostMergeRow>(
        `UPDATE post_merge_runs SET
          status = $3,
          jira_sync = $4::jsonb,
          detail = $5,
          updated_at = now()
         WHERE jira_key = $1 AND run = $2
         RETURNING *`,
        [
          run.jiraKey,
          run.run,
          next.status,
          JSON.stringify(next.jiraSync),
          next.detail,
        ],
      );
      const row = result.rows[0];
      if (!row) throw new Error(`post-merge record disappeared for ${run.jiraKey} Run ${run.run}`);
      return recordFromRow(row);
    },

    async beginClose(run, reservation, leaseMs) {
      const result = await pool.query<PostMergeRow>(
        `UPDATE post_merge_runs SET
          status = 'closing',
          jira_sync = $3::jsonb,
          detail = $4,
          updated_at = now()
         WHERE jira_key = $1 AND run = $2
           AND (
             status = 'summarized'
             OR (status = 'closing' AND updated_at <= now() - ($5::double precision * interval '1 millisecond'))
           )
         RETURNING *`,
        [run.jiraKey, run.run, JSON.stringify(reservation.jiraSync), reservation.detail, leaseMs],
      );
      return result.rows[0] ? recordFromRow(result.rows[0]) : null;
    },
  };
}

export function inMemoryPostMergeStore(): PostMergeStore & { records: Map<string, PostMergeRecord> } {
  const records = new Map<string, PostMergeRecord>();
  const key = (run: RunKey) => `${run.jiraKey}/${run.run}`;
  const now = () => new Date().toISOString();
  const copy = (record: PostMergeRecord): PostMergeRecord => structuredClone(record);
  return {
    records,
    async read(run) {
      const record = records.get(key(run));
      return record ? copy(record) : null;
    },

    async save(identity, input) {
      const recordKey = key(identity);
      const existing = records.get(recordKey);
      if (existing) return copy(existing);
      const timestamp = now();
      const record: PostMergeRecord = {
        jiraKey: identity.jiraKey,
        run: identity.run,
        workflowId: identity.workflowId,
        executionId: identity.executionId,
        ...structuredClone(input),
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      records.set(recordKey, record);
      return copy(record);
    },

    async update(run, update) {
      const recordKey = key(run);
      const existing = records.get(recordKey);
      if (!existing) throw new Error(`No post-merge record for ${run.jiraKey} Run ${run.run}`);
      const next = structuredClone(update(copy(existing)));
      const record: PostMergeRecord = {
        ...existing,
        status: next.status,
        jiraSync: structuredClone(next.jiraSync),
        detail: next.detail,
        updatedAt: now(),
      };
      records.set(recordKey, record);
      return copy(record);
    },

    async beginClose(run, reservation, leaseMs) {
      const recordKey = key(run);
      const existing = records.get(recordKey);
      if (!existing) return null;
      const leaseExpiresAt = Date.parse(existing.updatedAt) + leaseMs;
      const canReserve = existing.status === 'summarized'
        || (existing.status === 'closing' && leaseExpiresAt <= Date.now());
      if (!canReserve) return null;
      const record: PostMergeRecord = {
        ...existing,
        status: 'closing',
        jiraSync: structuredClone(reservation.jiraSync),
        detail: reservation.detail,
        updatedAt: now(),
      };
      records.set(recordKey, record);
      return copy(record);
    },
  };
}
