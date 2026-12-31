import type { Pool } from 'pg';
import type { RunIdentity, Step } from './contracts';
import { projectKeyFromJiraKey } from './auth';
import type { ControlScope, PausedChildStatus } from './emergency-controls';
import { emitTelemetry } from './telemetry';
import { pgStepControlsStore } from './step-controls-store';
import { pgEmergencyControlsStore } from './emergency-controls-store';

export interface EmergencyPauseCheckResult {
  paused: boolean;
  scope?: ControlScope;
  scopeKey?: string;
  actor?: string;
  reason?: string | null;
}

/** Part of the common Lead activity set so custom workers cannot omit admission. */
export function createWorkflowStepControlActivities(pool: Pool) {
  const stepControls = pgStepControlsStore(pool);
  return {
    async checkWorkflowStep(run: RunIdentity, stepNumber: number, step: Step, checkpoint: number) {
      const result = await stepControls.checkpoint(run, stepNumber, step, checkpoint);
      if (result.transition) emitTelemetry(result.reasons.length ? 'lead.step.held' : 'lead.step.released', {
        stepNumber, step, outcome: result.reasons.length ? 'pending' : 'success',
      });
      return result.reasons;
    },
    async abandonWorkflowStep(run: RunIdentity, stepNumber: number, step: Step, checkpoint: number) {
      if (await stepControls.abandon(run, checkpoint)) emitTelemetry('lead.step.abandoned', { stepNumber, step, outcome: 'cancelled' });
    },
  };
}

export function createEmergencyControlActivities(pool: Pool) {
  const store = pgEmergencyControlsStore(pool);
  return {
    async checkEmergencyPauseForRun(run: RunIdentity): Promise<EmergencyPauseCheckResult> {
      const projectKey = projectKeyFromJiraKey(run.jiraKey);
      const active = await store.isEmergencyPauseActiveForProject(projectKey);
      if (!active.paused || !active.hold) {
        return { paused: false };
      }
      return {
        paused: true,
        scope: active.hold.scope,
        scopeKey: active.hold.scopeKey,
        actor: active.hold.actor,
        reason: active.hold.reason,
      };
    },

    async recordRunSafeCheckpointPaused(input: {
      run: RunIdentity;
      checkpointStep: string;
      checkpointStepNumber: number;
      checkpointDetail: string;
      holdScope: ControlScope;
      holdScopeKey: string;
      actor: string;
      reason?: string | null;
    }): Promise<void> {
      await store.markRunReachedSafeCheckpoint({
        jiraKey: input.run.jiraKey,
        run: input.run.run,
        workflowId: input.run.workflowId,
        executionId: input.run.executionId,
        checkpointStep: input.checkpointStep,
        checkpointStepNumber: input.checkpointStepNumber,
        checkpointDetail: input.checkpointDetail,
        holdScope: input.holdScope,
        holdScopeKey: input.holdScopeKey,
        actor: input.actor,
        reason: input.reason ?? undefined,
      });
    },

    async recordChildSafeCheckpoint(input: {
      parentJiraKey: string;
      parentRun: number;
      childWorkflowId: string;
      subtaskId: string;
      status: PausedChildStatus;
      checkpointDetail?: string;
    }): Promise<void> {
      await store.recordChildPauseState(input);
    },
  };
}
