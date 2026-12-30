import { randomUUID } from 'node:crypto';
import { emitTelemetry, currentTelemetry } from './telemetry.js';
import type { Pool } from 'pg';
import type { RunIdentity, RunKey } from './contracts';
import type {
  MemoryProposal,
  MemoryProposalEvent,
  MemoryProposalKind,
  MemoryScope,
  ProposalEvidenceItem,
  RetroRunRecord,
} from './retro-memory';

export interface ListProposalsFilter {
  jiraKey?: string;
  run?: number;
  projectKey?: string;
  scope?: MemoryScope;
  proposalKind?: MemoryProposalKind;
  limit?: number;
  offset?: number;
}

export interface AppendProposalsResult {
  insertedCount: number;
  events: MemoryProposalEvent[];
}

export interface RetroMemoryStore {
  readRetroRun(run: RunKey): Promise<RetroRunRecord | null>;
  beginRetroAttempt(identity: RunIdentity, projectKey: string): Promise<RetroRunRecord>;
  completeRetroAttempt(
    run: RunKey,
    proposalCount: number,
    detail: string,
  ): Promise<RetroRunRecord>;
  failRetroAttempt(run: RunKey, errorMessage: string): Promise<RetroRunRecord>;
  appendProposals(
    identity: RunIdentity,
    proposals: readonly MemoryProposal[],
  ): Promise<AppendProposalsResult>;
  listProposals(filter?: ListProposalsFilter): Promise<MemoryProposalEvent[]>;
  readProposalByFingerprint(run: RunKey, proposalFingerprint: string): Promise<MemoryProposalEvent | null>;
}

interface RetroRunRow {
  jira_key: string;
  run: number;
  project_key: string;
  workflow_id: string;
  execution_id: string;
  status: RetroRunRecord['status'];
  attempts: number;
  proposal_count: number;
  detail: string;
  last_error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface MemoryProposalEventRow {
  event_id: string;
  jira_key: string;
  run: number;
  workflow_id: string;
  execution_id: string;
  proposal_fingerprint: string;
  proposal_kind: MemoryProposalEvent['proposalKind'];
  memory_type: MemoryProposalEvent['memoryType'];
  scope: MemoryProposalEvent['scope'];
  project_key: string | null;
  target_path: string;
  category: MemoryProposalEvent['category'];
  title: string;
  lesson: string;
  evidence: unknown;
  source_kind: MemoryProposalEvent['sourceKind'];
  invalidates_entry_id: string | null;
  written_by: 'code';
  occurred_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function retroRunFromRow(row: RetroRunRow): RetroRunRecord {
  return {
    jiraKey: row.jira_key,
    run: row.run,
    projectKey: row.project_key,
    workflowId: row.workflow_id,
    executionId: row.execution_id,
    status: row.status,
    attempts: row.attempts,
    proposalCount: row.proposal_count,
    detail: row.detail,
    lastError: row.last_error,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function proposalEventFromRow(row: MemoryProposalEventRow): MemoryProposalEvent {
  return {
    eventId: row.event_id,
    jiraKey: row.jira_key,
    run: row.run,
    workflowId: row.workflow_id,
    executionId: row.execution_id,
    proposalFingerprint: row.proposal_fingerprint,
    proposalKind: row.proposal_kind,
    memoryType: row.memory_type,
    scope: row.scope,
    projectKey: row.project_key,
    targetPath: row.target_path,
    category: row.category,
    title: row.title,
    lesson: row.lesson,
    evidence: Array.isArray(row.evidence) ? (row.evidence as ProposalEvidenceItem[]) : [],
    sourceKind: row.source_kind,
    invalidatesEntryId: row.invalidates_entry_id,
    writtenBy: row.written_by,
    occurredAt: iso(row.occurred_at),
  };
}

export function pgRetroMemoryStore(pool: Pick<Pool, 'query'>): RetroMemoryStore {
  return {
    async readRetroRun(run) {
      const { rows } = await pool.query<RetroRunRow>(
        'SELECT * FROM retro_runs WHERE jira_key = $1 AND run = $2',
        [run.jiraKey, run.run],
      );
      return rows[0] ? retroRunFromRow(rows[0]) : null;
    },

    async beginRetroAttempt(identity, projectKey) {
      const { rows } = await pool.query<RetroRunRow>(
        `INSERT INTO retro_runs
           (jira_key, run, project_key, workflow_id, execution_id, status, attempts, proposal_count, detail, last_error)
         VALUES ($1, $2, $3, $4, $5, 'running', 1, 0, 'Retro attempt 1 started', NULL)
         ON CONFLICT (jira_key, run) DO UPDATE SET
           status = 'running',
           attempts = retro_runs.attempts + 1,
           detail = 'Retro attempt ' || (retro_runs.attempts + 1) || ' started',
           updated_at = clock_timestamp()
         RETURNING *`,
        [identity.jiraKey, identity.run, projectKey, identity.workflowId, identity.executionId],
      );
      return retroRunFromRow(rows[0]);
    },

    async completeRetroAttempt(run, proposalCount, detail) {
      const { rows } = await pool.query<RetroRunRow>(
        `UPDATE retro_runs SET
           status = 'completed',
           proposal_count = $3,
           detail = $4,
           last_error = NULL,
           updated_at = clock_timestamp()
         WHERE jira_key = $1 AND run = $2
         RETURNING *`,
        [run.jiraKey, run.run, proposalCount, detail.slice(0, 10_000)],
      );
      if (!rows[0]) throw new Error(`No retro_runs row for ${run.jiraKey} Run ${run.run}`);
      return retroRunFromRow(rows[0]);
    },

    async failRetroAttempt(run, errorMessage) {
      const { rows } = await pool.query<RetroRunRow>(
        `UPDATE retro_runs SET
           status = 'failed',
           detail = $3,
           last_error = $4,
           updated_at = clock_timestamp()
         WHERE jira_key = $1 AND run = $2
         RETURNING *`,
        [run.jiraKey, run.run, `Retro failed: ${errorMessage}`.slice(0, 10_000), errorMessage.slice(0, 2000)],
      );
      if (!rows[0]) throw new Error(`No retro_runs row for ${run.jiraKey} Run ${run.run}`);
      return retroRunFromRow(rows[0]);
    },

    async appendProposals(identity, proposals) {
      let insertedCount = 0;
      for (const proposal of proposals) {
        const result = await pool.query<MemoryProposalEventRow>(
          `INSERT INTO memory_proposal_events
             (jira_key, run, workflow_id, execution_id, proposal_fingerprint, proposal_kind,
              memory_type, scope, project_key, target_path, category, title, lesson,
              evidence, source_kind, invalidates_entry_id, written_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17)
           ON CONFLICT (jira_key, run, proposal_fingerprint) DO NOTHING
           RETURNING *`,
          [
            identity.jiraKey,
            identity.run,
            identity.workflowId,
            identity.executionId,
            proposal.proposalFingerprint,
            proposal.proposalKind,
            proposal.memoryType,
            proposal.scope,
            proposal.projectKey,
            proposal.targetPath,
            proposal.category,
            proposal.title,
            proposal.lesson,
            JSON.stringify(proposal.evidence),
            proposal.sourceKind,
            proposal.invalidatesEntryId,
            proposal.writtenBy,
          ],
        );
        if ((result.rowCount ?? 0) > 0) {
          insertedCount += 1;
          emitTelemetry('lead.memory.proposal', { count: 1 }, currentTelemetry(),
            JSON.stringify([identity.jiraKey, identity.run, proposal.proposalFingerprint]));
        }
      }
      const events = await this.listProposals({ jiraKey: identity.jiraKey, run: identity.run });
      return { insertedCount, events };
    },

    async listProposals(filter = {}) {
      const clauses: string[] = [];
      const values: unknown[] = [];
      const push = (clause: string, value: unknown) => {
        values.push(value);
        clauses.push(clause.replace('?', `$${values.length}`));
      };
      if (filter.jiraKey) push('jira_key = ?', filter.jiraKey);
      if (filter.run !== undefined) push('run = ?', filter.run);
      if (filter.projectKey) push('project_key = ?', filter.projectKey);
      if (filter.scope) push('scope = ?', filter.scope);
      if (filter.proposalKind) push('proposal_kind = ?', filter.proposalKind);
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const limit = Math.min(Math.max(filter.limit ?? 200, 1), 1000);
      const offset = Math.max(filter.offset ?? 0, 0);
      values.push(limit, offset);
      const { rows } = await pool.query<MemoryProposalEventRow>(
        `SELECT * FROM memory_proposal_events ${where} ORDER BY occurred_at DESC, event_id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
        values,
      );
      return rows.map(proposalEventFromRow);
    },

    async readProposalByFingerprint(run, proposalFingerprint) {
      const { rows } = await pool.query<MemoryProposalEventRow>(
        'SELECT * FROM memory_proposal_events WHERE jira_key = $1 AND run = $2 AND proposal_fingerprint = $3',
        [run.jiraKey, run.run, proposalFingerprint],
      );
      return rows[0] ? proposalEventFromRow(rows[0]) : null;
    },
  };
}

export function inMemoryRetroMemoryStore(): RetroMemoryStore {
  const runs = new Map<string, RetroRunRecord>();
  const eventsByKey = new Map<string, MemoryProposalEvent>();
  const runKey = (run: RunKey) => `${run.jiraKey}/${run.run}`;
  const eventKey = (jiraKey: string, run: number, fingerprint: string) => `${jiraKey}/${run}/${fingerprint}`;
  const now = () => new Date().toISOString();

  return {
    async readRetroRun(run) {
      const record = runs.get(runKey(run));
      return record ? structuredClone(record) : null;
    },

    async beginRetroAttempt(identity, projectKey) {
      const key = runKey(identity);
      const existing = runs.get(key);
      const timestamp = now();
      const attempts = (existing?.attempts ?? 0) + 1;
      const record: RetroRunRecord = {
        jiraKey: identity.jiraKey,
        run: identity.run,
        projectKey: existing?.projectKey ?? projectKey,
        workflowId: existing?.workflowId ?? identity.workflowId,
        executionId: existing?.executionId ?? identity.executionId,
        status: 'running',
        attempts,
        proposalCount: existing?.proposalCount ?? 0,
        detail: `Retro attempt ${attempts} started`,
        lastError: existing?.lastError ?? null,
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp,
      };
      runs.set(key, record);
      return structuredClone(record);
    },

    async completeRetroAttempt(run, proposalCount, detail) {
      const key = runKey(run);
      const existing = runs.get(key);
      if (!existing) throw new Error(`No retro_runs row for ${run.jiraKey} Run ${run.run}`);
      const updated: RetroRunRecord = {
        ...existing,
        status: 'completed',
        proposalCount,
        detail,
        lastError: null,
        updatedAt: now(),
      };
      runs.set(key, updated);
      return structuredClone(updated);
    },

    async failRetroAttempt(run, errorMessage) {
      const key = runKey(run);
      const existing = runs.get(key);
      if (!existing) throw new Error(`No retro_runs row for ${run.jiraKey} Run ${run.run}`);
      const updated: RetroRunRecord = {
        ...existing,
        status: 'failed',
        detail: `Retro failed: ${errorMessage}`,
        lastError: errorMessage,
        updatedAt: now(),
      };
      runs.set(key, updated);
      return structuredClone(updated);
    },

    async appendProposals(identity, proposals) {
      let insertedCount = 0;
      for (const proposal of proposals) {
        const key = eventKey(identity.jiraKey, identity.run, proposal.proposalFingerprint);
        if (!eventsByKey.has(key)) {
          eventsByKey.set(key, {
            ...structuredClone(proposal),
            eventId: randomUUID(),
            workflowId: identity.workflowId,
            executionId: identity.executionId,
            occurredAt: now(),
          });
          insertedCount += 1;
        }
      }
      const events = await this.listProposals({ jiraKey: identity.jiraKey, run: identity.run });
      return { insertedCount, events };
    },

    async listProposals(filter = {}) {
      let results = [...eventsByKey.values()];
      if (filter.jiraKey) results = results.filter((item) => item.jiraKey === filter.jiraKey);
      if (filter.run !== undefined) results = results.filter((item) => item.run === filter.run);
      if (filter.projectKey) results = results.filter((item) => item.projectKey === filter.projectKey);
      if (filter.scope) results = results.filter((item) => item.scope === filter.scope);
      if (filter.proposalKind) results = results.filter((item) => item.proposalKind === filter.proposalKind);
      results.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) || b.eventId.localeCompare(a.eventId));
      const limit = Math.min(Math.max(filter.limit ?? 200, 1), 1000);
      const offset = Math.max(filter.offset ?? 0, 0);
      return results.slice(offset, offset + limit).map((item) => structuredClone(item));
    },

    async readProposalByFingerprint(run, proposalFingerprint) {
      const item = eventsByKey.get(eventKey(run.jiraKey, run.run, proposalFingerprint));
      return item ? structuredClone(item) : null;
    },
  };
}
