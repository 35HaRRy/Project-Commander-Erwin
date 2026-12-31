import { activityInfo } from '@temporalio/activity';
import type { Client } from '@temporalio/client';
import type { Pool } from 'pg';
import { pgCancellationStore } from './cancellation-store';
import { isProductionMode } from './deployment-security';
import { pgEmergencyControlsStore } from './emergency-controls-store';
import { loadSimulationPolicy } from './simulation-policy';
import { evidenceLink } from './slack-decision';
import { createStuckWorkSlackNotifier, pollTemporalStuckWork, type StuckWorkNotifier } from './stuck-work-monitor';
import { stuckWorkConfigFromEnv } from './stuck-work';
import { pgStuckWorkStore, pgStuckWorkWaitLookup } from './stuck-work-store';
import { evaluateSchedulerTasks, type SchedulerDispatcher } from './task-scheduler-api';
import { createTaskSchedulerDispatcher, createTaskSchedulerLeaseProbe } from './task-scheduler-dispatch';
import { pgTaskSchedulerStore } from './task-scheduler-store';
import { telemetryFromEnv, withActivityTelemetry, type TelemetryExporter } from './telemetry';

export function createBackgroundWorkActivities(options: {
  pool: Pool;
  temporal: Client;
  env: NodeJS.ProcessEnv;
  telemetry?: TelemetryExporter;
  log?: (event: Record<string, unknown>) => void;
}) {
  const { pool, temporal, env } = options;
  const telemetry = options.telemetry ?? telemetryFromEnv(env);
  const log = options.log ?? ((event) => console.info(JSON.stringify(event)));
  const taskSchedulerStore = pgTaskSchedulerStore(pool);
  const publicUrl = env.PC_ERWIN_PUBLIC_API_URL ? evidenceLink(env.PC_ERWIN_PUBLIC_API_URL, true) : undefined;
  if (env.PC_ERWIN_PUBLIC_API_URL && (!publicUrl || publicUrl.search || publicUrl.hash)) {
    throw new Error('PC_ERWIN_PUBLIC_API_URL must be an HTTPS or loopback HTTP URL without credentials, query or fragment.');
  }
  const cancellationStore = pgCancellationStore(pool);
  const dispatch = createTaskSchedulerDispatcher({
    temporal,
    cancellationStore,
    emergencyControlsStore: pgEmergencyControlsStore(pool),
    // The maintenance process must never enable simulation for production.
    allowSimulatedWrites: !isProductionMode(env) && loadSimulationPolicy(env).allowSimulatedWrites,
    supervisor: env.SLACK_SUPERVISOR_ID,
    decisionEvidenceBaseUrl: publicUrl?.href.replace(/\/+$/, ''),
  });
  const config = stuckWorkConfigFromEnv(env);
  const store = pgStuckWorkStore(pool);
  const lookupWaitKind = pgStuckWorkWaitLookup(pool);
  const supervisor = env.STUCK_WORK_SUPERVISOR_ID || env.SLACK_SUPERVISOR_ID;
  const notifier = env.N8N_DECISION_URL && env.N8N_DECISION_TOKEN
    ? createStuckWorkSlackNotifier({ url: env.N8N_DECISION_URL, token: env.N8N_DECISION_TOKEN }) : undefined;

  const instrumentedDispatch: SchedulerDispatcher = async (task) => {
    // The scheduler activity's workflow/execution identity is real, even
    // before a Lead exists. No synthetic Task ID or provider usage is emitted.
    const info = activityInfo();
    if (!info.workflowExecution) return dispatch(task);
    return withActivityTelemetry(telemetry, {
      jiraKey: task.jiraKey, run: task.run, projectKey: task.projectKey,
      workflowId: info.workflowExecution.workflowId, executionId: info.workflowExecution.runId,
      activity: 'taskScheduler.dispatch', activityId: info.activityId, attempt: info.attempt,
    }, () => dispatch(task));
  };
  return {
    async scanTaskScheduler() {
      const startedAt = Date.now();
      const info = activityInfo();
      const result = await evaluateSchedulerTasks(taskSchedulerStore, instrumentedDispatch, { leaseProbe: createTaskSchedulerLeaseProbe({ temporal, cancellationStore }) });
      const summary = { started: result.started.length, dispatchErrors: result.dispatchErrors.length };
      log({ event: 'background.scheduler.completed', ...summary, durationMs: Date.now() - startedAt,
        workflowId: info.workflowExecution?.workflowId, executionId: info.workflowExecution?.runId,
        activityId: info.activityId, attempt: info.attempt });
      return summary;
    },
    async scanStuckWork() {
      const startedAt = Date.now();
      const info = activityInfo();
      const observedNotifier: StuckWorkNotifier | undefined = notifier ? {
        notifyStuckWork: input => withActivityTelemetry(telemetry, {
          jiraKey: input.incident.jiraKey, run: input.incident.run,
          projectKey: input.incident.jiraKey.split('-')[0],
          workflowId: input.incident.workflowId, executionId: input.incident.executionId,
          activity: 'stuckWork.notification', activityId: input.incident.activityId, attempt: info.attempt,
        }, () => notifier.notifyStuckWork(input)),
      } : undefined;
      const summary = await pollTemporalStuckWork({
        temporal, store, config, lookupWaitKind, supervisor, notifier: observedNotifier,
        evaluate: (observation, work) => withActivityTelemetry(telemetry, {
          jiraKey: observation.jiraKey, run: observation.run,
          projectKey: observation.jiraKey.split('-')[0],
          workflowId: observation.workflowId, executionId: observation.executionId,
          activity: 'stuckWork.evaluate', activityId: observation.activityId, attempt: info.attempt,
        }, work),
        onError: () => log({ event: 'background.stuck-work.evaluation-failed', attempt: info.attempt,
          workflowId: info.workflowExecution?.workflowId, executionId: info.workflowExecution?.runId }),
      });
      log({ event: 'background.stuck-work.completed', ...summary, durationMs: Date.now() - startedAt,
        workflowId: info.workflowExecution?.workflowId, executionId: info.workflowExecution?.runId,
        activityId: info.activityId, attempt: info.attempt });
      return summary;
    },
  };
}
