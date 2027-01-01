import { randomUUID } from 'node:crypto';
import { readAppsPolicies } from './apps-defaults-store';
import { applyAppsSchedulerPolicy } from './apps-defaults';
import type { Pool, PoolClient } from 'pg';
import {
  checkPostPlanConflicts,
  chooseEligibleTasks,
  isJiraDispatchPayload,
  modulesForPlannerFiles,
  normalizePlannerFiles,
  planFilesCoverPayload,
  priorityRank,
  resolveSchedulerLimits,
  schedulerTerminalOutcomes,
  validateEnqueueInput,
  type JiraTaskStatus,
  type SchedulerConfigEntry,
  type SchedulerConfigScope,
  type SchedulerEnqueueInput,
  type SchedulerPlanClaimResult,
  type SchedulerTask,
  type SchedulerTerminalOutcome,
} from './task-scheduler';
import type { RunKey } from './contracts';
import { refreshScheduledProviderCapacity, schedulerProviderHolds } from './provider-capacity-admission.js';

export interface SchedulerEvent {
  id: number;
  jiraKey: string | null;
  run: number | null;
  event: string;
  detail: Record<string, unknown>;
  occurredAt: string;
}

export interface SchedulerConfigureInput {
  scope: SchedulerConfigScope;
  key?: string;
  limit: number;
  actor: string;
}

export interface SchedulerLeaseOptions {
  now?: Date;
  leaseMs?: number;
  batchSize?: number;
}

export interface SchedulerPlanUpdate {
  plannedFiles: string[];
  planRevision: string;
  payload?: Record<string, unknown>;
}

export interface SchedulerFinishResult {
  task: SchedulerTask;
  capacityReleased: boolean;
  duplicate: boolean;
}

export interface SchedulerMetrics {
  startedCount: number;
  queueTimesMs: number[];
  averageQueueTimeMs: number | null;
  oldestQueueTimeMs: number | null;
  latestStartedAt: string | null;
}

export interface TaskSchedulerStore {
  enqueue(input: SchedulerEnqueueInput): Promise<{ task: SchedulerTask; created: boolean }>;
  updatePlan(key: RunKey, update: SchedulerPlanUpdate): Promise<SchedulerTask>;
  claimPlanFiles(key: RunKey, leaseToken: string, update: { plannedFiles: string[]; planRevision: string }): Promise<SchedulerPlanClaimResult>;
  recordJiraBlocker(jiraKey: string, status: JiraTaskStatus, actor: string, occurredAt?: Date, transitionedTo?: JiraTaskStatus | null): Promise<void>;
  configureLimit(input: SchedulerConfigureInput): Promise<SchedulerConfigEntry>;
  leaseEligible(options?: SchedulerLeaseOptions): Promise<SchedulerTask[]>;
  markStarted(key: RunKey, leaseToken: string, executionId: string, startedAt?: Date): Promise<boolean>;
  abortLease(key: RunKey, leaseToken: string, reason: string): Promise<boolean>;
  recordUncertainDispatch(key: RunKey, leaseToken: string): Promise<void>;
  finish(key: RunKey, outcome: SchedulerTerminalOutcome, reason?: string, finishedAt?: Date): Promise<SchedulerFinishResult>;
  finishLease(key: RunKey, leaseToken: string, outcome: SchedulerTerminalOutcome, reason?: string, finishedAt?: Date): Promise<'finished' | 'stale' | 'duplicate'>;
  readTask(key: RunKey): Promise<SchedulerTask | null>;
  listTasks(): Promise<SchedulerTask[]>;
  readConfig(): Promise<SchedulerConfigEntry[]>;
  events(key?: RunKey): Promise<SchedulerEvent[]>;
  metrics(): Promise<SchedulerMetrics>;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function iso(date: Date): string {
  return date.toISOString();
}

function eventKey(key: RunKey): string {
  return `${key.jiraKey}/${key.run}`;
}

function startingConfig(now: string): SchedulerConfigEntry[] {
  return [
    { scope: 'global', key: '', limit: 2, updatedAt: now, updatedBy: 'migration db/016' },
    { scope: 'project', key: '', limit: 1, updatedAt: now, updatedBy: 'migration db/016' },
    { scope: 'module', key: '', limit: 1, updatedAt: now, updatedBy: 'migration db/016' },
  ];
}

export function inMemoryTaskSchedulerStore(options: { clock?: () => Date } = {}): TaskSchedulerStore {
  const clock = options.clock ?? (() => new Date());
  const startedAt = iso(clock());
  const tasks = new Map<string, SchedulerTask>();
  const config = new Map<string, SchedulerConfigEntry>();
  const blockerStates = new Map<string, JiraTaskStatus>();
  const blockerUpdatedAt = new Map<string, number>();
  const eventLog: SchedulerEvent[] = [];
  let nextEventId = 1;
  for (const entry of startingConfig(startedAt)) config.set(`${entry.scope}:${entry.key}`, entry);

  function append(key: RunKey | null, event: string, detail: Record<string, unknown>, occurredAt = iso(clock())) {
    eventLog.push({
      id: nextEventId++,
      jiraKey: key?.jiraKey ?? null,
      run: key?.run ?? null,
      event,
      detail: clone(detail),
      occurredAt,
    });
  }

  function read(key: RunKey): SchedulerTask {
    const task = tasks.get(eventKey(key));
    if (!task) throw new Error(`No scheduled Task found for ${key.jiraKey} Run ${key.run}`);
    return task;
  }

  function combinedBlockerStates(): Record<string, JiraTaskStatus> {
    const states = Object.fromEntries(blockerStates) as Record<string, JiraTaskStatus>;
    for (const task of tasks.values()) {
      if (!(task.jiraKey in states) && task.status === 'completed') states[task.jiraKey] = 'done';
    }
    return states;
  }

  function expireLeases(now: Date) {
    for (const task of tasks.values()) {
      if (task.status === 'leased' && task.leaseExpiresAt && Date.parse(task.leaseExpiresAt) <= now.getTime()) {
        const leaseToken = task.leaseToken;
        task.status = 'queued';
        task.leaseToken = null;
        task.leaseExpiresAt = null;
        append(task, 'lease-expired', { leaseToken });
      }
    }
  }

  return {
    async enqueue(input) {
      const valid = validateEnqueueInput(input);
      const key = eventKey(valid);
      const existing = tasks.get(key);
      if (existing) {
        if (
          existing.status === 'failed'
          && existing.terminalReason === 'JiraIntakeNotAdmitted'
          && isJiraDispatchPayload(existing.payload)
          && isJiraDispatchPayload(valid.payload)
        ) {
          existing.projectKey = valid.projectKey;
          existing.priority = valid.priority;
          existing.priorityRank = priorityRank(valid.priority);
          existing.readyAt = valid.readyAt;
          existing.blockedBy = valid.blockedBy;
          if (valid.plannedFiles.length > 0) {
            existing.plannedFiles = valid.plannedFiles;
            existing.modules = modulesForPlannerFiles(valid.plannedFiles);
            existing.planRevision = valid.planRevision;
          }
          existing.payload = valid.payload;
          existing.status = 'queued';
          existing.enqueuedAt = iso(clock());
          existing.leaseToken = null;
          existing.leaseExpiresAt = null;
          existing.startedAt = null;
          existing.finishedAt = null;
          existing.queueTimeMs = null;
          existing.executionId = null;
          existing.terminalReason = null;
          append(existing, 'requeued', {
            reason: 'JiraIntakeNotAdmitted',
            priority: existing.priority,
            readyAt: existing.readyAt,
            blockedBy: existing.blockedBy,
          });
          return { task: clone(existing), created: false };
        }
        if (
          existing.status === 'queued'
          && isJiraDispatchPayload(existing.payload)
          && isJiraDispatchPayload(valid.payload)
        ) {
          const blockersChanged = existing.blockedBy.length !== valid.blockedBy.length
            || existing.blockedBy.some((b, idx) => b !== valid.blockedBy[idx]);
          if (existing.priority !== valid.priority || blockersChanged) {
            existing.priority = valid.priority;
            existing.priorityRank = priorityRank(valid.priority);
            existing.blockedBy = valid.blockedBy;
            append(existing, 'metadata-updated', {
              priority: existing.priority,
              blockedBy: existing.blockedBy,
            });
          }
        }
        return { task: clone(existing), created: false };
      }
      const now = iso(clock());
      const task: SchedulerTask = {
        jiraKey: valid.jiraKey,
        run: valid.run,
        projectKey: valid.projectKey,
        priority: valid.priority,
        priorityRank: priorityRank(valid.priority),
        readyAt: valid.readyAt,
        blockedBy: valid.blockedBy,
        plannedFiles: valid.plannedFiles,
        modules: modulesForPlannerFiles(valid.plannedFiles),
        planRevision: valid.planRevision,
        payload: valid.payload,
        status: 'queued',
        enqueuedAt: now,
        leaseToken: null,
        leaseExpiresAt: null,
        startedAt: null,
        finishedAt: null,
        queueTimeMs: null,
        executionId: null,
        terminalReason: null,
      };
      tasks.set(key, task);
      append(task, 'enqueued', {
        projectKey: task.projectKey,
        priority: task.priority,
        readyAt: task.readyAt,
        blockedBy: task.blockedBy,
        modules: task.modules,
        planRevision: task.planRevision,
      });
      return { task: clone(task), created: true };
    },

    async updatePlan(key, update) {
      const task = read(key);
      if (task.status !== 'queued') {
        throw new Error(`Cannot change the plan of Task ${key.jiraKey} Run ${key.run} after it leaves the queue`);
      }
      if (!update.planRevision?.trim() || update.planRevision.length > 200) {
        throw new Error('planRevision must be a nonempty string of at most 200 characters');
      }
      const plannedFiles = normalizePlannerFiles(update.plannedFiles);
      const modules = modulesForPlannerFiles(plannedFiles);
      const payload = update.payload ?? task.payload;
      if (!planFilesCoverPayload(plannedFiles, payload)) {
        throw new Error(`Plan files for Task ${key.jiraKey} Run ${key.run} do not cover its dispatch plan fixture`);
      }
      task.plannedFiles = plannedFiles;
      task.modules = modules;
      task.planRevision = update.planRevision.trim();
      if (update.payload) task.payload = clone(update.payload);
      append(task, 'plan-updated', { modules, planRevision: task.planRevision, payloadUpdated: update.payload !== undefined });
      return clone(task);
    },

    async claimPlanFiles(key, leaseToken, update) {
      if (!update.planRevision?.trim() || update.planRevision.length > 200) {
        throw new Error('planRevision must be a nonempty string of at most 200 characters');
      }
      const task = read(key);
      if ((task.status !== 'leased' && task.status !== 'running') || task.leaseToken !== leaseToken) {
        throw new Error('Scheduled Task lease is stale or missing');
      }
      const limits = resolveSchedulerLimits([...config.values()]);
      const result = checkPostPlanConflicts(key, update.plannedFiles, [...tasks.values()], limits);
      if (!result.acquired) {
        if (task.plannedFiles.length > 0 || task.modules.length > 0) {
          task.plannedFiles = [];
          task.modules = [];
          task.planRevision = null;
        }
        append(task, 'plan-conflict-waiting', {
          planRevision: update.planRevision.trim(),
          conflictingTasks: result.conflictingTasks,
          conflictingModules: result.conflictingModules,
        });
        return result;
      }
      const rev = update.planRevision.trim();
      const unchanged = task.planRevision === rev
        && task.plannedFiles.length === result.plannedFiles.length
        && task.plannedFiles.every((file, index) => file === result.plannedFiles[index]);
      if (!unchanged) {
        task.plannedFiles = result.plannedFiles;
        task.modules = result.modules;
        task.planRevision = rev;
        append(task, 'plan-files-claimed', {
          modules: result.modules,
          plannedFiles: result.plannedFiles,
          planRevision: rev,
        });
      }
      return result;
    },

    async recordJiraBlocker(jiraKey, status, actor, occurredAt = clock(), transitionedTo = null) {
      if (!/^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$/.test(jiraKey)) throw new Error(`Invalid Jira blocker key ${jiraKey}`);
      if (!Number.isFinite(occurredAt.getTime())) throw new Error('Jira blocker occurrence time must be a valid date');
      const at = occurredAt.getTime();
      const existing = blockerUpdatedAt.get(jiraKey);
      if (existing !== undefined && at < existing && !transitionedTo) return;
      if (existing === undefined || at >= existing) {
        blockerUpdatedAt.set(jiraKey, at);
        blockerStates.set(jiraKey, status);
      }
      append(null, 'jira-blocker-updated', {
        jiraKey, status, actor, occurredAt: occurredAt.toISOString(),
        ...(transitionedTo ? { transitionedTo } : {}),
      });
    },

    async configureLimit(input) {
      if (!Number.isInteger(input.limit) || input.limit < 0 || input.limit > 1000) {
        throw new Error('Scheduler concurrency limit must be an integer between 0 and 1000');
      }
      if (!input.actor?.trim()) throw new Error('Scheduler configuration requires an actor');
      const key = input.key?.trim() ?? '';
      if (input.scope === 'global' && key) throw new Error('The global scheduler limit does not take a key');
      if (input.scope !== 'global' && key.length > 200) throw new Error('Scheduler configuration key is too long');
      const entry: SchedulerConfigEntry = {
        scope: input.scope,
        key,
        limit: input.limit,
        updatedAt: iso(clock()),
        updatedBy: input.actor.trim(),
      };
      config.set(`${entry.scope}:${entry.key}`, entry);
      append(null, 'concurrency-configured', { scope: entry.scope, key: entry.key, limit: entry.limit, actor: entry.updatedBy });
      return clone(entry);
    },

    async leaseEligible(options = {}) {
      const now = options.now ?? clock();
      expireLeases(now);
      const entries = [...config.values()];
      const result = chooseEligibleTasks(
        [...tasks.values()],
        combinedBlockerStates(),
        resolveSchedulerLimits(entries),
        options.batchSize,
        now,
      );
      const leaseMs = options.leaseMs ?? 60_000;
      const leased: SchedulerTask[] = [];
      for (const candidate of result.eligible) {
        const task = read(candidate);
        task.status = 'leased';
        task.leaseToken = randomUUID();
        task.leaseExpiresAt = new Date(now.getTime() + leaseMs).toISOString();
        append(task, 'leased', { leaseToken: task.leaseToken, leaseExpiresAt: task.leaseExpiresAt });
        leased.push(clone(task));
      }
      return leased;
    },

    async markStarted(key, leaseToken, executionId, startedAt = clock()) {
      const task = read(key);
      if (task.status !== 'leased' || task.leaseToken !== leaseToken) return false;
      if (!executionId.trim()) throw new Error('A started scheduler lease requires an execution id');
      task.status = 'running';
      task.startedAt = iso(startedAt);
      task.executionId = executionId;
      task.queueTimeMs = Math.max(0, startedAt.getTime() - Date.parse(task.enqueuedAt));
      task.leaseExpiresAt = null;
      append(task, 'started', {
        executionId,
        queueTimeMs: task.queueTimeMs,
        readyWaitMs: Math.max(0, startedAt.getTime() - Date.parse(task.readyAt)),
      });
      return true;
    },

    async recordUncertainDispatch(key, leaseToken) {
      const task = read(key);
      if (task.status === 'leased' && task.leaseToken === leaseToken) {
        append(task, 'dispatch-uncertain', { leaseToken });
      }
    },

    async abortLease(key, leaseToken, reason) {
      const task = read(key);
      if (task.status !== 'leased' || task.leaseToken !== leaseToken) return false;
      task.status = 'queued';
      task.leaseToken = null;
      task.leaseExpiresAt = null;
      append(task, 'dispatch-aborted', { reason: reason.slice(0, 500) });
      return true;
    },

    async finish(key, outcome, reason, finishedAt = clock()) {
      if (!schedulerTerminalOutcomes.includes(outcome)) throw new Error(`Unsupported scheduler terminal outcome ${outcome}`);
      const task = read(key);
      if (schedulerTerminalOutcomes.includes(task.status as SchedulerTerminalOutcome)) {
        return { task: clone(task), capacityReleased: false, duplicate: true };
      }
      if ((task.status === 'queued') && outcome !== 'cancelled') {
        throw new Error(`Queued Task ${key.jiraKey} Run ${key.run} cannot finish as ${outcome} before starting`);
      }
      const hadCapacity = task.status === 'leased' || task.status === 'running';
      task.status = outcome;
      task.finishedAt = iso(finishedAt);
      task.terminalReason = reason?.trim() || null;
      task.leaseToken = null;
      task.leaseExpiresAt = null;
      append(task, outcome, { reason: task.terminalReason });
      if (hadCapacity) append(task, 'capacity-released', { outcome, finishedAt: task.finishedAt });
      return { task: clone(task), capacityReleased: hadCapacity, duplicate: false };
    },

    async finishLease(key, leaseToken, outcome, reason, finishedAt = clock()) {
      const task = tasks.get(eventKey(key));
      if (!task || task.leaseToken !== leaseToken) return 'stale';
      if (schedulerTerminalOutcomes.includes(task.status as SchedulerTerminalOutcome)) return 'duplicate';
      await this.finish(key, outcome, reason, finishedAt);
      return 'finished';
    },

    async readTask(key) {
      const task = tasks.get(eventKey(key));
      return task ? clone(task) : null;
    },

    async listTasks() {
      return [...tasks.values()].map(clone);
    },

    async readConfig() {
      return [...config.values()].map(clone).sort((a, b) => a.scope.localeCompare(b.scope) || a.key.localeCompare(b.key));
    },

    async events(key) {
      return eventLog.filter((event) => !key || (event.jiraKey === key.jiraKey && event.run === key.run)).map(clone);
    },

    async metrics() {
      const started = eventLog.filter(({ event }) => event === 'started');
      const queueTimesMs = started.map(({ detail }) => Number(detail.queueTimeMs)).filter(Number.isFinite);
      return {
        startedCount: started.length,
        queueTimesMs,
        averageQueueTimeMs: queueTimesMs.length ? queueTimesMs.reduce((sum, value) => sum + value, 0) / queueTimesMs.length : null,
        oldestQueueTimeMs: queueTimesMs.length ? Math.max(...queueTimesMs) : null,
        latestStartedAt: started.at(-1)?.occurredAt ?? null,
      };
    },
  };
}

interface SchedulerTaskRow {
  jiraKey: string;
  run: number;
  projectKey: string;
  priority: SchedulerTask['priority'];
  priorityRank: number;
  readyAt: Date | string;
  blockedBy: string[];
  plannedFiles: string[];
  modules: string[];
  planRevision: string | null;
  payload: Record<string, unknown>;
  status: SchedulerTask['status'];
  enqueuedAt: Date | string;
  leaseToken: string | null;
  leaseExpiresAt: Date | string | null;
  startedAt: Date | string | null;
  finishedAt: Date | string | null;
  queueTimeMs: number | null;
  executionId: string | null;
  terminalReason: string | null;
}

interface SchedulerConfigRow {
  scope: SchedulerConfigEntry['scope'];
  key: string;
  limit: number;
  updatedAt: Date | string;
  updatedBy: string;
}

interface SchedulerEventRow {
  id: number | string;
  jiraKey: string | null;
  run: number | null;
  event: string;
  detail: Record<string, unknown>;
  occurredAt: Date | string;
}

const schedulerTaskColumns = `
  jira_key AS "jiraKey", run, project_key AS "projectKey", priority, priority_rank AS "priorityRank",
  ready_at AS "readyAt", blocked_by AS "blockedBy", planned_files AS "plannedFiles", modules, plan_revision AS "planRevision", payload,
  status, enqueued_at AS "enqueuedAt", lease_token AS "leaseToken", lease_expires_at AS "leaseExpiresAt",
  started_at AS "startedAt", finished_at AS "finishedAt", queue_time_ms AS "queueTimeMs",
  execution_id AS "executionId", terminal_reason AS "terminalReason"
`;

function dateIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function nullableDateIso(value: Date | string | null): string | null {
  return value === null ? null : dateIso(value);
}

function rowToTask(row: SchedulerTaskRow): SchedulerTask {
  return {
    jiraKey: row.jiraKey,
    run: row.run,
    projectKey: row.projectKey,
    priority: row.priority,
    priorityRank: row.priorityRank,
    readyAt: dateIso(row.readyAt),
    blockedBy: row.blockedBy ?? [],
    plannedFiles: row.plannedFiles ?? [],
    modules: row.modules ?? [],
    planRevision: row.planRevision,
    payload: row.payload ?? {},
    status: row.status,
    enqueuedAt: dateIso(row.enqueuedAt),
    leaseToken: row.leaseToken,
    leaseExpiresAt: nullableDateIso(row.leaseExpiresAt),
    startedAt: nullableDateIso(row.startedAt),
    finishedAt: nullableDateIso(row.finishedAt),
    queueTimeMs: row.queueTimeMs,
    executionId: row.executionId,
    terminalReason: row.terminalReason,
  };
}

function rowToConfig(row: SchedulerConfigRow): SchedulerConfigEntry {
  return {
    scope: row.scope,
    key: row.key,
    limit: row.limit,
    updatedAt: dateIso(row.updatedAt),
    updatedBy: row.updatedBy,
  };
}

function rowToEvent(row: SchedulerEventRow): SchedulerEvent {
  return {
    id: Number(row.id),
    jiraKey: row.jiraKey,
    run: row.run,
    event: row.event,
    detail: row.detail ?? {},
    occurredAt: dateIso(row.occurredAt),
  };
}

async function transact<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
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

async function insertSchedulerEvent(
  client: PoolClient,
  key: RunKey | null,
  event: string,
  detail: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `INSERT INTO task_scheduler_events (jira_key, run, event, detail)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [key?.jiraKey ?? null, key?.run ?? null, event, JSON.stringify(detail)],
  );
}

async function readSchedulerTask(db: Pick<Pool, 'query'> | Pick<PoolClient, 'query'>, key: RunKey): Promise<SchedulerTask | null> {
  const { rows } = await db.query<SchedulerTaskRow>(
    `SELECT ${schedulerTaskColumns} FROM task_scheduler_tasks WHERE jira_key = $1 AND run = $2`,
    [key.jiraKey, key.run],
  );
  return rows[0] ? rowToTask(rows[0]) : null;
}

export function pgTaskSchedulerStore(pool: Pool): TaskSchedulerStore {
  return {
    async enqueue(input) {
      const valid = validateEnqueueInput(input);
      return transact(pool, async (client) => {
        const modules = modulesForPlannerFiles(valid.plannedFiles);
        const inserted = await client.query<SchedulerTaskRow>(
          `INSERT INTO task_scheduler_tasks
             (jira_key, run, project_key, priority, priority_rank, ready_at, blocked_by, planned_files, modules, plan_revision, payload, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11::jsonb,'queued')
           ON CONFLICT (jira_key, run) DO NOTHING
           RETURNING ${schedulerTaskColumns}`,
          [valid.jiraKey, valid.run, valid.projectKey, valid.priority, priorityRank(valid.priority), valid.readyAt,
            JSON.stringify(valid.blockedBy), JSON.stringify(valid.plannedFiles), JSON.stringify(modules), valid.planRevision, JSON.stringify(valid.payload)],
        );
        if (!inserted.rows[0]) {
          const existing = await readSchedulerTask(client, valid);
          if (!existing) throw new Error(`Failed to read scheduled Task ${valid.jiraKey} Run ${valid.run}`);
          if (
            existing.status === 'failed'
            && existing.terminalReason === 'JiraIntakeNotAdmitted'
            && isJiraDispatchPayload(existing.payload)
            && isJiraDispatchPayload(valid.payload)
          ) {
            const nextPlannedFiles = valid.plannedFiles.length > 0 ? valid.plannedFiles : existing.plannedFiles;
            const nextModules = valid.plannedFiles.length > 0 ? modules : existing.modules;
            const nextPlanRevision = valid.plannedFiles.length > 0 ? valid.planRevision : existing.planRevision;
            const requeued = await client.query<SchedulerTaskRow>(
              `UPDATE task_scheduler_tasks
               SET project_key = $3, priority = $4, priority_rank = $5, ready_at = $6,
                   blocked_by = $7::jsonb, planned_files = $8::jsonb, modules = $9::jsonb,
                   plan_revision = $10, payload = $11::jsonb, status = 'queued',
                   enqueued_at = clock_timestamp(), lease_token = NULL, lease_expires_at = NULL,
                   started_at = NULL, finished_at = NULL, queue_time_ms = NULL,
                   execution_id = NULL, terminal_reason = NULL
               WHERE jira_key = $1 AND run = $2
                 AND status = 'failed' AND terminal_reason = 'JiraIntakeNotAdmitted'
               RETURNING ${schedulerTaskColumns}`,
              [valid.jiraKey, valid.run, valid.projectKey, valid.priority, priorityRank(valid.priority), valid.readyAt,
                JSON.stringify(valid.blockedBy), JSON.stringify(nextPlannedFiles), JSON.stringify(nextModules),
                nextPlanRevision, JSON.stringify(valid.payload)],
            );
            if (requeued.rows[0]) {
              const task = rowToTask(requeued.rows[0]);
              await insertSchedulerEvent(client, task, 'requeued', {
                reason: 'JiraIntakeNotAdmitted',
                priority: task.priority,
                readyAt: task.readyAt,
                blockedBy: task.blockedBy,
              });
              return { task, created: false };
            }
            const refreshed = await readSchedulerTask(client, valid);
            if (!refreshed) throw new Error(`Failed to read scheduled Task ${valid.jiraKey} Run ${valid.run}`);
            return { task: refreshed, created: false };
          }
          if (
            existing.status === 'queued'
            && isJiraDispatchPayload(existing.payload)
            && isJiraDispatchPayload(valid.payload)
          ) {
            const blockersChanged = existing.blockedBy.length !== valid.blockedBy.length
              || existing.blockedBy.some((b, idx) => b !== valid.blockedBy[idx]);
            if (existing.priority !== valid.priority || blockersChanged) {
              const updated = await client.query<SchedulerTaskRow>(
                `UPDATE task_scheduler_tasks
                 SET priority = $3, priority_rank = $4, blocked_by = $5::jsonb
                 WHERE jira_key = $1 AND run = $2 AND status = 'queued'
                 RETURNING ${schedulerTaskColumns}`,
                [valid.jiraKey, valid.run, valid.priority, priorityRank(valid.priority), JSON.stringify(valid.blockedBy)],
              );
              if (updated.rows[0]) {
                const task = rowToTask(updated.rows[0]);
                await insertSchedulerEvent(client, task, 'metadata-updated', {
                  priority: task.priority,
                  blockedBy: task.blockedBy,
                });
                return { task, created: false };
              }
            }
          }
          return { task: existing, created: false };
        }
        const task = rowToTask(inserted.rows[0]);
        await insertSchedulerEvent(client, task, 'enqueued', {
          projectKey: task.projectKey,
          priority: task.priority,
          readyAt: task.readyAt,
          blockedBy: task.blockedBy,
          modules: task.modules,
          planRevision: task.planRevision,
        });
        return { task, created: true };
      });
    },

    async updatePlan(key, update) {
      if (!update.planRevision?.trim() || update.planRevision.length > 200) {
        throw new Error('planRevision must be a nonempty string of at most 200 characters');
      }
      return transact(pool, async (client) => {
        const { rows } = await client.query<SchedulerTaskRow>(
          `SELECT ${schedulerTaskColumns} FROM task_scheduler_tasks WHERE jira_key = $1 AND run = $2 FOR UPDATE`,
          [key.jiraKey, key.run],
        );
        if (!rows[0]) throw new Error(`No scheduled Task found for ${key.jiraKey} Run ${key.run}`);
        const current = rowToTask(rows[0]);
        if (current.status !== 'queued') {
          throw new Error(`Cannot change the plan of Task ${key.jiraKey} Run ${key.run} after it leaves the queue`);
        }
        const plannedFiles = normalizePlannerFiles(update.plannedFiles);
        const modules = modulesForPlannerFiles(plannedFiles);
        const payload = update.payload ?? current.payload;
        if (!planFilesCoverPayload(plannedFiles, payload)) {
          throw new Error(`Plan files for Task ${key.jiraKey} Run ${key.run} do not cover its dispatch plan fixture`);
        }
        const updated = await client.query<SchedulerTaskRow>(
          `UPDATE task_scheduler_tasks SET planned_files = $3::jsonb, modules = $4::jsonb, plan_revision = $5, payload = COALESCE($6::jsonb, payload)
           WHERE jira_key = $1 AND run = $2 RETURNING ${schedulerTaskColumns}`,
          [
            key.jiraKey,
            key.run,
            JSON.stringify(plannedFiles),
            JSON.stringify(modules),
            update.planRevision.trim(),
            update.payload ? JSON.stringify(update.payload) : null,
          ],
        );
        await insertSchedulerEvent(client, key, 'plan-updated', {
          modules,
          planRevision: update.planRevision.trim(),
          payloadUpdated: update.payload !== undefined,
        });
        return rowToTask(updated.rows[0]);
      });
    },

    async claimPlanFiles(key, leaseToken, update) {
      if (!update.planRevision?.trim() || update.planRevision.length > 200) {
        throw new Error('planRevision must be a nonempty string of at most 200 characters');
      }
      const rev = update.planRevision.trim();
      return transact(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('task-scheduler'))");
        const { rows: taskRows } = await client.query<SchedulerTaskRow>(`SELECT ${schedulerTaskColumns} FROM task_scheduler_tasks`);
        const { rows: configRows } = await client.query<SchedulerConfigRow>(
          'SELECT scope, scope_key AS key, concurrency_limit AS limit, updated_at AS "updatedAt", updated_by AS "updatedBy" FROM task_scheduler_config',
        );
        const allTasks = taskRows.map(rowToTask);
        const current = allTasks.find((task) => task.jiraKey === key.jiraKey && task.run === key.run);
        if (!current || (current.status !== 'leased' && current.status !== 'running') || current.leaseToken !== leaseToken) {
          throw new Error('Scheduled Task lease is stale or missing');
        }
        const limits = resolveSchedulerLimits(configRows.map(rowToConfig));
        const result = checkPostPlanConflicts(key, update.plannedFiles, allTasks, limits);
        if (!result.acquired) {
          if (current.plannedFiles.length > 0 || current.modules.length > 0) {
            await client.query(
              `UPDATE task_scheduler_tasks
               SET planned_files = '[]'::jsonb, modules = '[]'::jsonb, plan_revision = NULL
               WHERE jira_key = $1 AND run = $2`,
              [key.jiraKey, key.run],
            );
          }
          await insertSchedulerEvent(client, key, 'plan-conflict-waiting', {
            planRevision: rev,
            conflictingTasks: result.conflictingTasks,
            conflictingModules: result.conflictingModules,
          });
          return result;
        }
        const unchanged = current.planRevision === rev
          && current.plannedFiles.length === result.plannedFiles.length
          && current.plannedFiles.every((file, index) => file === result.plannedFiles[index]);
        if (!unchanged) {
          await client.query(
            `UPDATE task_scheduler_tasks
             SET planned_files = $3::jsonb, modules = $4::jsonb, plan_revision = $5
             WHERE jira_key = $1 AND run = $2`,
            [key.jiraKey, key.run, JSON.stringify(result.plannedFiles), JSON.stringify(result.modules), rev],
          );
          await insertSchedulerEvent(client, key, 'plan-files-claimed', {
            modules: result.modules,
            plannedFiles: result.plannedFiles,
            planRevision: rev,
          });
        }
        return result;
      });
    },

    async recordJiraBlocker(jiraKey, status, actor, occurredAt = new Date(), transitionedTo = null) {
      if (!/^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$/.test(jiraKey)) throw new Error(`Invalid Jira blocker key ${jiraKey}`);
      if (!actor?.trim()) throw new Error('Recording a Jira blocker requires an actor');
      if (!Number.isFinite(occurredAt.getTime())) throw new Error('Jira blocker occurrence time must be a valid date');
      await transact(pool, async (client) => {
        const updated = await client.query(
          `INSERT INTO task_scheduler_jira_blockers (jira_key, status, updated_by, source_event_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (jira_key) DO UPDATE
             SET status = EXCLUDED.status, updated_by = EXCLUDED.updated_by, updated_at = clock_timestamp(),
               source_event_at = EXCLUDED.source_event_at
           WHERE EXCLUDED.source_event_at >= task_scheduler_jira_blockers.source_event_at`,
          [jiraKey, status, actor.trim(), occurredAt.toISOString()],
        );
        if (updated.rowCount === 1 || transitionedTo) {
          await insertSchedulerEvent(client, null, 'jira-blocker-updated', {
            jiraKey, status, actor: actor.trim(), occurredAt: occurredAt.toISOString(),
            ...(transitionedTo ? { transitionedTo } : {}),
          });
        }
      });
    },

    async configureLimit(input) {
      if (!Number.isInteger(input.limit) || input.limit < 0 || input.limit > 1000) {
        throw new Error('Scheduler concurrency limit must be an integer between 0 and 1000');
      }
      if (!input.actor?.trim()) throw new Error('Scheduler configuration requires an actor');
      const key = input.key?.trim() ?? '';
      if (input.scope === 'global' && key) throw new Error('The global scheduler limit does not take a key');
      if (input.scope !== 'global' && key.length > 200) throw new Error('Scheduler configuration key is too long');
      return transact(pool, async (client) => {
        const { rows } = await client.query<SchedulerConfigRow>(
          `INSERT INTO task_scheduler_config (scope, scope_key, concurrency_limit, updated_by)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (scope, scope_key) DO UPDATE
             SET concurrency_limit = EXCLUDED.concurrency_limit, updated_by = EXCLUDED.updated_by, updated_at = clock_timestamp()
           RETURNING scope, scope_key AS key, concurrency_limit AS limit, updated_at AS "updatedAt", updated_by AS "updatedBy"`,
          [input.scope, key, input.limit, input.actor.trim()],
        );
        await insertSchedulerEvent(client, null, 'concurrency-configured', {
          scope: input.scope, key, limit: input.limit, actor: input.actor.trim(),
        });
        return rowToConfig(rows[0]);
      });
    },

    async leaseEligible(options = {}) {
      const now = options.now ?? new Date();
      const leaseMs = options.leaseMs ?? 60_000;
      await refreshScheduledProviderCapacity(pool, now);
      return transact(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('task-scheduler'))");
        const expired = await client.query<SchedulerTaskRow>(
          `UPDATE task_scheduler_tasks
           SET status = 'queued', lease_token = NULL, lease_expires_at = NULL
           WHERE status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at <= $1
           RETURNING ${schedulerTaskColumns}`,
          [now.toISOString()],
        );
        for (const row of expired.rows) {
          const task = rowToTask(row);
          await insertSchedulerEvent(client, task, 'lease-expired', { leaseToken: row.leaseToken });
        }
        const { rows: taskRows } = await client.query<SchedulerTaskRow>(`SELECT ${schedulerTaskColumns} FROM task_scheduler_tasks`);
        const { rows: configRows } = await client.query<SchedulerConfigRow>(
          'SELECT scope, scope_key AS key, concurrency_limit AS limit, updated_at AS "updatedAt", updated_by AS "updatedBy" FROM task_scheduler_config',
        );
        const { rows: blockerRows } = await client.query<{ jiraKey: string; status: JiraTaskStatus }>(
          'SELECT jira_key AS "jiraKey", status FROM task_scheduler_jira_blockers',
        );
        const tasks = taskRows.map(rowToTask);
        const blockerStates = Object.fromEntries(blockerRows.map(({ jiraKey, status }) => [jiraKey, status])) as Record<string, JiraTaskStatus>;
        for (const task of tasks) {
          if (!(task.jiraKey in blockerStates) && task.status === 'completed') blockerStates[task.jiraKey] = 'done';
        }
        const heldProjects = new Set<string>();
        await client.query('SAVEPOINT scheduler_control_holds');
        try {
          const { rows: holdRows } = await client.query<{ scope: string; scope_key: string }>(
            `SELECT scope, scope_key FROM control_holds WHERE status IN ('active', 'pausing', 'paused')`,
          );
          await client.query('RELEASE SAVEPOINT scheduler_control_holds');
          if (holdRows.some((row) => row.scope === 'global')) {
            return [];
          }
          for (const row of holdRows) {
            if (row.scope === 'project') heldProjects.add(row.scope_key);
          }
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT scheduler_control_holds');
          await client.query('RELEASE SAVEPOINT scheduler_control_holds');
        }
        await client.query('SAVEPOINT scheduler_project_holds');
        try {
          const { rows: lifecycleRows } = await client.query<{ projectKey: string }>(
            `SELECT project_key AS "projectKey"
             FROM project_lifecycle
             WHERE lifecycle_status <> 'ready'
                OR NOT intake_enabled
                OR COALESCE(readiness->>'canAcceptWork', 'false') <> 'true'`,
          );
          for (const row of lifecycleRows) heldProjects.add(row.projectKey);
          await client.query('RELEASE SAVEPOINT scheduler_project_holds');
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT scheduler_project_holds');
          await client.query('RELEASE SAVEPOINT scheduler_project_holds');
        }
        const providerHeldRuns = await schedulerProviderHolds(pool, client, tasks, now);
        const result = chooseEligibleTasks(
          tasks,
          blockerStates,
          applyAppsSchedulerPolicy(resolveSchedulerLimits(configRows.map(rowToConfig)),
            await readAppsPolicies(client, tasks.map(task => task.projectKey))),
          options.batchSize,
          now,
          heldProjects,
          providerHeldRuns,
        );
        const leased: SchedulerTask[] = [];
        for (const candidate of result.eligible) {
          const leaseToken = randomUUID();
          const leaseExpiresAt = new Date(now.getTime() + leaseMs).toISOString();
          const updated = await client.query<SchedulerTaskRow>(
            `UPDATE task_scheduler_tasks
             SET status = 'leased', lease_token = $3, lease_expires_at = $4
             WHERE jira_key = $1 AND run = $2 AND status = 'queued'
             RETURNING ${schedulerTaskColumns}`,
            [candidate.jiraKey, candidate.run, leaseToken, leaseExpiresAt],
          );
          if (!updated.rows[0]) continue;
          const task = rowToTask(updated.rows[0]);
          await insertSchedulerEvent(client, task, 'leased', { leaseToken, leaseExpiresAt });
          leased.push(task);
        }
        return leased;
      });
    },

    async markStarted(key, leaseToken, executionId, startedAt = new Date()) {
      if (!executionId.trim()) throw new Error('A started scheduler lease requires an execution id');
      return transact(pool, async (client) => {
        const { rows } = await client.query<SchedulerTaskRow>(
          `SELECT ${schedulerTaskColumns} FROM task_scheduler_tasks WHERE jira_key = $1 AND run = $2 FOR UPDATE`,
          [key.jiraKey, key.run],
        );
        if (!rows[0]) throw new Error(`No scheduled Task found for ${key.jiraKey} Run ${key.run}`);
        const current = rowToTask(rows[0]);
        if (current.status !== 'leased' || current.leaseToken !== leaseToken) return false;
        const queueTimeMs = Math.max(0, startedAt.getTime() - Date.parse(current.enqueuedAt));
        await client.query(
          `UPDATE task_scheduler_tasks
           SET status = 'running', started_at = $3, execution_id = $4, queue_time_ms = $5,
             lease_expires_at = NULL
           WHERE jira_key = $1 AND run = $2`,
          [key.jiraKey, key.run, startedAt.toISOString(), executionId, queueTimeMs],
        );
        await insertSchedulerEvent(client, key, 'started', {
          executionId,
          queueTimeMs,
          readyWaitMs: Math.max(0, startedAt.getTime() - Date.parse(current.readyAt)),
        });
        return true;
      });
    },

    async recordUncertainDispatch(key, leaseToken) {
      await transact(pool, async (client) => {
        const { rows } = await client.query<SchedulerTaskRow>(
          `SELECT ${schedulerTaskColumns} FROM task_scheduler_tasks
           WHERE jira_key = $1 AND run = $2 FOR UPDATE`,
          [key.jiraKey, key.run],
        );
        if (rows[0]) {
          const task = rowToTask(rows[0]);
          if (task.status === 'leased' && task.leaseToken === leaseToken) {
            await insertSchedulerEvent(client, key, 'dispatch-uncertain', { leaseToken });
          }
        }
      });
    },

    async abortLease(key, leaseToken, reason) {
      return transact(pool, async (client) => {
        const updated = await client.query(
          `UPDATE task_scheduler_tasks
           SET status = 'queued', lease_token = NULL, lease_expires_at = NULL
           WHERE jira_key = $1 AND run = $2 AND status = 'leased' AND lease_token = $3`,
          [key.jiraKey, key.run, leaseToken],
        );
        if (updated.rowCount !== 1) return false;
        await insertSchedulerEvent(client, key, 'dispatch-aborted', { reason: reason.slice(0, 500) });
        return true;
      });
    },

    async finish(key, outcome, reason, finishedAt = new Date()) {
      if (!schedulerTerminalOutcomes.includes(outcome)) throw new Error(`Unsupported scheduler terminal outcome ${outcome}`);
      return transact(pool, async (client) => {
        const { rows } = await client.query<SchedulerTaskRow>(
          `SELECT ${schedulerTaskColumns} FROM task_scheduler_tasks WHERE jira_key = $1 AND run = $2 FOR UPDATE`,
          [key.jiraKey, key.run],
        );
        if (!rows[0]) throw new Error(`No scheduled Task found for ${key.jiraKey} Run ${key.run}`);
        const current = rowToTask(rows[0]);
        if (schedulerTerminalOutcomes.includes(current.status as SchedulerTerminalOutcome)) {
          return { task: current, capacityReleased: false, duplicate: true };
        }
        if (current.status === 'queued' && outcome !== 'cancelled') {
          throw new Error(`Queued Task ${key.jiraKey} Run ${key.run} cannot finish as ${outcome} before starting`);
        }
        const capacityReleased = current.status === 'leased' || current.status === 'running';
        const updated = await client.query<SchedulerTaskRow>(
          `UPDATE task_scheduler_tasks
           SET status = $3, finished_at = $4, terminal_reason = $5, lease_token = NULL, lease_expires_at = NULL
           WHERE jira_key = $1 AND run = $2
           RETURNING ${schedulerTaskColumns}`,
          [key.jiraKey, key.run, outcome, finishedAt.toISOString(), reason?.trim() || null],
        );
        const task = rowToTask(updated.rows[0]);
        await insertSchedulerEvent(client, key, outcome, { reason: task.terminalReason });
        if (capacityReleased) {
          await insertSchedulerEvent(client, key, 'capacity-released', { outcome, finishedAt: task.finishedAt });
        }
        return { task, capacityReleased, duplicate: false };
      });
    },

    async finishLease(key, leaseToken, outcome, reason, finishedAt = new Date()) {
      return transact(pool, async (client) => {
        const { rows } = await client.query<SchedulerTaskRow>(
          `SELECT ${schedulerTaskColumns} FROM task_scheduler_tasks WHERE jira_key = $1 AND run = $2 FOR UPDATE`,
          [key.jiraKey, key.run],
        );
        if (!rows[0]) return 'stale';
        const current = rowToTask(rows[0]);
        if (current.leaseToken !== leaseToken) return 'stale';
        if (schedulerTerminalOutcomes.includes(current.status as SchedulerTerminalOutcome)) return 'duplicate';
        const capacityReleased = current.status === 'leased' || current.status === 'running';
        const updated = await client.query<SchedulerTaskRow>(
          `UPDATE task_scheduler_tasks
           SET status = $3, finished_at = $4, terminal_reason = $5, lease_token = NULL, lease_expires_at = NULL
           WHERE jira_key = $1 AND run = $2
           RETURNING ${schedulerTaskColumns}`,
          [key.jiraKey, key.run, outcome, finishedAt.toISOString(), reason?.trim() || null],
        );
        const task = rowToTask(updated.rows[0]);
        await insertSchedulerEvent(client, key, outcome, { reason: task.terminalReason });
        if (capacityReleased) {
          await insertSchedulerEvent(client, key, 'capacity-released', { outcome, finishedAt: task.finishedAt });
        }
        return 'finished';
      });
    },

    readTask: (key) => readSchedulerTask(pool, key),

    async listTasks() {
      const { rows } = await pool.query<SchedulerTaskRow>(
        `SELECT ${schedulerTaskColumns} FROM task_scheduler_tasks ORDER BY enqueued_at, jira_key, run`,
      );
      return rows.map(rowToTask);
    },

    async readConfig() {
      const { rows } = await pool.query<SchedulerConfigRow>(
        'SELECT scope, scope_key AS key, concurrency_limit AS limit, updated_at AS "updatedAt", updated_by AS "updatedBy" FROM task_scheduler_config ORDER BY scope, scope_key',
      );
      return rows.map(rowToConfig);
    },

    async events(key) {
      const { rows } = await pool.query<SchedulerEventRow>(
        `SELECT event_id AS id, jira_key AS "jiraKey", run, event, detail, occurred_at AS "occurredAt"
         FROM task_scheduler_events
         WHERE ($1::text IS NULL OR jira_key = $1) AND ($2::integer IS NULL OR run = $2)
         ORDER BY event_id`,
        [key?.jiraKey ?? null, key?.run ?? null],
      );
      return rows.map(rowToEvent);
    },

    async metrics() {
      const { rows } = await pool.query<{ queueTimeMs: number | null; occurredAt: Date | string }>(
        `SELECT (detail->>'queueTimeMs')::integer AS "queueTimeMs", occurred_at AS "occurredAt"
         FROM task_scheduler_events WHERE event = 'started' ORDER BY event_id`,
      );
      const queueTimesMs = rows.map(({ queueTimeMs }) => queueTimeMs).filter((value): value is number => Number.isFinite(value));
      return {
        startedCount: rows.length,
        queueTimesMs,
        averageQueueTimeMs: queueTimesMs.length ? queueTimesMs.reduce((sum, value) => sum + value, 0) / queueTimesMs.length : null,
        oldestQueueTimeMs: queueTimesMs.length ? Math.max(...queueTimesMs) : null,
        latestStartedAt: rows.at(-1) ? dateIso(rows.at(-1)!.occurredAt) : null,
      };
    },
  };
}
