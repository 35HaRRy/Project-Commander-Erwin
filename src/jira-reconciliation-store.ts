import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { steps, type RunIdentity, type RunKey, type Step } from './contracts';
import { isValidJiraPilotBaseUrl } from './jira-task-input';
import type { CheckpointKind } from './run-recovery';

const stepSet = new Set<string>(steps);

export interface ManagedJiraProject {
  projectKey: string;
  baseUrl: string;
  cloudId: string | null;
  ready: boolean;
}

export interface RunDbReconciliationState {
  admittedExecutionId: string | null;
  cancelledInDb: boolean;
  rejectedInDb?: boolean;
  killSwitchActive: boolean;
  currentStep: Step | null;
  openRecoveryCheckpointKind: CheckpointKind | null;
  awaitingHuman: boolean;
  closedMerged: boolean;
  intakeOnly: boolean;
  lastKnownDescriptionSha256: string | null;
}

export interface ReconciliationSummary {
  projectsChecked: number;
  issuesChecked: number;
  intakeStarted: number;
  statusCorrected: number;
  cancellationsSynced: number;
  editsReconciled: number;
  skipped: number;
  alreadyInSync: number;
}

export interface ReconciliationRunRecord {
  reconciliationId: string;
  scheduleId: string | null;
  workflowId: string | null;
  trigger: string;
  startedAt: string;
  completedAt: string | null;
  status: 'running' | 'succeeded' | 'failed' | 'skipped';
  summary: ReconciliationSummary;
  errorMessage: string | null;
}

export interface ReconciliationActionRecord {
  actionId: number;
  reconciliationId: string;
  projectKey: string;
  jiraKey: string;
  run: number | null;
  action: string;
  detail: Record<string, unknown>;
  occurredAt: string;
}

export interface RunWorkflowVersionRecord {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  workflowVersion: string;
  buildId: string | null;
  recordedAt: string;
}

export interface JiraReconciliationStore {
  listManagedProjects(): Promise<ManagedJiraProject[]>;
  startRun(input: { scheduleId?: string | null; workflowId?: string | null; trigger: string }): Promise<string>;
  finishRun(
    reconciliationId: string,
    status: 'succeeded' | 'failed' | 'skipped',
    summary: ReconciliationSummary,
    errorMessage?: string | null,
  ): Promise<void>;
  recordAction(
    reconciliationId: string,
    action: { projectKey: string; jiraKey: string; run: number | null; action: string; detail?: Record<string, unknown> },
  ): Promise<void>;
  readRunDbState(jiraKey: string, run: number): Promise<RunDbReconciliationState>;
  recordCancellation(input: {
    jiraKey: string;
    run: number;
    workflowId: string;
    executionId: string;
    actor: string;
    reason: string;
  }): Promise<void>;
  recordDescriptionEditSignaled(input: {
    jiraKey: string;
    run: number;
    eventId: string;
    descriptionSha256: string;
    actor: string;
  }): Promise<void>;
  registerLeadDispatch(input: { jiraKey: string; run: number; workflowId: string }): Promise<void>;
  reserveComment(run: RunIdentity): Promise<boolean>;
  releaseComment(run: RunIdentity): Promise<void>;
  listRuns(limit?: number): Promise<ReconciliationRunRecord[]>;
  getRunWithActions(reconciliationId: string): Promise<{ run: ReconciliationRunRecord; actions: ReconciliationActionRecord[] } | null>;
  recordWorkflowVersion(input: {
    jiraKey: string;
    run: number;
    workflowId: string;
    executionId: string;
    workflowVersion: string;
    buildId?: string | null;
  }): Promise<void>;
  readWorkflowVersions(key: RunKey): Promise<RunWorkflowVersionRecord[]>;
}

interface LegacyPilotShape {
  version?: number;
  project?: { jira?: { baseUrl?: unknown; projectKey?: unknown; cloudId?: unknown } };
  readiness?: { canAcceptWork?: unknown };
}

function parseLegacyPilot(value: unknown): ManagedJiraProject | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as LegacyPilotShape;
  const jira = record.project?.jira;
  if (record.version !== 1 || !jira || typeof jira.baseUrl !== 'string' || !isValidJiraPilotBaseUrl(jira.baseUrl)) {
    return null;
  }
  if (typeof jira.projectKey !== 'string' || !/^[A-Z][A-Z0-9_]+$/.test(jira.projectKey)) return null;
  const cloudId = typeof jira.cloudId === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(jira.cloudId)
    ? jira.cloudId
    : null;
  return {
    projectKey: jira.projectKey,
    baseUrl: jira.baseUrl,
    cloudId,
    ready: record.readiness?.canAcceptWork === true,
  };
}

function parseRunRow(row: {
  reconciliation_id: string;
  schedule_id: string | null;
  workflow_id: string | null;
  trigger: string;
  started_at: Date;
  completed_at: Date | null;
  status: 'running' | 'succeeded' | 'failed' | 'skipped';
  summary: ReconciliationSummary;
  error_message: string | null;
}): ReconciliationRunRecord {
  return {
    reconciliationId: row.reconciliation_id,
    scheduleId: row.schedule_id,
    workflowId: row.workflow_id,
    trigger: row.trigger,
    startedAt: row.started_at.toISOString(),
    completedAt: row.completed_at?.toISOString() ?? null,
    status: row.status,
    summary: row.summary,
    errorMessage: row.error_message,
  };
}

export function pgJiraReconciliationStore(
  pool: Pool,
  readLegacyPilot?: () => Promise<unknown>,
): JiraReconciliationStore {
  return {
    async listManagedProjects() {
      const projects: ManagedJiraProject[] = [];
      const seen = new Set<string>();
      try {
        const { rows } = await pool.query<{
          project_key: string;
          lifecycle_status: string;
          intake_enabled: boolean;
          settings: { jira?: { baseUrl?: string; projectKey?: string } };
          readiness: { canAcceptWork?: boolean; jiraCloudId?: unknown } | null;
        }>(
          `SELECT project_key, lifecycle_status, intake_enabled, settings, readiness
           FROM project_lifecycle
           ORDER BY project_key`,
        );
        for (const row of rows) {
          seen.add(row.project_key);
          if (row.lifecycle_status === 'retired') continue;
          const baseUrl = row.settings?.jira?.baseUrl;
          if (!baseUrl || !isValidJiraPilotBaseUrl(baseUrl)) continue;
          const cloudId = typeof row.readiness?.jiraCloudId === 'string' ? row.readiness.jiraCloudId : null;
          projects.push({
            projectKey: row.project_key,
            baseUrl,
            cloudId,
            ready: row.lifecycle_status === 'ready'
              && row.intake_enabled === true
              && row.readiness?.canAcceptWork === true,
          });
        }
      } catch (error) {
        if ((error as { code?: string }).code !== '42P01') throw error;
      }

      if (readLegacyPilot) {
        const legacy = parseLegacyPilot(await readLegacyPilot());
        if (legacy && !seen.has(legacy.projectKey)) {
          projects.push(legacy);
        }
      }

      return projects;
    },

    async startRun({ scheduleId = null, workflowId = null, trigger }) {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO jira_reconciliation_runs (reconciliation_id, schedule_id, workflow_id, trigger, status)
         VALUES ($1, $2, $3, $4, 'running')`,
        [id, scheduleId, workflowId, trigger],
      );
      return id;
    },

    async finishRun(reconciliationId, status, summary, errorMessage = null) {
      await pool.query(
        `UPDATE jira_reconciliation_runs
         SET status = $2, summary = $3, error_message = $4, completed_at = clock_timestamp()
         WHERE reconciliation_id = $1`,
        [reconciliationId, status, JSON.stringify(summary), errorMessage],
      );
    },

    async recordAction(reconciliationId, { projectKey, jiraKey, run, action, detail = {} }) {
      await pool.query(
        `INSERT INTO jira_reconciliation_actions (reconciliation_id, project_key, jira_key, run, action, detail)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [reconciliationId, projectKey, jiraKey, run, action, JSON.stringify(detail)],
      );
    },

    async readRunDbState(jiraKey, run) {
      const [
        admitted,
        cancellation,
        killSwitch,
        latestEvent,
        checkpoint,
        pendingDecision,
        postMerge,
        lastEdit,
        initialDesc,
      ] = await Promise.all([
        pool.query<{ execution_id: string }>(
          'SELECT execution_id FROM jira_runs WHERE jira_key = $1 AND run = $2',
          [jiraKey, run],
        ),
        pool.query<{ jira_key: string }>(
          'SELECT jira_key FROM run_cancellations WHERE jira_key = $1 AND run = $2',
          [jiraKey, run],
        ),
        pool.query<{ jira_key: string }>(
          `SELECT jira_key FROM run_cancellations
           WHERE jira_key = $1 AND scope = 'kill-switch' AND recovered_at IS NULL
           LIMIT 1`,
          [jiraKey],
        ),
        pool.query<{ step: string; outcome: string }>(
          `SELECT step, outcome FROM lead_events
           WHERE jira_key = $1 AND run = $2
           ORDER BY occurred_at DESC, step_number DESC
           LIMIT 1`,
          [jiraKey, run],
        ),
        pool.query<{ kind: CheckpointKind }>(
          `SELECT kind FROM run_recovery_checkpoints
           WHERE jira_key = $1 AND run = $2 AND status = 'waiting'
           ORDER BY created_at DESC
           LIMIT 1`,
          [jiraKey, run],
        ).catch((error) => {
          if ((error as { code?: string }).code === '42P01') return { rows: [] as { kind: CheckpointKind }[] };
          throw error;
        }),
        pool.query<{ gate: string }>(
          `SELECT r.gate FROM human_decision_requests r
           WHERE r.jira_key = $1 AND r.run = $2
             AND NOT EXISTS (
               SELECT 1 FROM human_decisions d
               WHERE d.execution_id = r.execution_id AND d.gate = r.gate AND d.revision = r.revision
             )
           LIMIT 1`,
          [jiraKey, run],
        ).catch((error) => {
          if ((error as { code?: string }).code === '42P01') return { rows: [] as { gate: string }[] };
          throw error;
        }),
        pool.query<{ status: string }>(
          `SELECT status FROM post_merge_runs
           WHERE jira_key = $1 AND run = $2
           ORDER BY updated_at DESC
           LIMIT 1`,
          [jiraKey, run],
        ).catch((error) => {
          if ((error as { code?: string }).code === '42P01') return { rows: [] as { status: string }[] };
          throw error;
        }),
        pool.query<{ sha: string | null }>(
          `SELECT detail->>'descriptionSha256' AS sha FROM run_recovery_events
           WHERE jira_key = $1 AND run = $2 AND event_type IN ('replan-queued', 'replan-executed')
             AND detail ? 'descriptionSha256'
           ORDER BY occurred_at DESC
           LIMIT 1`,
          [jiraKey, run],
        ).catch((error) => {
          if ((error as { code?: string }).code === '42P01') return { rows: [] as { sha: string | null }[] };
          throw error;
        }),
        pool.query<{ sha: string | null }>(
          `SELECT initial_description_sha256 AS sha FROM run_workflow_versions
           WHERE jira_key = $1 AND run = $2 AND initial_description_sha256 IS NOT NULL
           ORDER BY recorded_at DESC
           LIMIT 1`,
          [jiraKey, run],
        ).catch((error) => {
          if ((error as { code?: string }).code === '42P01' || (error as { code?: string }).code === '42703') {
            return { rows: [] as { sha: string | null }[] };
          }
          throw error;
        }),
      ]);

      const admittedExecutionId = admitted.rows[0]?.execution_id ?? null;
      const latestStepRaw = latestEvent.rows[0]?.step ?? null;
      const currentStep = latestStepRaw && stepSet.has(latestStepRaw)
        ? (latestStepRaw as Step)
        : (admittedExecutionId ? 'intake' : null);
      const rejectedInDb = latestEvent.rows[0]?.outcome === 'rejected';
      const closedMerged = (latestEvent.rows[0]?.step === 'close' && latestEvent.rows[0]?.outcome === 'succeeded')
        || postMerge.rows[0]?.status === 'closed';
      const intakeOnly = Boolean(admittedExecutionId && latestEvent.rows.length === 0 && !closedMerged);

      return {
        admittedExecutionId,
        cancelledInDb: cancellation.rows.length > 0,
        rejectedInDb,
        killSwitchActive: killSwitch.rows.length > 0,
        currentStep,
        openRecoveryCheckpointKind: checkpoint.rows[0]?.kind ?? null,
        awaitingHuman: pendingDecision.rows.length > 0,
        closedMerged,
        intakeOnly,
        lastKnownDescriptionSha256: lastEdit.rows[0]?.sha ?? initialDesc.rows[0]?.sha ?? null,
      };
    },

    async recordCancellation({ jiraKey, run, workflowId, executionId, actor, reason }) {
      await pool.query(
        `INSERT INTO run_cancellations (jira_key, run, workflow_id, execution_id, actor, reason, scope)
         VALUES ($1, $2, $3, $4, $5, $6, 'run')
         ON CONFLICT (jira_key, run) DO NOTHING`,
        [jiraKey, run, workflowId, executionId, actor, reason],
      );
      await pool.query(
        `INSERT INTO run_recovery_events (jira_key, run, event_type, actor, channel, detail)
         VALUES ($1, $2, 'jira-cancel-received', $3, 'jira', $4)`,
        [jiraKey, run, actor, JSON.stringify({ reason, executionId, source: 'reconciliation' })],
      );
    },

    async recordDescriptionEditSignaled({ jiraKey, run, eventId, descriptionSha256, actor }) {
      await pool.query(
        `INSERT INTO run_recovery_events (jira_key, run, event_type, actor, channel, detail)
         VALUES ($1, $2, 'replan-queued', $3, 'jira', $4)`,
        [jiraKey, run, actor, JSON.stringify({ eventId, descriptionSha256, source: 'reconciliation' })],
      );
    },

    async registerLeadDispatch({ jiraKey, run, workflowId }) {
      await pool.query(
        `INSERT INTO lead_dispatches (jira_key, run, workflow_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (jira_key, run) DO NOTHING`,
        [jiraKey, run, workflowId],
      );
    },

    async reserveComment(run) {
      if (!run.workflowId.startsWith('jira-lead/')) {
        await pool.query(
          `INSERT INTO jira_runs (jira_key, run, execution_id)
           VALUES ($1, $2, $3)
           ON CONFLICT (jira_key, run) DO NOTHING`,
          [run.jiraKey, run.run, run.executionId],
        );
      }
      const { rowCount } = await pool.query(
        `UPDATE jira_runs SET comment_reserved = true
         WHERE jira_key = $1 AND run = $2 AND execution_id = $3 AND NOT comment_reserved`,
        [run.jiraKey, run.run, run.executionId],
      );
      return rowCount === 1;
    },

    async releaseComment(run) {
      await pool.query(
        `UPDATE jira_runs SET comment_reserved = false
         WHERE jira_key = $1 AND run = $2 AND execution_id = $3`,
        [run.jiraKey, run.run, run.executionId],
      );
    },

    async listRuns(limit = 20) {
      const clamped = Math.max(1, Math.min(limit, 100));
      const { rows } = await pool.query<{
        reconciliation_id: string;
        schedule_id: string | null;
        workflow_id: string | null;
        trigger: string;
        started_at: Date;
        completed_at: Date | null;
        status: 'running' | 'succeeded' | 'failed' | 'skipped';
        summary: ReconciliationSummary;
        error_message: string | null;
      }>(
        `SELECT reconciliation_id, schedule_id, workflow_id, trigger, started_at, completed_at, status, summary, error_message
         FROM jira_reconciliation_runs
         ORDER BY started_at DESC
         LIMIT $1`,
        [clamped],
      );
      return rows.map(parseRunRow);
    },

    async getRunWithActions(reconciliationId) {
      const { rows: runRows } = await pool.query<{
        reconciliation_id: string;
        schedule_id: string | null;
        workflow_id: string | null;
        trigger: string;
        started_at: Date;
        completed_at: Date | null;
        status: 'running' | 'succeeded' | 'failed' | 'skipped';
        summary: ReconciliationSummary;
        error_message: string | null;
      }>(
        `SELECT reconciliation_id, schedule_id, workflow_id, trigger, started_at, completed_at, status, summary, error_message
         FROM jira_reconciliation_runs
         WHERE reconciliation_id = $1`,
        [reconciliationId],
      );
      if (!runRows[0]) return null;
      const { rows: actionRows } = await pool.query<{
        action_id: string;
        reconciliation_id: string;
        project_key: string;
        jira_key: string;
        run: number | null;
        action: string;
        detail: Record<string, unknown>;
        occurred_at: Date;
      }>(
        `SELECT action_id, reconciliation_id, project_key, jira_key, run, action, detail, occurred_at
         FROM jira_reconciliation_actions
         WHERE reconciliation_id = $1
         ORDER BY action_id ASC`,
        [reconciliationId],
      );
      return {
        run: parseRunRow(runRows[0]),
        actions: actionRows.map((row) => ({
          actionId: Number(row.action_id),
          reconciliationId: row.reconciliation_id,
          projectKey: row.project_key,
          jiraKey: row.jira_key,
          run: row.run,
          action: row.action,
          detail: row.detail ?? {},
          occurredAt: row.occurred_at.toISOString(),
        })),
      };
    },

    async recordWorkflowVersion({ jiraKey, run, workflowId, executionId, workflowVersion, buildId = null }) {
      await pool.query(
        `INSERT INTO run_workflow_versions (jira_key, run, workflow_id, execution_id, workflow_version, build_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (jira_key, run, execution_id) DO NOTHING`,
        [jiraKey, run, workflowId, executionId, workflowVersion, buildId],
      );
    },

    async readWorkflowVersions(key) {
      const { rows } = await pool.query<{
        jira_key: string;
        run: number;
        workflow_id: string;
        execution_id: string;
        workflow_version: string;
        build_id: string | null;
        recorded_at: Date;
      }>(
        `SELECT jira_key, run, workflow_id, execution_id, workflow_version, build_id, recorded_at
         FROM run_workflow_versions
         WHERE jira_key = $1 AND run = $2
         ORDER BY recorded_at ASC`,
        [key.jiraKey, key.run],
      );
      return rows.map((row) => ({
        jiraKey: row.jira_key,
        run: row.run,
        workflowId: row.workflow_id,
        executionId: row.execution_id,
        workflowVersion: row.workflow_version,
        buildId: row.build_id,
        recordedAt: row.recorded_at.toISOString(),
      }));
    },
  };
}
