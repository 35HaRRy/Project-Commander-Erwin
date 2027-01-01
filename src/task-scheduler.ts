import { posix } from 'node:path';
import type { RunKey } from './contracts';

export const jiraPriorities = ['highest', 'high', 'medium', 'low', 'lowest'] as const;
export type JiraPriority = (typeof jiraPriorities)[number];
export const schedulerTerminalOutcomes = ['completed', 'failed', 'cancelled'] as const;
export type SchedulerTerminalOutcome = (typeof schedulerTerminalOutcomes)[number];
export type SchedulerTaskStatus = 'queued' | 'leased' | 'running' | SchedulerTerminalOutcome;
export type SchedulerConfigScope = 'global' | 'project' | 'module';
export type JiraTaskStatus = 'ready' | 'in-progress' | 'awaiting-human' | 'waiting' | 'blocked' | 'failed' | 'done' | 'cancelled';

export class SchedulerPermanentDispatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchedulerPermanentDispatchError';
  }
}
/** Temporal may accept a workflow start even when its acknowledgement is lost.
 * Preserve the exact lease until a later tick can reconcile the workflow. */
export class SchedulerUncertainDispatchError extends Error {
  constructor() {
    super('Scheduler workflow dispatch outcome is uncertain; lease retained for reconciliation');
    this.name = 'SchedulerUncertainDispatchError';
  }
}


export interface SchedulerConfigEntry {
  scope: SchedulerConfigScope;
  key: string;
  limit: number;
  updatedAt: string;
  updatedBy: string;
}

export interface SchedulerTask extends RunKey {
  projectKey: string;
  priority: JiraPriority;
  priorityRank: number;
  readyAt: string;
  blockedBy: string[];
  plannedFiles: string[];
  modules: string[];
  planRevision: string | null;
  payload: Record<string, unknown>;
  status: SchedulerTaskStatus;
  enqueuedAt: string;
  leaseToken: string | null;
  leaseExpiresAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  queueTimeMs: number | null;
  executionId: string | null;
  terminalReason: string | null;
}

export interface SchedulerEnqueueInput extends RunKey {
  projectKey: string;
  priority: string;
  readyAt: string;
  blockedBy?: string[];
  plannedFiles?: string[];
  planRevision?: string;
  payload?: Record<string, unknown>;
}

export interface ValidatedSchedulerEnqueueInput extends RunKey {
  projectKey: string;
  priority: JiraPriority;
  readyAt: string;
  blockedBy: string[];
  plannedFiles: string[];
  planRevision: string | null;
  payload: Record<string, unknown>;
}

export interface SchedulerLimits {
  globalLimit: number;
  defaultProjectLimit: number;
  defaultModuleLimit: number;
  projectLimits: Record<string, number>;
  moduleLimits: Record<string, number>;
  priorityFloors?: Record<string, number>;
}

export interface SchedulerWaitingTask {
  task: SchedulerTask;
  reasons: string[];
}

export interface SchedulerEligibilityResult {
  eligible: SchedulerTask[];
  waiting: SchedulerWaitingTask[];
}

const jiraKeyPattern = /^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$/;
const projectKeyPattern = /^[A-Z][A-Z0-9_]+$/;
const moduleKeyPattern = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

export function assertRunKey(key: RunKey): RunKey {
  if (!jiraKeyPattern.test(key.jiraKey)) throw new Error(`Invalid Jira key ${key.jiraKey}`);
  if (!Number.isInteger(key.run) || key.run < 1 || key.run > 2_147_483_647) throw new Error('Run must be a positive integer');
  return key;
}

export function assertProjectKey(projectKey: string): string {
  if (!projectKeyPattern.test(projectKey)) throw new Error(`Invalid project key ${projectKey}`);
  return projectKey;
}

export function priorityRank(priority: string): number {
  const index = jiraPriorities.indexOf(priority.toLowerCase() as JiraPriority);
  if (index < 0) throw new Error(`Unsupported Jira priority ${priority}`);
  return index;
}

export function assertJiraPriority(priority: string): JiraPriority {
  const rank = priorityRank(priority);
  return jiraPriorities[rank];
}

function assertPlannerPath(path: string, index: number): string {
  if (typeof path !== 'string' || !path.trim() || path.length > 500) {
    throw new Error(`plannedFiles[${index}] must be a nonempty project-relative path.`);
  }
  const trimmed = path.trim().replace(/\\/g, '/');
  const normalized = posix.normalize(trimmed);
  if (trimmed.startsWith('/') || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new Error(`plannedFiles[${index}] must stay inside the project.`);
  }
  return normalized;
}

export function normalizeModuleName(module: string): string {
  if (!moduleKeyPattern.test(module) || module.includes('..') || module.startsWith('/') || module.endsWith('/')) {
    throw new Error(`Invalid scheduler module ${module}`);
  }
  return module.replace(/\\/g, '/');
}

function collapseModules(modules: Iterable<string>): string[] {
  const collapsed: string[] = [];
  for (const module of [...modules].sort((a, b) => a.length - b.length || a.localeCompare(b))) {
    const parent = collapsed.find((existing) => modulesOverlap(existing, module));
    if (parent) {
      if (module.length < parent.length) {
        collapsed.splice(collapsed.indexOf(parent), 1, module);
      }
      continue;
    }
    collapsed.push(module);
  }
  return collapsed.sort();
}

export function normalizePlannerFile(file: string, index = 0): string {
  return assertPlannerPath(file, index);
}

export function normalizePlannerFiles(files: string[]): string[] {
  if (!files.length) throw new Error('plannedFiles must contain at least one project-relative file');
  return [...new Set(files.map((file, index) => normalizePlannerFile(file, index)))];
}

export function modulesForPlannerFiles(files: string[] = []): string[] {
  const modules = files.map((file, index) => {
    const normalized = normalizePlannerFile(file, index);
    const directory = posix.dirname(normalized);
    return directory === '.' ? posix.basename(normalized) : directory;
  });
  return collapseModules(modules);
}

function objectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function payloadPlanFixtureFiles(payload: Record<string, unknown>): string[] {
  const dispatch = payload.dispatch;
  if (!objectRecord(dispatch) || !objectRecord(dispatch.input)) return [];
  const plan = dispatch.input.plan;
  if (!objectRecord(plan) || !Array.isArray(plan.subtasks)) return [];
  const files: string[] = [];
  for (const subtask of plan.subtasks) {
    if (!objectRecord(subtask) || !Array.isArray(subtask.files)) continue;
    files.push(...subtask.files.filter((file): file is string => typeof file === 'string'));
  }
  return [...new Set(files)];
}

export function payloadPlannerFiles(payload: Record<string, unknown>): string[] {
  const dispatch = payload.dispatch;
  if (!objectRecord(dispatch) || !objectRecord(dispatch.input)) return [];
  const input = dispatch.input;
  const files = payloadPlanFixtureFiles(payload);
  if (objectRecord(input.task) && Array.isArray(input.task.affectedPaths)) {
    files.push(...input.task.affectedPaths.filter((file): file is string => typeof file === 'string').map((file) => file.trim()).filter(Boolean));
  }
  return [...new Set(files)];
}

export function planFilesCoverPayload(plannedFiles: string[], payload: Record<string, unknown>): boolean {
  const fixtureFiles = payloadPlanFixtureFiles(payload);
  if (!fixtureFiles.length) return true;
  try {
    const covered = new Set(plannedFiles.map((file, index) => normalizePlannerFile(file, index)));
    return fixtureFiles.every((file) => covered.has(normalizePlannerFile(file)));
  } catch {
    return false;
  }
}

export function modulesOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export interface SchedulerPlanClaimResult {
  acquired: boolean;
  plannedFiles: string[];
  modules: string[];
  conflictingTasks: string[];
  conflictingModules: string[];
}

export function isJiraDispatchPayload(payload: Record<string, unknown>): boolean {
  const dispatch = payload.dispatch;
  return objectRecord(dispatch) && dispatch.type === 'jira';
}

export function validateEnqueueInput(input: SchedulerEnqueueInput): ValidatedSchedulerEnqueueInput {
  assertRunKey(input);
  assertProjectKey(input.projectKey);
  const priority = assertJiraPriority(input.priority);
  const readyTime = Date.parse(input.readyAt);
  if (!Number.isFinite(readyTime)) throw new Error('readyAt must be an ISO timestamp');
  const blockedBy = [...new Set(input.blockedBy ?? [])].map((key) => {
    if (!jiraKeyPattern.test(key)) throw new Error(`Invalid Jira blocker key ${key}`);
    return key;
  });
  if (blockedBy.includes(input.jiraKey)) throw new Error('A Task cannot block itself');
  if (input.planRevision !== undefined && (!input.planRevision.trim() || input.planRevision.length > 200)) {
    throw new Error('planRevision must be a nonempty string of at most 200 characters');
  }
  const payload = input.payload ? structuredClone(input.payload) : {};
  const rawFiles = input.plannedFiles ?? payloadPlannerFiles(payload);
  const plannedFiles = isJiraDispatchPayload(payload) && rawFiles.length === 0
    ? []
    : normalizePlannerFiles(rawFiles);
  if (plannedFiles.length > 0 && !planFilesCoverPayload(plannedFiles, payload)) {
    throw new Error('plannedFiles must cover the dispatch plan fixture files');
  }
  return {
    jiraKey: input.jiraKey,
    run: input.run,
    projectKey: input.projectKey,
    priority,
    readyAt: new Date(readyTime).toISOString(),
    blockedBy,
    plannedFiles,
    planRevision: input.planRevision?.trim() ?? null,
    payload,
  };
}

export function compareQueuedTasks(left: SchedulerTask, right: SchedulerTask): number {
  return left.priorityRank - right.priorityRank
    || Date.parse(left.readyAt) - Date.parse(right.readyAt)
    || Date.parse(left.enqueuedAt) - Date.parse(right.enqueuedAt)
    || left.jiraKey.localeCompare(right.jiraKey)
    || left.run - right.run;
}

export function defaultSchedulerLimits(): SchedulerLimits {
  return { globalLimit: 2, defaultProjectLimit: 1, defaultModuleLimit: 1, projectLimits: {}, moduleLimits: {} };
}

export function resolveSchedulerLimits(entries: SchedulerConfigEntry[]): SchedulerLimits {
  const limits = defaultSchedulerLimits();
  for (const entry of entries) {
    if (entry.scope === 'global') limits.globalLimit = entry.limit;
    if (entry.scope === 'project' && !entry.key) limits.defaultProjectLimit = entry.limit;
    if (entry.scope === 'project' && entry.key) limits.projectLimits[entry.key] = entry.limit;
    if (entry.scope === 'module' && !entry.key) limits.defaultModuleLimit = entry.limit;
    if (entry.scope === 'module' && entry.key) limits.moduleLimits[entry.key] = entry.limit;
  }
  return limits;
}

function moduleLimitExceeded(task: SchedulerTask, active: SchedulerTask[], limits: SchedulerLimits): boolean {
  if (!task.modules.length) return false;
  const occupied = [task, ...active];
  const constrainedModules = new Set<string>();
  for (const candidate of occupied) {
    for (const module of candidate.modules) {
      if (task.modules.some((other) => modulesOverlap(module, other))) constrainedModules.add(module);
    }
  }
  for (const module of constrainedModules) {
    const users = occupied.filter((candidate) => candidate.modules.some((other) => modulesOverlap(other, module))).length;
    if (users > configuredModuleLimit(module, limits)) return true;
  }
  return false;
}

function configuredModuleLimit(module: string, limits: SchedulerLimits): number {
  let limit = limits.defaultModuleLimit;
  let longest = -1;
  for (const [key, configured] of Object.entries(limits.moduleLimits)) {
    if ((module === key || module.startsWith(`${key}/`)) && key.length > longest) {
      limit = configured;
      longest = key.length;
    }
  }
  return limit;
}

export function checkPostPlanConflicts(
  self: RunKey,
  rawPlannedFiles: string[],
  activeTasks: SchedulerTask[],
  limits: SchedulerLimits,
): SchedulerPlanClaimResult {
  const plannedFiles = normalizePlannerFiles(rawPlannedFiles);
  const modules = modulesForPlannerFiles(plannedFiles);
  const fileSet = new Set(plannedFiles);
  const others = activeTasks.filter(
    (candidate) => (candidate.status === 'leased' || candidate.status === 'running')
      && !(candidate.jiraKey === self.jiraKey && candidate.run === self.run),
  );
  const conflictingTaskIds = new Set<string>();
  const conflictingModuleSet = new Set<string>();

  for (const other of others) {
    if (other.plannedFiles.some((file) => fileSet.has(file))) {
      conflictingTaskIds.add(`${other.jiraKey}/${other.run}`);
    }
  }

  const candidateSelf = { modules } as SchedulerTask;
  const occupied = [candidateSelf, ...others];
  const constrainedModules = new Set<string>();
  for (const item of occupied) {
    for (const mod of item.modules) {
      if (modules.some((m) => modulesOverlap(mod, m))) constrainedModules.add(mod);
    }
  }
  for (const mod of constrainedModules) {
    const users = occupied.filter((item) => item.modules.some((m) => modulesOverlap(m, mod)));
    if (users.length > configuredModuleLimit(mod, limits)) {
      conflictingModuleSet.add(mod);
      for (const user of users) {
        if (user !== candidateSelf) conflictingTaskIds.add(`${user.jiraKey}/${user.run}`);
      }
    }
  }

  const conflictingTasks = [...conflictingTaskIds].sort();
  const conflictingModules = collapseModules([...conflictingModuleSet]);
  return {
    acquired: conflictingTasks.length === 0 && conflictingModules.length === 0,
    plannedFiles,
    modules,
    conflictingTasks,
    conflictingModules,
  };
}

export function chooseEligibleTasks(
  tasks: SchedulerTask[],
  blockerStates: Record<string, JiraTaskStatus>,
  limits: SchedulerLimits,
  batchSize = Number.POSITIVE_INFINITY,
  now = new Date(),
  heldProjects?: ReadonlySet<string>,
  providerHeldRuns?: ReadonlySet<string>,
): SchedulerEligibilityResult {
  const active = tasks.filter(({ status }) => status === 'leased' || status === 'running');
  const effectiveRank = (task: SchedulerTask) => Math.max(task.priorityRank, limits.priorityFloors?.[task.projectKey] ?? 0);
  const queued = tasks.filter(({ status }) => status === 'queued').sort((left, right) =>
    effectiveRank(left) - effectiveRank(right)
      || compareQueuedTasks({ ...left, priorityRank: effectiveRank(left) }, { ...right, priorityRank: effectiveRank(right) }));
  const eligible: SchedulerTask[] = [];
  const waiting: SchedulerWaitingTask[] = [];
  const effectiveActive = [...active];

  for (const task of queued) {
    if (eligible.length >= batchSize) {
      waiting.push({ task, reasons: ['batch-limit'] });
      continue;
    }
    const reasons: string[] = [];
    if (Date.parse(task.readyAt) > now.getTime()) reasons.push('not-ready');
    if (heldProjects?.has(task.projectKey)) reasons.push('project-hold');
    if (providerHeldRuns?.has(`${task.jiraKey}/${task.run}`)) reasons.push('provider-capacity');
    const blockers = task.blockedBy.filter((key) => blockerStates[key] !== 'done');
    if (blockers.length) reasons.push(`jira-blockers:${blockers.join(',')}`);
    const globalUsed = effectiveActive.length;
    if (globalUsed >= limits.globalLimit) reasons.push('global-limit');
    const projectUsed = effectiveActive.filter((candidate) => candidate.projectKey === task.projectKey).length;
    const projectLimit = limits.projectLimits[task.projectKey] ?? limits.defaultProjectLimit;
    if (projectUsed >= projectLimit) reasons.push('project-limit');
    if (moduleLimitExceeded(task, effectiveActive, limits)) reasons.push('module-limit');
    if (task.plannedFiles.length > 0) {
      const taskFiles = new Set(task.plannedFiles);
      if (effectiveActive.some((candidate) => candidate.plannedFiles.some((file) => taskFiles.has(file)))) {
        reasons.push('file-conflict');
      }
    }

    if (reasons.length) {
      waiting.push({ task, reasons });
    } else {
      eligible.push(task);
      effectiveActive.push(task);
    }
  }
  return { eligible, waiting };
}
