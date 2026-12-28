import type { Pool } from 'pg';
import type { AgentProvider } from './acp-validation.js';
import type { RunIdentity, RunKey } from './contracts';
import {
  assertExecutableSubtaskGraph,
  assertPlanUsesStandards,
  assertPlannerWriteScope,
  plannerWriteScope,
  taskPlanSha256,
  validatePlannerOutput,
  type TaskPlan,
} from './planner';
import type { PlanningStandards } from './readiness';

export interface PlanClarityRecord {
  status: 'complete' | 'missing-information';
  action: 'grill' | 'start-as-is' | null;
  answer: string | null;
}

export interface SaveTaskPlanInput {
  plan: unknown;
  plannerAgent: AgentProvider;
  plannerMode: 'acp' | 'simulated';
  appliedStandards: PlanningStandards;
  clarity: PlanClarityRecord;
}

export interface TaskPlanRecord extends SaveTaskPlanInput {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  plan: TaskPlan;
  planSha256: string;
  writeScope: string[];
  createdAt: string;
}

export interface SaveTaskPlanOptions {
  overwrite?: boolean;
}

export interface TaskPlanStore {
  savePlan(run: RunIdentity, input: SaveTaskPlanInput, options?: SaveTaskPlanOptions): Promise<TaskPlanRecord>;
  readPlan(run: RunKey): Promise<TaskPlanRecord | null>;
}

function normalizeInput(run: RunIdentity, input: SaveTaskPlanInput): TaskPlanRecord {
  const plan = assertPlanUsesStandards(validatePlannerOutput(input.plan), input.appliedStandards);
  assertExecutableSubtaskGraph(plan.subtasks);
  return {
    ...input,
    plan,
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: run.workflowId,
    executionId: run.executionId,
    planSha256: taskPlanSha256(plan),
    writeScope: assertPlannerWriteScope(plannerWriteScope(run.jiraKey), run.jiraKey),
    createdAt: new Date().toISOString(),
  };
}

interface PlanRow {
  workflowId: string;
  executionId: string;
  plannerAgent: AgentProvider;
  plannerMode: 'acp' | 'simulated';
  planSha256: string;
  plan: unknown;
  appliedStandards: PlanningStandards;
  clarity: PlanClarityRecord;
  writeScope: string[];
  createdAt: Date | string;
}

function rowToRecord(row: PlanRow, run: RunKey): TaskPlanRecord {
  return {
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: row.workflowId,
    executionId: row.executionId,
    plannerAgent: row.plannerAgent,
    plannerMode: row.plannerMode,
    planSha256: row.planSha256,
    plan: validatePlannerOutput(row.plan),
    appliedStandards: row.appliedStandards,
    clarity: row.clarity,
    writeScope: row.writeScope,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
  };
}

export function pgTaskPlanStore(pool: Pool): TaskPlanStore {
  async function readPlan(run: RunKey): Promise<TaskPlanRecord | null> {
    const { rows } = await pool.query<PlanRow>(
      `SELECT workflow_id AS "workflowId", execution_id AS "executionId",
              planner_agent AS "plannerAgent", planner_mode AS "plannerMode",
              plan_sha256 AS "planSha256", plan, applied_standards AS "appliedStandards",
              clarity, write_scope AS "writeScope", created_at AS "createdAt"
       FROM task_plans WHERE jira_key = $1 AND run = $2`,
      [run.jiraKey, run.run],
    );
    return rows[0] ? rowToRecord(rows[0], run) : null;
  }
  return {
    async savePlan(run, input, options) {
      const record = normalizeInput(run, input);
      const conflictClause = options?.overwrite
        ? `ON CONFLICT (jira_key, run) DO UPDATE SET
             workflow_id = EXCLUDED.workflow_id,
             execution_id = EXCLUDED.execution_id,
             planner_agent = EXCLUDED.planner_agent,
             planner_mode = EXCLUDED.planner_mode,
             plan_sha256 = EXCLUDED.plan_sha256,
             plan = EXCLUDED.plan,
             applied_standards = EXCLUDED.applied_standards,
             clarity = EXCLUDED.clarity,
             write_scope = EXCLUDED.write_scope,
             created_at = EXCLUDED.created_at`
        : 'ON CONFLICT (jira_key, run) DO NOTHING';
      await pool.query(
        `INSERT INTO task_plans
          (jira_key, run, workflow_id, execution_id, planner_agent, planner_mode,
           plan_sha256, plan, applied_standards, clarity, write_scope, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,clock_timestamp())
         ${conflictClause}`,
        [run.jiraKey, run.run, run.workflowId, run.executionId, input.plannerAgent, input.plannerMode,
          record.planSha256, JSON.stringify(record.plan), JSON.stringify(input.appliedStandards),
          JSON.stringify(input.clarity), JSON.stringify(record.writeScope)],
      );
      const stored = await readPlan(run);
      if (!stored) throw new Error(`Failed to read stored Task plan for ${run.jiraKey} Run ${run.run}`);
      return stored;
    },
    readPlan,
  };
}

export function inMemoryTaskPlanStore(): TaskPlanStore {
  const records = new Map<string, TaskPlanRecord>();
  return {
    async savePlan(run, input, options) {
      const key = `${run.jiraKey}/${run.run}`;
      if (options?.overwrite || !records.has(key)) records.set(key, structuredClone(normalizeInput(run, input)));
      const stored = records.get(key);
      if (!stored) throw new Error(`Failed to store Task plan for ${run.jiraKey} Run ${run.run}`);
      return structuredClone(stored);
    },
    async readPlan(run) {
      const record = records.get(`${run.jiraKey}/${run.run}`);
      return record ? structuredClone(record) : null;
    },
  };
}
