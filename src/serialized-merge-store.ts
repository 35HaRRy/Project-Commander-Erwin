import type { Pool, PoolClient } from 'pg';
import type { RunIdentity, RunKey } from './contracts';
import type { SerializedMergeLaneRecordInput, SerializedMergeLaneStatus, SerializedMergeLoopRecord } from './serialized-merge';

export interface SerializedMergeRunRecord extends SerializedMergeLaneRecordInput {
  id: number;
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  createdAt: string;
  updatedAt: string;
}

export interface SerializedMergeStore {
  read(run: RunKey): Promise<SerializedMergeRunRecord | null>;
  record(run: RunIdentity, input: SerializedMergeLaneRecordInput): Promise<SerializedMergeRunRecord>;
  enqueue(run: RunIdentity, input: SerializedMergeLaneRecordInput): Promise<SerializedMergeRunRecord>;
  refreshAdmission(run: RunIdentity): Promise<SerializedMergeRunRecord | null>;
  update(run: RunIdentity, update: (record: SerializedMergeRunRecord) => SerializedMergeLaneRecordInput | null): Promise<SerializedMergeRunRecord | null>;
  finish(run: RunIdentity, input: SerializedMergeLaneRecordInput): Promise<SerializedMergeRunRecord>;
}

interface SerializedMergeRow {
  id: number | string;
  lane_key: string;
  repository: string;
  target_branch: string;
  target_sha: string | null;
  workflow_id: string;
  execution_id: string;
  queue_position: number | string;
  lane_status: SerializedMergeLaneStatus;
  status: SerializedMergeLoopRecord['status'];
  current_round: number;
  pull_request: SerializedMergeLoopRecord['target'];
  protection: SerializedMergeLoopRecord['protection'];
  attempts: SerializedMergeLoopRecord['attempts'];
  approved_revision: string;
  approved_by: string;
  merge_head_sha: string | null;
  merged_revision: string | null;
  merge_commit_sha: string | null;
  detail: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function numberValue(value: number | string): number {
  return typeof value === 'number' ? value : Number(value);
}

function rowToRecord(row: SerializedMergeRow, run: RunKey): SerializedMergeRunRecord {
  return {
    id: numberValue(row.id),
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: row.workflow_id,
    executionId: row.execution_id,
    laneKey: row.lane_key,
    repository: row.repository,
    targetBranch: row.target_branch,
    targetSha: row.target_sha,
    queuePosition: numberValue(row.queue_position),
    laneStatus: row.lane_status,
    status: row.status,
    currentRound: row.current_round,
    target: row.pull_request,
    protection: row.protection,
    attempts: row.attempts ?? [],
    approvedRevision: row.approved_revision,
    approvedBy: row.approved_by,
    mergeHeadSha: row.merge_head_sha,
    mergedRevision: row.merged_revision,
    mergeCommitSha: row.merge_commit_sha,
    detail: row.detail,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function loopInput(input: SerializedMergeLaneRecordInput): SerializedMergeLaneRecordInput {
  return structuredClone(input);
}

const selectColumns = `id, lane_key, repository, target_branch, workflow_id, execution_id, queue_position,
  lane_status, status, current_round, pull_request, protection, attempts, approved_revision, approved_by,
  target_sha, merge_head_sha, merged_revision, merge_commit_sha, detail, created_at, updated_at`;

async function lockLane(client: PoolClient, input: { laneKey: string; repository: string; targetBranch: string }) {
  await client.query(
    `INSERT INTO serialized_merge_lanes (lane_key, repository, target_branch)
     VALUES ($1, $2, $3)
     ON CONFLICT (lane_key) DO NOTHING`,
    [input.laneKey, input.repository, input.targetBranch],
  );
  await client.query('SELECT lane_key FROM serialized_merge_lanes WHERE lane_key = $1 FOR UPDATE', [input.laneKey]);
}

async function readWithClient(client: PoolClient, run: RunKey, forUpdate = false): Promise<SerializedMergeRunRecord | null> {
  const { rows } = await client.query<SerializedMergeRow>(
    `SELECT ${selectColumns} FROM serialized_merge_runs WHERE jira_key = $1 AND run = $2 ${forUpdate ? 'FOR UPDATE' : ''}`,
    [run.jiraKey, run.run],
  );
  return rows[0] ? rowToRecord(rows[0], run) : null;
}

async function writeWithClient(client: PoolClient, run: RunIdentity, input: SerializedMergeLaneRecordInput): Promise<void> {
  await client.query(
    `INSERT INTO serialized_merge_runs
      (lane_key, repository, target_branch, jira_key, run, workflow_id, execution_id, queue_position,
       lane_status, status, current_round, pull_request, protection, attempts, approved_revision, approved_by,
       target_sha, merge_head_sha, merged_revision, merge_commit_sha, detail)
     VALUES ($1,$2,$3,$4,$5,$6,$7,nextval('serialized_merge_queue_seq'),$8,$9,$10,$11::jsonb,$12::jsonb,$13::jsonb,$14,$15,$16,$17,$18,$19,$20)
     ON CONFLICT (jira_key, run) DO UPDATE SET
       queue_position = CASE
         WHEN serialized_merge_runs.lane_status IN ('completed', 'released') AND EXCLUDED.lane_status = 'waiting'
           THEN nextval('serialized_merge_queue_seq')
         ELSE serialized_merge_runs.queue_position
       END,
       lane_status = EXCLUDED.lane_status,
       status = EXCLUDED.status,
       current_round = EXCLUDED.current_round,
       pull_request = EXCLUDED.pull_request,
       protection = EXCLUDED.protection,
       attempts = EXCLUDED.attempts,
       approved_revision = EXCLUDED.approved_revision,
       approved_by = EXCLUDED.approved_by,
       target_sha = EXCLUDED.target_sha,
       merge_head_sha = EXCLUDED.merge_head_sha,
       merged_revision = EXCLUDED.merged_revision,
       merge_commit_sha = EXCLUDED.merge_commit_sha,
       detail = EXCLUDED.detail,
       updated_at = clock_timestamp()`,
    [input.laneKey, input.repository, input.targetBranch, run.jiraKey, run.run, run.workflowId, run.executionId,
      input.laneStatus, input.status, input.currentRound, JSON.stringify(input.target), JSON.stringify(input.protection),
      JSON.stringify(input.attempts), input.approvedRevision, input.approvedBy, input.targetSha, input.mergeHeadSha,
      input.mergedRevision, input.mergeCommitSha, input.detail],
  );
}

async function admitWithClient(client: PoolClient, laneKey: string): Promise<void> {
  const { rows: active } = await client.query(
    `SELECT id FROM serialized_merge_runs WHERE lane_key = $1 AND lane_status = 'active' LIMIT 1`,
    [laneKey],
  );
  if (active.length) return;
  const { rows: waiting } = await client.query<{ id: number | string }>(
    `SELECT id FROM serialized_merge_runs
     WHERE lane_key = $1 AND lane_status = 'waiting'
     ORDER BY queue_position, id LIMIT 1`,
    [laneKey],
  );
  if (!waiting[0]) return;
  await client.query(
    `UPDATE serialized_merge_runs SET lane_status = 'active', updated_at = clock_timestamp() WHERE id = $1`,
    [numberValue(waiting[0].id)],
  );
}

export function pgSerializedMergeStore(pool: Pool): SerializedMergeStore {
  async function read(run: RunKey): Promise<SerializedMergeRunRecord | null> {
    const { rows } = await pool.query<SerializedMergeRow>(
      `SELECT ${selectColumns} FROM serialized_merge_runs WHERE jira_key = $1 AND run = $2`,
      [run.jiraKey, run.run],
    );
    return rows[0] ? rowToRecord(rows[0], run) : null;
  }

  async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    read,
    async record(run, input) {
      return transaction(async (client) => {
        const value = loopInput(input);
        await lockLane(client, value);
        const existing = await readWithClient(client, run, true);
        if (existing && ['waiting', 'active'].includes(existing.laneStatus)) {
          value.laneStatus = existing.laneStatus;
          value.queuePosition = existing.queuePosition;
        }
        await writeWithClient(client, run, value);
        const stored = await readWithClient(client, run);
        if (!stored) throw new Error(`Failed to record serialized merge state for ${run.jiraKey} Run ${run.run}`);
        return stored;
      });
    },
    async enqueue(run, input) {
      return transaction(async (client) => {
        const value = loopInput(input);
        await lockLane(client, value);
        const existing = await readWithClient(client, run, true);
        if (existing && ['waiting', 'active'].includes(existing.laneStatus)) {
          value.laneStatus = existing.laneStatus;
          value.queuePosition = existing.queuePosition;
          value.attempts = existing.attempts;
          if (!value.mergeHeadSha) value.mergeHeadSha = existing.mergeHeadSha;
          await writeWithClient(client, run, value);
        } else {
          if (existing) {
            value.attempts = [...existing.attempts, ...value.attempts];
            value.laneStatus = 'waiting';
          }
          await writeWithClient(client, run, value);
        }
        await admitWithClient(client, value.laneKey);
        const stored = await readWithClient(client, run);
        if (!stored) throw new Error(`Failed to enqueue serialized merge state for ${run.jiraKey} Run ${run.run}`);
        return stored;
      });
    },
    async refreshAdmission(run) {
      const existing = await read(run);
      if (!existing) return null;
      return transaction(async (client) => {
        await lockLane(client, existing);
        await admitWithClient(client, existing.laneKey);
        return readWithClient(client, run);
      });
    },
    async update(run, update) {
      return transaction(async (client) => {
        const preliminary = await readWithClient(client, run);
        if (!preliminary) return null;
        await lockLane(client, preliminary);
        const current = await readWithClient(client, run, true);
        if (!current) return null;
        const replacement = update(structuredClone(current));
        if (!replacement) return current;
        if (replacement.laneKey !== current.laneKey) {
          throw new Error('Serialized merge lane identity cannot change during a state update');
        }
        await writeWithClient(client, run, replacement);
        return readWithClient(client, run);
      });
    },
    async finish(run, input) {
      return transaction(async (client) => {
        const value = loopInput(input);
        await lockLane(client, value);
        await writeWithClient(client, run, value);
        const stored = await readWithClient(client, run);
        if (!stored) throw new Error(`Failed to finish serialized merge state for ${run.jiraKey} Run ${run.run}`);
        return stored;
      });
    },
  };
}

export function inMemorySerializedMergeStore(): SerializedMergeStore {
  const records = new Map<string, SerializedMergeRunRecord>();
  const chains = new Map<string, Promise<unknown>>();
  const keyFor = (run: RunKey) => `${run.jiraKey}/${run.run}`;

  async function serialized<T>(laneKey: string, work: () => Promise<T> | T): Promise<T> {
    const previous = chains.get(laneKey) ?? Promise.resolve();
    const current = previous.then(work);
    chains.set(laneKey, current.catch(() => undefined));
    return current;
  }

  function clone<T>(value: T): T {
    return structuredClone(value);
  }

  function nextQueuePosition(): number {
    return Math.max(0, ...[...records.values()].map((record) => record.queuePosition)) + 1;
  }

  function admit(laneKey: string) {
    const laneRecords = [...records.values()].filter((record) => record.laneKey === laneKey);
    if (laneRecords.some((record) => record.laneStatus === 'active')) return;
    const oldest = laneRecords
      .filter((record) => record.laneStatus === 'waiting')
      .sort((left, right) => left.queuePosition - right.queuePosition || left.id - right.id)[0];
    if (oldest) oldest.laneStatus = 'active';
  }

  function write(run: RunIdentity, input: SerializedMergeLaneRecordInput, existing?: SerializedMergeRunRecord): SerializedMergeRunRecord {
    const now = new Date().toISOString();
    const record: SerializedMergeRunRecord = {
      ...clone(input),
      id: existing?.id ?? records.size + 1,
      jiraKey: run.jiraKey,
      run: run.run,
      workflowId: run.workflowId,
      executionId: run.executionId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    records.set(keyFor(run), record);
    return clone(record);
  }

  return {
    async read(run) {
      const record = records.get(keyFor(run));
      return record ? clone(record) : null;
    },
    async record(run, input) {
      return serialized(input.laneKey, () => {
        const key = keyFor(run);
        const existing = records.get(key);
        const value = clone(input);
        if (existing && ['waiting', 'active'].includes(existing.laneStatus)) {
          value.laneStatus = existing.laneStatus;
          value.queuePosition = existing.queuePosition;
        }
        return write(run, value, existing);
      });
    },
    async enqueue(run, input) {
      return serialized(input.laneKey, () => {
        const key = keyFor(run);
        const existing = records.get(key);
        const value = clone(input);
        if (existing && ['waiting', 'active'].includes(existing.laneStatus)) {
          value.laneStatus = existing.laneStatus;
          value.queuePosition = existing.queuePosition;
          value.attempts = existing.attempts;
          value.mergeHeadSha ??= existing.mergeHeadSha;
        } else {
          value.laneStatus = 'waiting';
          value.queuePosition = nextQueuePosition();
          if (existing) value.attempts = [...existing.attempts, ...value.attempts];
        }
        write(run, value, existing);
        admit(value.laneKey);
        return records.get(key)!;
      });
    },
    async refreshAdmission(run) {
      const existing = records.get(keyFor(run));
      if (!existing) return null;
      return serialized(existing.laneKey, () => {
        admit(existing.laneKey);
        const current = records.get(keyFor(run));
        return current ? clone(current) : null;
      });
    },
    async update(run, update) {
      const existing = records.get(keyFor(run));
      if (!existing) return null;
      return serialized(existing.laneKey, () => {
        const current = records.get(keyFor(run));
        if (!current) return null;
        const replacement = update(clone(current));
        if (!replacement) return clone(current);
        return write(run, replacement, current);
      });
    },
    async finish(run, input) {
      return serialized(input.laneKey, () => write(run, input, records.get(keyFor(run))));
    },
  };
}
