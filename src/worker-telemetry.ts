import { activityInfo } from '@temporalio/activity';
import { projectKeyFromRun } from './project-delivery.js';
import { withActivityTelemetry, type RunTelemetryContext, type TelemetryExporter } from './telemetry.js';

const numberedActivities = new Set([
  'checkWorkflowStep', 'abandonWorkflowStep', 'recordUnstartedStepFailure', 'cleanupCancelledRun', 'evaluateClarity', 'finishClarity', 'failClarity',
  'produceTaskPlan', 'failTaskPlan', 'finishTaskPlan', 'implementNativeChange', 'failNativeImplementation',
  'reserveStepBudget', 'settleStepBudget', 'correctHumanRejectedNativeChange', 'recordTaskBudgetDecision', 'startSimulatedDecision', 'finishSimulatedDecision',
  'simulateStep', 'reviewNativeChange', 'writeAcceptanceTests', 'verifyNativeChange',
  'prepareNativePrApproval', 'finishNativePrApproval', 'validateNativePrApproval',
  'mergeNativeApprovedPr', 'completePostMerge', 'closeMergedRun', 'deployConfirmedMerge',
]);

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Wrap only Run-scoped server activities; never serialize activity arguments or results. */
export function withWorkerTelemetry<T extends Record<string, unknown>>(activities: T, exporter: TelemetryExporter, readInfo: () => Pick<ReturnType<typeof activityInfo>, 'activityId' | 'attempt'> = activityInfo, resolveTaskId?: (reference: string) => Promise<string | undefined>): T {
  if (!exporter.enabled) return activities;
  const wrapped = Object.fromEntries(Object.entries(activities).map(([name, fn]) => {
    if (typeof fn !== 'function') return [name, fn];
    return [name, async (...args: unknown[]) => {
      const work = async () => Reflect.apply(fn, activities, args) as unknown;
      const first = object(args[0]);
      const run = object(first?.run) ?? first;
      if (!run || typeof run.jiraKey !== 'string' || typeof run.run !== 'number'
        || typeof run.workflowId !== 'string' || typeof run.executionId !== 'string') return work();
      let info: ReturnType<typeof readInfo>;
      try { info = readInfo(); } catch { return work(); }
      let projectKey: string | undefined;
      try { projectKey = projectKeyFromRun(run.jiraKey); } catch { /* No explicit Project identity for this legacy Run. */ }
      let taskId: string | undefined;
      try { taskId = await resolveTaskId?.(run.jiraKey); } catch { /* Optional correlation must not interrupt execution. */ }
      const fields: RunTelemetryContext = {
        jiraKey: run.jiraKey, run: run.run, workflowId: run.workflowId, executionId: run.executionId,
        projectKey, taskId, activity: name, activityId: info.activityId, attempt: info.attempt,
        stepNumber: name === 'correctMergeQueueConflict' ? 9 : numberedActivities.has(name) && typeof args[1] === 'number' && Number.isInteger(args[1]) && args[1] >= 1 && args[1] <= 11
          ? args[1] : undefined,
      };
      return withActivityTelemetry(exporter, fields, work);
    }];
  }));
  return wrapped as T;
}
