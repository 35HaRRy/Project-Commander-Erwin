import type { Pool } from 'pg';
import type { RunIdentity } from './contracts';
import { projectKeyFromJiraKey } from './auth';
import type { ControlScope, PausedChildStatus } from './emergency-controls';
import { pgEmergencyControlsStore } from './emergency-controls-store';

export interface EmergencyPauseCheckResult {
  paused: boolean;
  scope?: ControlScope;
  scopeKey?: string;
  actor?: string;
  reason?: string | null;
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
