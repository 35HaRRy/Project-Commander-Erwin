import type { SchedulerLimits } from './task-scheduler';

/** A sparse, numeric/enum-only overlay. Omitting a field inherits its current
 * Apps value. Existing scheduler/account limits and safety gates still win. */
export const appsPolicyFields = [
  'monthlyBudgetMicros', 'taskBudgetMicros', 'projectWip', 'maxChildren', 'childConcurrency', 'priorityFloor', 'conflictPolicy',
] as const;
export type AppsPolicyField = typeof appsPolicyFields[number];
export interface AppsPolicy {
  monthlyBudgetMicros?: number;
  taskBudgetMicros?: number;
  projectWip?: number;
  maxChildren?: number;
  childConcurrency?: number;
  priorityFloor?: number;
  conflictPolicy?: 'file-module' | 'serialize-project';
}
export type EffectiveAppsPolicy = {
  [K in AppsPolicyField]-?: { value: NonNullable<AppsPolicy[K]> | null; source: 'global' | 'project' | 'existing' };
};
const ranges = {
  monthlyBudgetMicros: 1_000_000_000_000_000,
  taskBudgetMicros: 1_000_000_000_000_000,
  projectWip: 1000,
  maxChildren: 100,
  childConcurrency: 100,
  priorityFloor: 4,
} as const;

export function parseAppsPolicy(value: unknown): AppsPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Policy must be an object.');
  const result: AppsPolicy = {};
  for (const [key, input] of Object.entries(value)) {
    if (!(appsPolicyFields as readonly string[]).includes(key)) throw new Error('Unsupported Apps policy field.');
    if (key === 'conflictPolicy') {
      if (input !== 'file-module' && input !== 'serialize-project') throw new Error('Invalid conflict policy.');
      result.conflictPolicy = input;
    } else {
      const field = key as keyof typeof ranges;
      if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 0 || input > ranges[field]) {
        throw new Error('Apps policy values must be bounded whole numbers.');
      }
      result[field] = input;
    }
  }
  return result;
}

export function resolveAppsPolicy(global: AppsPolicy = {}, project: AppsPolicy = {}): EffectiveAppsPolicy {
  const entries = appsPolicyFields.map(field => {
    const inherited = global[field];
    const override = project[field];
    const stricterProject = inherited === undefined || (override !== undefined && (
      field === 'conflictPolicy'
        ? override === 'serialize-project' && inherited !== 'serialize-project'
        : field === 'priorityFloor'
          ? (override as number) > (inherited as number)
          : (override as number) < (inherited as number)
    ));
    return [field, stricterProject && override !== undefined
      ? { value: override, source: 'project' }
      : inherited !== undefined ? { value: inherited, source: 'global' }
        : { value: null, source: 'existing' }];
  });
  return Object.fromEntries(entries) as EffectiveAppsPolicy;
}

export function applyAppsSchedulerPolicy(limits: SchedulerLimits, policies: ReadonlyMap<string, EffectiveAppsPolicy>): SchedulerLimits {
  const effective: SchedulerLimits = { ...limits, projectLimits: {...limits.projectLimits}, priorityFloors: {...limits.priorityFloors} };
  for (const [project, policy] of policies) {
    const legacy = limits.projectLimits[project] ?? limits.defaultProjectLimit;
    const cap = Math.min(legacy, policy.projectWip.value ?? legacy, policy.conflictPolicy.value === 'serialize-project' ? 1 : legacy);
    effective.projectLimits[project] = cap;
    if (policy.priorityFloor.value !== null) effective.priorityFloors![project] = policy.priorityFloor.value;
  }
  return effective;
}

export function checkAppsBudgetCaps(policy: EffectiveAppsPolicy, projectCommitted: number, taskCommitted: number, reservation: number) {
  const monthly = policy.monthlyBudgetMicros.value;
  if (monthly !== null && projectCommitted + reservation > monthly) {
    return { account:'project' as const, committed:projectCommitted + reservation, limit:monthly };
  }
  const task = policy.taskBudgetMicros.value;
  if (task !== null && taskCommitted + reservation > task) {
    return { account:'task' as const, committed:taskCommitted + reservation, limit:task };
  }
  return null;
}
