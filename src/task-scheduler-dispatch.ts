import {
  Client, WorkflowExecutionAlreadyStartedError, WorkflowIdReusePolicy, WorkflowNotFoundError,
} from '@temporalio/client';
import { taskQueue, workflowIdFor, type RunKey, type Simulation } from './contracts';
import type { pgCancellationStore } from './cancellation-store';
import type { EmergencyControlsStore } from './emergency-controls-store';
import type { SchedulerDispatcher, SchedulerExecutionProbe, SchedulerLeaseProbe } from './task-scheduler-api';
import { isJiraDispatchPayload, SchedulerPermanentDispatchError, SchedulerUncertainDispatchError, type SchedulerTask } from './task-scheduler';
import { SIMULATED_WRITES_DISABLED_MESSAGE } from './simulation-policy';
import type { JiraLeadInput, jiraLead, lead } from './workflows';

export interface TaskSchedulerDispatcherOptions {
  temporal: Client;
  cancellationStore: ReturnType<typeof pgCancellationStore>;
  allowSimulatedWrites?: boolean;
  emergencyControlsStore?: EmergencyControlsStore;
  supervisor?: string;
  decisionEvidenceBaseUrl?: string;
}

type ScheduledDispatch =
  | { type: 'simulated'; input: Record<string, unknown> }
  | { type: 'jira'; input: RunKey };

export function scheduledWorkflowIdFor(task: Pick<SchedulerTask, 'jiraKey' | 'run' | 'payload'>): string {
  return isJiraDispatchPayload(task.payload)
    ? `jira-lead/${task.jiraKey}/${task.run}`
    : workflowIdFor(task);
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function runKey(value: unknown, name: string): RunKey {
  if (!object(value) || typeof value.jiraKey !== 'string' || typeof value.run !== 'number') {
    throw new SchedulerPermanentDispatchError(`Scheduled dispatch ${name} requires jiraKey and run`);
  }
  return { jiraKey: value.jiraKey, run: value.run };
}

function dispatchFor(task: SchedulerTask): ScheduledDispatch {
  const dispatch = task.payload.dispatch;
  if (!object(dispatch) || (dispatch.type !== 'simulated' && dispatch.type !== 'jira')) {
    throw new SchedulerPermanentDispatchError('Scheduled Task payload requires dispatch.type simulated or jira');
  }
  const input = dispatch.input;
  const key = runKey(input, 'input');
  if (key.jiraKey !== task.jiraKey || key.run !== task.run) {
    throw new SchedulerPermanentDispatchError('Scheduled dispatch input must match the queued Task Run');
  }
  if (dispatch.type === 'jira') {
    return { type: 'jira', input: key };
  }
  if (!object(input)) throw new SchedulerPermanentDispatchError('Simulated scheduled dispatch requires an input object');
  return { type: 'simulated', input };
}

async function cancellationRace(
  cancellationStore: TaskSchedulerDispatcherOptions['cancellationStore'],
  key: RunKey,
  executionId: string,
  cancel: () => Promise<unknown>,
): Promise<void> {
  const racingCancellation = await cancellationStore.readCancellation(key);
  if (!racingCancellation) return;
  await cancellationStore.attachCancellationExecution(key, executionId);
  try {
    await cancel();
  } catch (error) {
    if (!(error instanceof WorkflowNotFoundError)) throw error;
  }
}

export function createTaskSchedulerExecutionProbe(
  options: Pick<TaskSchedulerDispatcherOptions, 'temporal'>,
): SchedulerExecutionProbe {
  return async (task) => {
    try {
      const workflowId = scheduledWorkflowIdFor(task);
      const handle = task.executionId
        ? options.temporal.workflow.getHandle(workflowId, task.executionId)
        : options.temporal.workflow.getHandle(workflowId);
      const description = await handle.describe();
      return description.status.name === 'RUNNING' || description.status.name === 'PAUSED' ? 'active' : 'terminal';
    } catch (error) {
      if (error instanceof WorkflowNotFoundError) return 'missing';
      throw error;
    }
  };
}

/** The latest execution can belong to a previously rejected or reopened Run.
 * Never adopt it unless the memo binds it to the expired dispatch lease. */
export function createTaskSchedulerLeaseProbe(
  options: Pick<TaskSchedulerDispatcherOptions, 'temporal' | 'cancellationStore'>,
): SchedulerLeaseProbe {
  return async task => {
    if (!task.leaseToken) return null;
    const pendingCancellation = async () => {
      const record = await options.cancellationStore.readCancellation(task);
      return record && !record.cleanupCompletedAt && !record.recoveredAt;
    };
    // The Lead may have marked itself running before the dispatcher lost its
    // start acknowledgement. Retry incomplete cancellations for that same
    // execution as well; do not probe all ordinary running Leads.
    if (task.status === 'running' && !await pendingCancellation()) return null;
    const workflowId = scheduledWorkflowIdFor(task);
    let description;
    try {
      description = await options.temporal.workflow.getHandle(workflowId, task.executionId ?? undefined).describe();
    } catch (error) {
      if (error instanceof WorkflowNotFoundError) return null;
      throw error;
    }
    if (description.memo?.schedulerLeaseToken !== task.leaseToken
      || (task.executionId && task.executionId !== description.runId)) return null;
    const name = description.status.name;
    if (['UNSPECIFIED', 'UNKNOWN', 'CONTINUED_AS_NEW'].includes(name)) throw new SchedulerUncertainDispatchError();
    const state = name === 'RUNNING' || name === 'PAUSED' ? 'active'
      : name === 'COMPLETED' ? 'completed'
        : name === 'CANCELLED' || name === 'TERMINATED' ? 'cancelled' : 'failed';
    if (state === 'active' && await pendingCancellation()) {
      // A kill switch may have found the persisted dispatch intent before
      // Temporal could describe the accepted execution. Bind the cancellation
      // to the verified run ID and retry delivery before adoption. Failure
      // must not be mistaken for a missing workflow or expired lease.
      try {
        await options.cancellationStore.attachCancellationExecution(task, description.runId);
        await options.temporal.workflow.getHandle(workflowId, description.runId).cancel();
      } catch {
        throw new SchedulerUncertainDispatchError();
      }
    }
    return { executionId: description.runId, state, startedAt: description.startTime };
  };
}

async function describeAccepted(handle: ReturnType<Client['workflow']['getHandle']>) {
  try { return await handle.describe(); }
  catch { throw new SchedulerUncertainDispatchError(); }
}

export function createTaskSchedulerDispatcher(options: TaskSchedulerDispatcherOptions): SchedulerDispatcher {
  const allowSimulatedWrites = options.allowSimulatedWrites ?? false;
  return async (task) => {
    const dispatch = dispatchFor(task);
    if (!allowSimulatedWrites && dispatch.type === 'simulated') {
      throw new Error(SIMULATED_WRITES_DISABLED_MESSAGE);
    }
    if (await options.cancellationStore.readCancellation(task)) {
      throw new Error('Scheduled Task already has a cancellation record');
    }
    if (await options.cancellationStore.unrecoveredKillSwitchForTask(task.jiraKey)) {
      throw new Error('Scheduled Task requires deliberate per-Task recovery before dispatch');
    }
    if (options.emergencyControlsStore) {
      const effective = await options.emergencyControlsStore.effectiveControlForProject(task.projectKey);
      if (!effective.intakeOpen) {
        throw new Error(`Scheduled Task queued while hold is active: ${effective.visibleReason ?? effective.displayState}`);
      }
    }

    if (dispatch.type === 'jira') {
      const jiraInput: JiraLeadInput = {
        jiraKey: task.jiraKey,
        run: task.run,
        schedulerCapacity: {
          leaseToken: task.leaseToken ?? '',
          ...(task.plannedFiles.length ? { plannedFiles: [...task.plannedFiles] } : {}),
        },
      };
      const workflowId = `jira-lead/${task.jiraKey}/${task.run}`;
      await options.cancellationStore.registerLeadDispatch({ jiraKey: task.jiraKey, run: task.run, workflowId });
      let executionId: string;
      let handle;
      try {
        handle = await options.temporal.workflow.start<typeof jiraLead>('jiraLead', {
          args: options.supervisor || options.decisionEvidenceBaseUrl
            ? [jiraInput, options.supervisor, options.decisionEvidenceBaseUrl]
            : [jiraInput],
          taskQueue,
          workflowId,
          workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
          memo: { schedulerLeaseToken: task.leaseToken ?? '' },
        });
        executionId = handle.firstExecutionRunId;
      } catch (error) {
        if (!(error instanceof WorkflowExecutionAlreadyStartedError)) {
          // A failed acknowledgement is not proof that Temporal rejected start.
          // Keep the dispatch intent and original lease for a later exact probe.
          throw new SchedulerUncertainDispatchError();
        }
        handle = options.temporal.workflow.getHandle(workflowId);
        const description = await describeAccepted(handle);
        const existingLeaseToken = typeof description.memo?.schedulerLeaseToken === 'string'
          ? description.memo.schedulerLeaseToken
          : '';
        if (existingLeaseToken !== task.leaseToken) {
          if (existingLeaseToken) {
            throw new Error('Previous scheduled Jira Lead execution is still closing');
          }
          throw new SchedulerPermanentDispatchError('A Jira Lead already exists for this Run without the current scheduler lease');
        }
        if (description.status.name !== 'RUNNING' && description.status.name !== 'PAUSED') {
          throw new SchedulerPermanentDispatchError('A Jira Lead already exists for this Run but is no longer active');
        }
        executionId = description.runId;
      }
      try { await cancellationRace(options.cancellationStore, jiraInput, executionId, () => handle.cancel()); }
      catch { throw new SchedulerUncertainDispatchError(); }
      return { executionId };
    }

    const input = {
      ...dispatch.input,
      jiraKey: task.jiraKey,
      run: task.run,
      schedulerCapacity: { leaseToken: task.leaseToken ?? '', plannedFiles: [...task.plannedFiles] },
    } as Simulation;
    const supervisor = input.supervisor ?? options.supervisor;
    const workflowId = workflowIdFor(input);
    await options.cancellationStore.registerLeadDispatch({ jiraKey: input.jiraKey, run: input.run, workflowId });
    let executionId: string;
    let handle;
    try {
      handle = await options.temporal.workflow.start<typeof lead>('lead', {
        args: supervisor ? [input, supervisor, options.decisionEvidenceBaseUrl] : [input],
        taskQueue,
        workflowId,
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
        memo: { schedulerLeaseToken: task.leaseToken ?? '' },
      });
      executionId = handle.firstExecutionRunId;
    } catch (error) {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) {
        throw new SchedulerUncertainDispatchError();
      }
      handle = options.temporal.workflow.getHandle(workflowId);
      const description = await describeAccepted(handle);
      if (description.memo?.schedulerLeaseToken !== task.leaseToken) {
        throw new SchedulerPermanentDispatchError('A Lead already exists for this Run without the current scheduler lease');
      }
      if (description.status.name !== 'RUNNING' && description.status.name !== 'PAUSED') {
        throw new SchedulerPermanentDispatchError('A Lead already exists for this Run but is no longer active');
      }
      executionId = description.runId;
    }
    try { await cancellationRace(options.cancellationStore, input, executionId, () => handle.cancel()); }
    catch { throw new SchedulerUncertainDispatchError(); }
    return { executionId };
  };
}
