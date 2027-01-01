export interface SubagentPlanSubtask {
  id: string;
  files?: readonly string[];
  module?: string | null;
  dependsOn?: readonly string[];
  needsSeparateContext?: boolean;
}

export interface SubagentScheduleItem {
  ordinal: number;
  id: string;
  files: string[];
  module: string | null;
  dependsOn: string[];
  needsSeparateContext: boolean;
  writeKeys: string[];
  group: number;
  estimatedCostMicros: number;
  requiresReview: boolean;
}

export interface SubagentExecutionSchedule {
  parentBudgetMicros: number;
  totalEstimatedCostMicros: number;
  requiresReview: boolean;
  items: SubagentScheduleItem[];
  serializationReasons: string[];
}

const maximumSubtasks = 100;

export class AppsChildCapError extends Error {
  constructor() { super('Apps child cap prevents scheduling this plan.'); this.name = 'AppsChildCapError'; }
}

export const subagentActivityMaximumAttempts = 3;

function normalizePath(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
}

function normalizeText(value: string | null | undefined): string {
  return (value ?? '').trim();
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function pathsOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function modulesOverlap(left: string, right: string): boolean {
  return pathsOverlap(left, right);
}

function fileOverlapsModule(file: string, module: string): boolean {
  return file === module || file.startsWith(`${module}/`) || module.startsWith(`${file}/`);
}

export function subtasksOverlap(left: SubagentPlanSubtask, right: SubagentPlanSubtask): boolean {
  const leftFiles = (left.files ?? []).map(normalizePath).filter(Boolean);
  const rightFiles = (right.files ?? []).map(normalizePath).filter(Boolean);
  if (leftFiles.some((file) => rightFiles.some((other) => pathsOverlap(file, other)))) return true;
  const leftModule = normalizePath(normalizeText(left.module));
  const rightModule = normalizePath(normalizeText(right.module));
  if (leftModule && rightModule && modulesOverlap(leftModule, rightModule)) return true;
  if (leftModule && rightFiles.some((file) => fileOverlapsModule(file, leftModule))) return true;
  if (rightModule && leftFiles.some((file) => fileOverlapsModule(file, rightModule))) return true;
  return false;
}

function validateSubtasks(subtasks: SubagentPlanSubtask[]): SubagentPlanSubtask[] {
  if (!Array.isArray(subtasks) || subtasks.length < 1) throw new Error('Subagent execution requires at least one subtask.');
  if (subtasks.length > maximumSubtasks) throw new Error(`Subagent execution supports at most ${maximumSubtasks} subtasks.`);
  const normalized = subtasks.map((subtask, index) => {
    const id = normalizeText(subtask?.id);
    if (!id || id.length > 100) throw new Error(`Subtask ${index + 1} must have a nonempty id of at most 100 characters.`);
    const files = (subtask.files ?? []).map(normalizePath).filter(Boolean);
    const module = normalizePath(normalizeText(subtask.module)) || undefined;
    return {
      id,
      files,
      module,
      dependsOn: uniqueSorted((subtask.dependsOn ?? []).map(normalizeText).filter(Boolean)),
      needsSeparateContext: subtask.needsSeparateContext === true,
    } satisfies SubagentPlanSubtask;
  });
  const ids = new Set<string>();
  for (const subtask of normalized) {
    if (ids.has(subtask.id)) throw new Error('Subtask ids must be unique.');
    ids.add(subtask.id);
  }
  for (const subtask of normalized) {
    if (subtask.dependsOn?.includes(subtask.id)) throw new Error(`Subtask '${subtask.id}' cannot depend on itself.`);
    for (const dependency of subtask.dependsOn ?? []) {
      if (!ids.has(dependency)) throw new Error(`Subtask '${subtask.id}' has unknown dependency '${dependency}'.`);
    }
  }
  return normalized;
}

function topologicalOrder(subtasks: SubagentPlanSubtask[]): SubagentPlanSubtask[] {
  const byId = new Map(subtasks.map((subtask) => [subtask.id, subtask]));
  const indegree = new Map(subtasks.map((subtask) => [subtask.id, subtask.dependsOn?.length ?? 0]));
  const ready = subtasks.filter((subtask) => (subtask.dependsOn?.length ?? 0) === 0).map((subtask) => subtask.id);
  const ordered: SubagentPlanSubtask[] = [];
  while (ready.length) {
    const id = ready.shift();
    if (!id) break;
    const subtask = byId.get(id);
    if (!subtask) continue;
    ordered.push(subtask);
    for (const candidate of subtasks) {
      if (!candidate.dependsOn?.includes(id)) continue;
      const next = (indegree.get(candidate.id) ?? 0) - 1;
      indegree.set(candidate.id, next);
      if (next === 0) ready.push(candidate.id);
    }
  }
  if (ordered.length !== subtasks.length) throw new Error('Subtask dependencies contain a cycle.');
  return ordered;
}

function writeKeysFor(subtask: SubagentPlanSubtask): string[] {
  const keys = [
    ...(subtask.files ?? []).map((file) => `file:${file}`),
    ...(subtask.module ? [`module:${subtask.module}`] : []),
  ];
  return uniqueSorted(keys);
}

export function buildSubagentExecutionSchedule(
  inputSubtasks: SubagentPlanSubtask[],
  parentBudgetMicros: number,
  requiresReview: boolean,
  caps?: { maxChildren: number; childConcurrency: number },
): SubagentExecutionSchedule {
  if (!Number.isSafeInteger(parentBudgetMicros) || parentBudgetMicros < 1) {
    throw new Error('The parent implementation budget reservation must be a positive integer number of micros.');
  }
  const validated = validateSubtasks(inputSubtasks);
  const ordered = topologicalOrder(validated);
  const items: SubagentScheduleItem[] = [];
  const reasons = new Set<string>();
  const baseCost = Math.floor(parentBudgetMicros / ordered.length);
  const remainder = parentBudgetMicros % ordered.length;
  if (baseCost < 1) throw new Error('The parent implementation budget reservation cannot allocate positive cost to every child.');

  ordered.forEach((subtask, index) => {
    let group = 0;
    for (const dependency of subtask.dependsOn ?? []) {
      const dependencyItem = items.find((item) => item.id === dependency);
      if (dependencyItem) {
        group = Math.max(group, dependencyItem.group + 1);
        reasons.add(`Dependency serialization: '${subtask.id}' runs after '${dependency}'.`);
      }
    }
    for (const prior of items) {
      if (subtasksOverlap(subtask, prior)) {
        group = Math.max(group, prior.group + 1);
        reasons.add(`Write-overlap serialization: '${subtask.id}' runs after '${prior.id}'.`);
      }
    }
    items.push({
      ordinal: index + 1,
      id: subtask.id,
      files: [...(subtask.files ?? [])],
      module: subtask.module ?? null,
      dependsOn: [...(subtask.dependsOn ?? [])],
      needsSeparateContext: subtask.needsSeparateContext === true,
      writeKeys: writeKeysFor(subtask),
      group,
      estimatedCostMicros: baseCost + (index < remainder ? 1 : 0),
      requiresReview,
    });
  });

  const schedule = {
    parentBudgetMicros,
    totalEstimatedCostMicros: items.reduce((sum, item) => sum + item.estimatedCostMicros, 0),
    requiresReview,
    items,
    serializationReasons: [...reasons].sort(),
  };
  return caps ? applySubagentScheduleCaps(schedule, caps) : schedule;
}

/** Split existing independent groups, never combine groups or alter write
 * claims, dependencies, budget allocations or review requirements. */
export function applySubagentScheduleCaps(schedule: SubagentExecutionSchedule, caps: { maxChildren: number; childConcurrency: number }): SubagentExecutionSchedule {
  if (!Number.isSafeInteger(caps.maxChildren) || !Number.isSafeInteger(caps.childConcurrency)
      || schedule.items.length > caps.maxChildren || caps.childConcurrency < 1) {
    throw new AppsChildCapError();
  }
  if (groupSubtasks(schedule).every(group => group.length <= caps.childConcurrency)) return schedule;
  const groups = new Map<string, number>();
  let next = 0;
  for (const group of groupSubtasks(schedule)) {
    for (let i = 0; i < group.length; i++) groups.set(group[i].id, next + Math.floor(i / caps.childConcurrency));
    next += Math.ceil(group.length / caps.childConcurrency);
  }
  return { ...schedule, items: schedule.items.map(item => ({...item, group: groups.get(item.id)!})),
    serializationReasons: [...new Set([...schedule.serializationReasons, 'Apps child concurrency cap.'])].sort() };
}

export function groupSubtasks(schedule: SubagentExecutionSchedule): SubagentScheduleItem[][] {
  const groups = new Map<number, SubagentScheduleItem[]>();
  for (const item of schedule.items) {
    const group = groups.get(item.group) ?? [];
    group.push(item);
    groups.set(item.group, group);
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, group]) => group.sort((left, right) => left.ordinal - right.ordinal));
}

export function validateSubagentSchedule(schedule: SubagentExecutionSchedule): void {
  if (!schedule || !Array.isArray(schedule.items) || !schedule.items.length) throw new Error('Subagent schedule items are required.');
  if (!Number.isSafeInteger(schedule.parentBudgetMicros) || schedule.parentBudgetMicros < 1) {
    throw new Error('Subagent schedule parent budget must be positive.');
  }
  if (!Number.isSafeInteger(schedule.totalEstimatedCostMicros) || schedule.totalEstimatedCostMicros < 1) {
    throw new Error('Subagent schedule total allocation must be positive.');
  }
  const ids = new Set<string>();
  const ordinals = new Set<number>();
  for (const item of schedule.items) {
    if (!item?.id) throw new Error('Subagent schedule item ids are required.');
    if (ids.has(item.id)) throw new Error('Subagent schedule item ids must be unique.');
    ids.add(item.id);
    if (!Number.isSafeInteger(item.ordinal) || item.ordinal < 1 || ordinals.has(item.ordinal)) {
      throw new Error('Subagent schedule item ordinals must be unique positive integers.');
    }
    ordinals.add(item.ordinal);
    if (!Number.isSafeInteger(item.group) || item.group < 0) throw new Error('Subagent schedule groups must be nonnegative integers.');
    if (!Number.isSafeInteger(item.estimatedCostMicros) || item.estimatedCostMicros < 1) {
      throw new Error('Subagent child allocations must be positive.');
    }
    if (!Array.isArray(item.writeKeys)) throw new Error('Subagent schedule write keys must be an array.');
    if (!Array.isArray(item.dependsOn)) throw new Error('Subagent schedule dependencies must be arrays.');
  }
  const total = schedule.items.reduce((sum, item) => sum + item.estimatedCostMicros, 0);
  if (total !== schedule.totalEstimatedCostMicros) throw new Error('Subagent schedule total allocation does not match child allocations.');
  if (total > schedule.parentBudgetMicros) throw new Error('Subagent child allocations exceed the parent budget.');
  for (const item of schedule.items) {
    for (const dependency of item.dependsOn) {
      const dependencyItem = schedule.items.find((candidate) => candidate.id === dependency);
      if (!dependencyItem || item.group <= dependencyItem.group) {
        throw new Error('Subagent schedule must run dependencies in an earlier group than their dependents.');
      }
    }
  }
  for (const group of groupSubtasks(schedule)) {
    for (let leftIndex = 0; leftIndex < group.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < group.length; rightIndex += 1) {
        const left = group[leftIndex];
        const right = group[rightIndex];
        if (subtasksOverlap(left, right) || left.dependsOn.includes(right.id) || right.dependsOn.includes(left.id)) {
          throw new Error('Subagent schedule must not place overlapping writes or dependencies in one parallel group.');
        }
      }
    }
  }
}

export function subagentWorkflowId(
  parentWorkflowId: string,
  item: Pick<SubagentScheduleItem, 'id' | 'ordinal'>,
  replanGeneration?: number,
): string {
  const safeId = item.id.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'subtask';
  const suffix = replanGeneration && replanGeneration > 0 ? `/replan-${replanGeneration}` : '';
  return `${parentWorkflowId}/subagent/${item.ordinal}-${safeId}${suffix}`.slice(0, 900);
}
