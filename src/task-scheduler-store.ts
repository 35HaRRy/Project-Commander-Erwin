import { randomUUID } from 'node:crypto';
import {
  chooseEligibleTasks,
  modulesForPlannerFiles,
  priorityRank,
  resolveSchedulerLimits,
  schedulerTerminalOutcomes,
  validateEnqueueInput,
  type JiraTaskStatus,
  type SchedulerConfigEntry,
  type SchedulerConfigScope,
  type SchedulerEnqueueInput,
  type SchedulerTask,
  type SchedulerTerminalOutcome,
} from './task-scheduler';
import type { RunKey } from './contracts';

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
  recordJiraBlocker(jiraKey: string, status: JiraTaskStatus, actor: string): Promise<void>;
  configureLimit(input: SchedulerConfigureInput): Promise<SchedulerConfigEntry>;
  leaseEligible(options?: SchedulerLeaseOptions): Promise<SchedulerTask[]>;
  markStarted(key: RunKey, leaseToken: string, executionId: string, startedAt?: Date): Promise<boolean>;
  abortLease(key: RunKey, leaseToken: string, reason: string): Promise<boolean>;
  finish(key: RunKey, outcome: SchedulerTerminalOutcome, reason?: string, finishedAt?: Date): Promise<SchedulerFinishResult>;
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
      if (task.status === 'completed') states[task.jiraKey] = 'done';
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
      if (existing) return { task: clone(existing), created: false };
      const now = iso(clock());
      const task: SchedulerTask = {
        jiraKey: valid.jiraKey,
        run: valid.run,
        projectKey: valid.projectKey,
        priority: valid.priority,
        priorityRank: priorityRank(valid.priority),
        readyAt: valid.readyAt,
        blockedBy: valid.blockedBy,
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
      if (schedulerTerminalOutcomes.includes(task.status as SchedulerTerminalOutcome)) {
        throw new Error(`Cannot change the plan of terminal Task ${key.jiraKey} Run ${key.run}`);
      }
      if (!update.planRevision?.trim() || update.planRevision.length > 200) {
        throw new Error('planRevision must be a nonempty string of at most 200 characters');
      }
      const modules = modulesForPlannerFiles(update.plannedFiles);
      task.modules = modules;
      task.planRevision = update.planRevision.trim();
      append(task, 'plan-updated', { modules, planRevision: task.planRevision });
      return clone(task);
    },

    async recordJiraBlocker(jiraKey, status, actor) {
      if (!/^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$/.test(jiraKey)) throw new Error(`Invalid Jira blocker key ${jiraKey}`);
      blockerStates.set(jiraKey, status);
      append({ jiraKey, run: 0 }, 'jira-blocker-updated', { status, actor });
    },

    async configureLimit(input) {
      if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 1000) {
        throw new Error('Scheduler concurrency limit must be an integer between 1 and 1000');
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
      task.leaseToken = null;
      task.leaseExpiresAt = null;
      append(task, 'started', {
        executionId,
        queueTimeMs: task.queueTimeMs,
        readyWaitMs: Math.max(0, startedAt.getTime() - Date.parse(task.readyAt)),
      });
      return true;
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
