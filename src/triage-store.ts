import type { Pool } from 'pg';
import type { RunIdentity, RunKey } from './contracts';
import {
  nativePlanExpandsRiskScope,
  reassessExecutionMode,
  TriageRoutingError,
  triageTask,
  type ExecutionModeDecision,
  type PlanInput,
  type TriageOutcome,
  type TriageTaskInput,
} from './triage';
import {
  pinStage1Bundle,
  type PinnedStage1Bundle,
  type Stage1Bundle,
  type Stage1Versions,
} from './triage-rules';

export type TriageDecisionPoint = 'triage' | 'execution-mode-reassessment';

export interface TriageDecisionRecord {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  decisionPoint: TriageDecisionPoint;
  versions: Stage1Versions;
  bundleSha256: string;
  inputs: unknown;
  outcome: unknown;
  decidedAt: string;
}

export interface StoredPin extends PinnedStage1Bundle {
  workflowId: string;
  executionId: string;
  pinnedAt: string;
}

export interface RunTriageView {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  pinned: PinnedStage1Bundle & { pinnedAt: string };
  decisions: TriageDecisionRecord[];
}

export interface TriageStore {
  pinBundle(run: RunIdentity, pinned: PinnedStage1Bundle): Promise<PinnedStage1Bundle>;
  getPinnedBundle(run: RunKey): Promise<StoredPin | null>;
  recordDecision(
    run: RunIdentity,
    decisionPoint: TriageDecisionPoint,
    pinned: PinnedStage1Bundle,
    inputs: unknown,
    outcome: unknown,
  ): Promise<void>;
  readRunTriage(run: RunKey): Promise<RunTriageView | null>;
}

interface PinRow {
  workflowId: string;
  executionId: string;
  rulesVersion: string;
  skillsVersion: string;
  promptsVersion: string;
  routingVersion: string;
  bundleSha256: string;
  pinnedBundle: Stage1Bundle;
  pinnedAt: Date | string;
}

interface DecisionRow {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  decisionPoint: TriageDecisionPoint;
  rulesVersion: string;
  skillsVersion: string;
  promptsVersion: string;
  routingVersion: string;
  bundleSha256: string;
  inputs: unknown;
  outcome: unknown;
  decidedAt: Date | string;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function rowToStoredPin(row: PinRow): StoredPin {
  return {
    workflowId: row.workflowId,
    executionId: row.executionId,
    pinnedAt: toIso(row.pinnedAt),
    versions: {
      rules: row.rulesVersion,
      skills: row.skillsVersion,
      prompts: row.promptsVersion,
      routing: row.routingVersion,
    },
    bundleSha256: row.bundleSha256,
    bundle: row.pinnedBundle,
  };
}

export function pgTriageStore(pool: Pool): TriageStore {
  async function getPinnedBundle(run: RunKey): Promise<StoredPin | null> {
    const { rows } = await pool.query<PinRow>(
      `SELECT workflow_id AS "workflowId", execution_id AS "executionId",
              rules_version AS "rulesVersion", skills_version AS "skillsVersion",
              prompts_version AS "promptsVersion", routing_version AS "routingVersion",
              bundle_sha256 AS "bundleSha256", pinned_bundle AS "pinnedBundle",
              pinned_at AS "pinnedAt"
       FROM run_pinned_versions
       WHERE jira_key = $1 AND run = $2`,
      [run.jiraKey, run.run],
    );
    return rows[0] ? rowToStoredPin(rows[0]) : null;
  }

  return {
    async pinBundle(run, pinned) {
      await pool.query(
        `INSERT INTO run_pinned_versions
           (jira_key, run, workflow_id, execution_id, rules_version, skills_version,
            prompts_version, routing_version, bundle_sha256, pinned_bundle, pinned_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, clock_timestamp())
         ON CONFLICT (jira_key, run) DO NOTHING`,
        [
          run.jiraKey,
          run.run,
          run.workflowId,
          run.executionId,
          pinned.versions.rules,
          pinned.versions.skills,
          pinned.versions.prompts,
          pinned.versions.routing,
          pinned.bundleSha256,
          JSON.stringify(pinned.bundle),
        ],
      );
      const stored = await getPinnedBundle(run);
      if (!stored) throw new Error(`Failed to read pinned Stage 1 bundle for ${run.jiraKey} Run ${run.run}`);
      return { versions: stored.versions, bundleSha256: stored.bundleSha256, bundle: stored.bundle };
    },
    getPinnedBundle,
    async recordDecision(run, decisionPoint, pinned, inputs, outcome) {
      await pool.query(
        `INSERT INTO triage_decisions
           (jira_key, run, workflow_id, execution_id, decision_point, rules_version, skills_version,
            prompts_version, routing_version, bundle_sha256, inputs, outcome, decided_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, clock_timestamp())
         ON CONFLICT (jira_key, run, decision_point) DO NOTHING`,
        [
          run.jiraKey,
          run.run,
          run.workflowId,
          run.executionId,
          decisionPoint,
          pinned.versions.rules,
          pinned.versions.skills,
          pinned.versions.prompts,
          pinned.versions.routing,
          pinned.bundleSha256,
          JSON.stringify(inputs),
          JSON.stringify(outcome),
        ],
      );
    },
    async readRunTriage(run) {
      const stored = await getPinnedBundle(run);
      if (!stored) return null;
      const { rows } = await pool.query<DecisionRow>(
        `SELECT jira_key AS "jiraKey", run, workflow_id AS "workflowId", execution_id AS "executionId",
                decision_point AS "decisionPoint", rules_version AS "rulesVersion",
                skills_version AS "skillsVersion", prompts_version AS "promptsVersion",
                routing_version AS "routingVersion", bundle_sha256 AS "bundleSha256",
                inputs, outcome, decided_at AS "decidedAt"
         FROM triage_decisions
         WHERE jira_key = $1 AND run = $2
         ORDER BY (decision_point = 'triage') DESC, decided_at ASC`,
        [run.jiraKey, run.run],
      );
      return {
        jiraKey: run.jiraKey,
        run: run.run,
        workflowId: stored.workflowId,
        executionId: stored.executionId,
        pinned: {
          versions: stored.versions,
          bundleSha256: stored.bundleSha256,
          bundle: stored.bundle,
          pinnedAt: stored.pinnedAt,
        },
        decisions: rows.map((row) => ({
          jiraKey: row.jiraKey,
          run: row.run,
          workflowId: row.workflowId,
          executionId: row.executionId,
          decisionPoint: row.decisionPoint,
          versions: {
            rules: row.rulesVersion,
            skills: row.skillsVersion,
            prompts: row.promptsVersion,
            routing: row.routingVersion,
          },
          bundleSha256: row.bundleSha256,
          inputs: row.inputs,
          outcome: row.outcome,
          decidedAt: toIso(row.decidedAt),
        })),
      };
    },
  };
}

export function inMemoryTriageStore(): TriageStore {
  const pins = new Map<string, StoredPin>();
  const decisions = new Map<string, TriageDecisionRecord>();
  const runKey = (run: RunKey) => `${run.jiraKey}/${run.run}`;

  return {
    async pinBundle(run, pinned) {
      const key = runKey(run);
      const existing = pins.get(key);
      if (existing) {
        return { versions: existing.versions, bundleSha256: existing.bundleSha256, bundle: existing.bundle };
      }
      const stored: StoredPin = {
        ...pinStage1Bundle(pinned.bundle),
        workflowId: run.workflowId,
        executionId: run.executionId,
        pinnedAt: new Date().toISOString(),
      };
      pins.set(key, stored);
      return { versions: stored.versions, bundleSha256: stored.bundleSha256, bundle: stored.bundle };
    },
    async getPinnedBundle(run) {
      return pins.get(runKey(run)) ?? null;
    },
    async recordDecision(run, decisionPoint, pinned, inputs, outcome) {
      const key = `${runKey(run)}/${decisionPoint}`;
      if (decisions.has(key)) return;
      decisions.set(key, {
        jiraKey: run.jiraKey,
        run: run.run,
        workflowId: run.workflowId,
        executionId: run.executionId,
        decisionPoint,
        versions: { ...pinned.versions },
        bundleSha256: pinned.bundleSha256,
        inputs: structuredClone(inputs),
        outcome: structuredClone(outcome),
        decidedAt: new Date().toISOString(),
      });
    },
    async readRunTriage(run) {
      const stored = pins.get(runKey(run));
      if (!stored) return null;
      const list: TriageDecisionRecord[] = [];
      for (const point of ['triage', 'execution-mode-reassessment'] as const) {
        const record = decisions.get(`${runKey(run)}/${point}`);
        if (record) list.push(structuredClone(record));
      }
      return {
        jiraKey: run.jiraKey,
        run: run.run,
        workflowId: stored.workflowId,
        executionId: stored.executionId,
        pinned: {
          versions: stored.versions,
          bundleSha256: stored.bundleSha256,
          bundle: stored.bundle,
          pinnedAt: stored.pinnedAt,
        },
        decisions: list,
      };
    },
  };
}

/** Stable failure for an untrusted proposed file scope, never include file
 * names or model text in the error/event. Existing approval flow must not be
 * skipped by attaching a risk path to an initially low-risk Run. */
export class NativePlanRiskScopeError extends Error {
  constructor(readonly reason: 'risk-scope-expanded' | 'risk-scope-unverified') {
    super(reason === 'risk-scope-expanded'
      ? 'Native plan expanded the risk scope beyond initial triage. Review and re-triage the Task under the existing risk-labelled plan approval policy.'
      : 'Native plan risk scope cannot be verified because pinned triage evidence is missing.');
    this.name = 'NativePlanRiskScopeError';
  }
}

export function createTriageRunner(
  store: TriageStore,
  getCurrentBundle: () => Stage1Bundle | Promise<Stage1Bundle>,
) {
  return {
    async runTriage(run: RunIdentity, input: TriageTaskInput): Promise<{
      pinned: PinnedStage1Bundle;
      inputs: unknown;
      outcome: TriageOutcome;
    }> {
      const existing = await store.getPinnedBundle(run);
      const pinned = existing ?? await store.pinBundle(run, pinStage1Bundle(await getCurrentBundle()));
      try {
        const { inputs, outcome } = triageTask(input, pinned);
        await store.recordDecision(run, 'triage', pinned, inputs, outcome);
        return { pinned, inputs, outcome };
      } catch (error) {
        if (error instanceof TriageRoutingError) {
          await store.recordDecision(run, 'triage', pinned, error.inputs, error.outcome);
        }
        throw error;
      }
    },
    async assertNativePlanRiskScope(run: RunKey, intendedFiles: readonly string[]): Promise<void> {
      const view = await store.readRunTriage(run);
      const triage = view?.decisions.find(item => item.decisionPoint === 'triage');
      if (!view || !triage || !triage.outcome || typeof triage.outcome !== 'object' || !('risk' in triage.outcome)) {
        throw new NativePlanRiskScopeError('risk-scope-unverified');
      }
      const risk = (triage.outcome as TriageOutcome).risk;
      if (!risk || typeof risk.requiresPlanApproval !== 'boolean' || typeof risk.requiresTestWriter !== 'boolean') {
        throw new NativePlanRiskScopeError('risk-scope-unverified');
      }
      if (nativePlanExpandsRiskScope(risk, intendedFiles, view.pinned)) {
        throw new NativePlanRiskScopeError('risk-scope-expanded');
      }
    },
    async runPlanReassessment(run: RunIdentity, plan: PlanInput): Promise<{
      pinned: PinnedStage1Bundle;
      inputs: unknown;
      outcome: ExecutionModeDecision;
    }> {
      const view = await store.readRunTriage(run);
      if (!view) {
        throw new Error(`No pinned Stage 1 triage record found for ${run.jiraKey} Run ${run.run}`);
      }
      const triageRecord = view.decisions.find((item) => item.decisionPoint === 'triage');
      if (!triageRecord) {
        throw new Error(`No initial triage decision logged for ${run.jiraKey} Run ${run.run}`);
      }
      const pinned: PinnedStage1Bundle = {
        versions: view.pinned.versions,
        bundleSha256: view.pinned.bundleSha256,
        bundle: view.pinned.bundle,
      };
      const { inputs, outcome } = reassessExecutionMode(triageRecord.outcome as TriageOutcome, plan, pinned);
      await store.recordDecision(run, 'execution-mode-reassessment', pinned, inputs, outcome);
      return { pinned, inputs, outcome };
    },
  };
}
