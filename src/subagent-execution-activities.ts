import { ApplicationFailure, Context } from '@temporalio/activity';
import type { Pool } from 'pg';
import type { RunIdentity, RunKey } from './contracts';
import { recordOutcome, recordStart, recordUnstartedFailure } from './events';
import type { SubagentExecutionSchedule, SubagentPlanSubtask, SubagentScheduleItem } from './subagent-execution';
import { AppsChildCapError, buildSubagentExecutionSchedule, subagentActivityMaximumAttempts } from './subagent-execution';
import type { SubagentExecutionStore } from './subagent-execution-store';
import { pgSubagentExecutionStore } from './subagent-execution-store';

export interface SubagentProducedPlanInput {
  record: {
    plan: {
      subtasks: SubagentPlanSubtask[];
    };
  };
  reassessment: {
    mode: string;
    reasons: string[];
  };
}

export interface SubagentChildIdentity {
  workflowId: string;
  executionId: string;
}

export interface SubagentTimelineHooks {
  recordImplementStarted(run: RunIdentity, index: number): Promise<void>;
  recordImplementFailedBeforeStart?(run: RunIdentity, index: number, detail: string): Promise<void>;
  recordImplementOutcome(run: RunIdentity, index: number, outcome: 'succeeded' | 'failed', detail: string): Promise<void>;
}

function boundedEvidenceDetail(detail: string): string {
  if (detail.length <= 2000) return detail;
  return `${detail.slice(0, 1950)}… [truncated]`;
}

function activityAttempt(): number {
  try {
    return Context.current().info.attempt;
  } catch {
    return 1;
  }
}

function assertScheduleInput(produced: SubagentProducedPlanInput, parentBudgetMicros: number): void {
  if (produced.reassessment.mode !== 'subagent-driven') {
    throw ApplicationFailure.nonRetryable('Subagent execution requires subagent-driven reassessment', 'SubagentModeMismatch');
  }
  if (!Array.isArray(produced.record.plan.subtasks) || !produced.record.plan.subtasks.length) {
    throw ApplicationFailure.nonRetryable('Subagent execution requires a nonempty approved plan', 'SubagentPlanMissing');
  }
  if (!Number.isSafeInteger(parentBudgetMicros) || parentBudgetMicros < 1) {
    throw ApplicationFailure.nonRetryable('Subagent execution requires the parent implement-step budget reservation', 'ParentBudgetMissing');
  }
}

export function createSubagentExecutionActivityLogic(
  store: SubagentExecutionStore,
  hooks: SubagentTimelineHooks,
) {
  return {
    async prepareSubagentExecution(
      run: RunIdentity,
      index: number,
      produced: SubagentProducedPlanInput,
      parentBudgetMicros: number,
      requiresReview: boolean,
      overwrite = false,
      generation?: number,
    ) {
      assertScheduleInput(produced, parentBudgetMicros);
      const schedule = buildSubagentExecutionSchedule(
        produced.record.plan.subtasks,
        parentBudgetMicros,
        requiresReview,
      );
      const startOptions = overwrite || generation !== undefined
        ? { overwrite, generation }
        : undefined;
      const record = await store.startRun(
        run,
        {
          mode: 'subagent-driven',
          reasons: produced.reassessment.reasons,
          schedule,
        },
        startOptions,
      ).catch(async (error: unknown) => {
        if (!(error instanceof AppsChildCapError)) throw error;
        await hooks.recordImplementFailedBeforeStart?.(run, index, error.message);
        throw ApplicationFailure.nonRetryable(error.message, 'AppsChildCapExceeded');
      });
      await hooks.recordImplementStarted(run, index);
      return record;
    },

    async executeSubagentChild(
      run: RunKey,
      item: SubagentScheduleItem,
      child: SubagentChildIdentity,
      transientFailureOnce = false,
      attempt?: number,
    ) {
      const existing = await store.readChild(run, item.id);
      if (existing?.actualCostMicros !== null && existing?.actualCostMicros !== undefined && existing.status !== 'failed') {
        return {
          status: 'implemented' as const,
          detail: `Subtask '${item.id}' already has implementation evidence`,
          attemptCount: existing.attemptCount,
        };
      }
      const attemptCount = attempt ?? activityAttempt();
      await store.markChildStarted(run, item.id, child, attemptCount);
      if (transientFailureOnce && attemptCount === 1) {
        throw new Error(`Simulated transient failure in subagent child '${item.id}'`);
      }
      try {
        const finished = await store.finishChildImplementation(run, item.id, {
          status: 'implemented',
          actualCostMicros: item.estimatedCostMicros,
          detail: `Simulated Stage 1 implementation evidence recorded for subtask '${item.id}' within its declared write scope`,
        });
        return {
          status: 'implemented' as const,
          detail: finished.detail ?? `Subtask '${item.id}' implemented`,
          attemptCount: finished.attemptCount,
        };
      } catch (error) {
        if (attemptCount >= subagentActivityMaximumAttempts) {
          await store.finishChildImplementation(run, item.id, {
            status: 'failed',
            actualCostMicros: item.estimatedCostMicros,
            detail: boundedEvidenceDetail(`Subagent child '${item.id}' failed after ${attemptCount} attempts: ${error instanceof Error ? error.message : String(error)}`),
          }).catch(() => undefined);
        }
        throw error;
      }
    },

    async reviewSubagentChild(run: RunKey, item: SubagentScheduleItem) {
      const child = await store.readChild(run, item.id);
      if (!child) throw ApplicationFailure.nonRetryable(`Subagent child '${item.id}' has no implementation evidence`, 'SubagentChildEvidenceMissing');
      if (!item.requiresReview) throw ApplicationFailure.nonRetryable(`Subagent child '${item.id}' does not require review`, 'SubagentReviewNotRequired');
      if (child.reviewStatus === 'approved' || child.reviewStatus === 'rejected') {
        return { status: child.reviewStatus, detail: child.detail ?? `Subtask '${item.id}' review already ${child.reviewStatus}` };
      }
      if (child.status !== 'implemented') {
        throw ApplicationFailure.nonRetryable(`Subagent child '${item.id}' must be implemented before review`, 'SubagentReviewOrderInvalid');
      }
      const reviewed = await store.finishChildReview(run, item.id, {
        status: 'approved',
        detail: boundedEvidenceDetail(`Simulated independent subtask review approved '${item.id}' for write scope [${item.writeKeys.join(', ')}]`),
      });
      return { status: 'approved' as const, detail: reviewed.detail ?? `Subtask '${item.id}' review approved` };
    },

    async finishSubagentExecution(run: RunIdentity, index: number, failureDetail?: string) {
      const record = await store.readRun(run);
      if (!record) throw ApplicationFailure.nonRetryable('Subagent execution evidence is missing', 'SubagentExecutionEvidenceMissing');
      const allSucceeded = record.children.every((child) => child.status === 'succeeded');
      const detail = boundedEvidenceDetail(failureDetail
        ?? (allSucceeded
          ? `Subagent-driven execution completed ${record.children.length} child workflow(s); allocated ${record.totalEstimatedCostMicros} of ${record.parentBudgetMicros} reserved parent-budget micros`
          : `Subagent-driven execution failed because not every child succeeded: ${record.children.filter((child) => child.status !== 'succeeded').map((child) => child.subtaskId).join(', ')}`));
      const status = !failureDetail && allSucceeded ? 'succeeded' as const : 'failed' as const;
      const finished = await store.finishRun(run, status, detail);
      await hooks.recordImplementOutcome(run, index, status === 'succeeded' ? 'succeeded' : 'failed', detail);
      return finished;
    },
  };
}

export function createSubagentExecutionActivities(pool: Pool, store: SubagentExecutionStore = pgSubagentExecutionStore(pool)) {
  return createSubagentExecutionActivityLogic(store, {
    async recordImplementStarted(run, index) {
      await recordStart(pool, run, index, 'implement', true);
    },
    async recordImplementFailedBeforeStart(run, index, detail) {
      await recordUnstartedFailure(pool, run, index, 'implement', detail);
    },
    async recordImplementOutcome(run, index, outcome, detail) {
      await recordOutcome(pool, run, index, outcome, detail, true);
    },
  });
}

export type SubagentExecutionActivities = ReturnType<typeof createSubagentExecutionActivities>;
export type { SubagentExecutionSchedule };
