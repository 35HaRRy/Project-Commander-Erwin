import { jiraTaskReference, pgTaskIdentityStore, pgTrackerStepCommentStore, type TrackerStepEvidence, type TrackerStepCommentStore } from './task-tracker';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { projectKeyFromJiraKey } from './auth';
import { steps, type RunIdentity, type RunKey, type Step } from './contracts';
import { isValidJiraPilotBaseUrl } from './jira-task-input';
import type { DeliveryEvidence } from './jira-reconciliation';
import type { JiraAllocationEvidence } from './jira-run-allocation';
import type { RecoveredReopenEvidence } from './jira-reopen-changelog';
import { deliveryJiraStatus, type PostMergeDeployment } from './post-merge';
import type { CheckpointKind } from './run-recovery';

const stepSet = new Set<string>(steps);

export interface JiraBacklogCandidate {
  actionId: string;
  jiraKey: string;
  run: number | null;
  observedAt: string;
}

export interface JiraBacklogApproval {
  actionId: string;
  jiraKey: string;
  approvedBy: string;
  approvedAt: string;
}

export interface ManagedJiraProject {
  projectKey: string;
  baseUrl: string;
  cloudId: string | null;
  ready: boolean;
  legacy?: boolean;
}

export interface JiraStatusRepair {
  repairId: string;
  projectKey: string;
  jiraKey: string;
  run: number;
  fromStatus: string;
  toStatus: string;
  evidence: Record<string, unknown>;
  status: 'pending' | 'approved' | 'applied' | 'superseded';
  detectedAt: string;
  approvedBy: string | null;
  approvedAt: string | null;
  settledAt: string | null;
}

export interface JiraStatusTransition {
  jiraKey: string;
  run: number;
  fromStatus: string;
  toStatus: string;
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
  delivery?: DeliveryEvidence;
  openRepair?: Pick<JiraStatusRepair, 'repairId' | 'status' | 'toStatus'> | null;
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

export type JiraCorrectionStore = Pick<JiraReconciliationStore, 'recordCorrection' | 'reserveComment' | 'releaseComment' | 'trackerProgress'>;

export interface JiraReconciliationStore {
  listManagedProjects(): Promise<ManagedJiraProject[]>;
  trackerProgress?(run: RunIdentity, externalId?: string): Promise<{taskId: string; evidence: TrackerStepEvidence[]; store: TrackerStepCommentStore; prior: {run: RunIdentity; evidence: TrackerStepEvidence[]}[]}>;
  listBacklogCandidates(projectKey: string): Promise<JiraBacklogCandidate[]>;
  approveBacklogCandidates(projectKey: string, actionIds: string[], actor: string): Promise<JiraBacklogApproval[]>;
  withAllocationLock<T>(jiraKey: string, run: unknown, work: (evidence: JiraAllocationEvidence, reserveRecoveredReopen?: (candidate: RecoveredReopenEvidence) => Promise<boolean>) => Promise<T>): Promise<T>;
  withCorrectionLock<T>(jiraKey: string, work: (pendingRun: number | null, store: JiraCorrectionStore) => Promise<T>): Promise<T>;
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
  previewRepair(input: JiraStatusTransition & { projectKey: string; evidence: Record<string, unknown> }): Promise<{ repairId: string }>;
  settleRepair(repairId: string, status: 'applied' | 'superseded'): Promise<void>;
  recordCorrection(input: JiraStatusTransition): Promise<void>;
  listRepairs(status: JiraStatusRepair['status'], limit?: number, projectKeys?: readonly string[]): Promise<JiraStatusRepair[]>;
  readRepairProjects?(repairIds: string[]): Promise<Array<{ repairId: string; projectKey: string }>>;
  approveRepairs(repairIds: string[], actor: string): Promise<JiraStatusRepair[]>;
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
    legacy: true,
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

const repairColumns = `repair_id AS "repairId", project_key AS "projectKey", jira_key AS "jiraKey", run,
  from_status AS "fromStatus", to_status AS "toStatus", evidence, status, detected_at AS "detectedAt",
  approved_by AS "approvedBy", approved_at AS "approvedAt", settled_at AS "settledAt"`;

interface DeliveryRow {
  postMergeDeployment: PostMergeDeployment | null;
  deployRequired: boolean | null;
  deploymentStatus: string | null;
  smokeStatus: string | null;
  attemptsExhausted: boolean;
}

export function deliveryEvidence(row: DeliveryRow | undefined): DeliveryEvidence {
  const evidence = { attemptsExhausted: row?.attemptsExhausted === true };
  if (row?.deployRequired) {
    const deployment = ({
      succeeded: row.smokeStatus === 'passed' ? 'succeeded' : 'none',
      deploying: 'pending',
      deployed: 'pending',
      'rolling-back': 'pending',
      'rollback-proposed': 'rollback-pending',
      'rolled-back': 'rolled-back',
    } as Record<string, DeliveryEvidence['deployment']>)[row.deploymentStatus ?? ''] ?? 'intervention';
    return { ...evidence, deployRequired: true, deployment };
  }
  const summarized = row?.postMergeDeployment;
  if (!summarized?.required) return { ...evidence, deployRequired: false, deployment: 'none' };
  const deployment = ({
    Done: 'succeeded', Blocked: 'intervention', 'Awaiting Human': 'rollback-pending', Failed: 'rolled-back',
  } as const)[deliveryJiraStatus(summarized)];
  return { ...evidence, deployRequired: true, deployment };
}

function jiraCorrectionStore(connection: Pick<Pool, 'query'>): JiraCorrectionStore {
  return {
    async trackerProgress(run, externalId) {
      const { taskId } = await pgTaskIdentityStore(connection).ensure(jiraTaskReference(run.jiraKey), externalId);
      const { rows } = await connection.query<TrackerStepEvidence & {run: number; workflowId: string; executionId: string}>(
        `SELECT DISTINCT ON (e.run,e.workflow_id,e.execution_id,e.step_number)
          e.run,e.workflow_id AS "workflowId",e.execution_id AS "executionId",
          e.step_number AS "stepNumber", e.step, e.outcome FROM lead_events_with_archive e
        LEFT JOIN task_tracker_step_comments c ON c.task_id=$5 AND c.run=e.run
          AND c.workflow_id=e.workflow_id AND c.execution_id=e.execution_id AND c.step_number=e.step_number
        WHERE e.jira_key=$1 AND c.delivered_at IS NULL AND (
          (e.run=$2 AND e.workflow_id=$3 AND e.execution_id=$4) OR
          ($6::text IS NOT NULL AND e.run<$2 AND EXISTS (
            SELECT 1 FROM jira_runs j JOIN task_tracker_identities t ON t.task_id=$5
            WHERE j.jira_key=e.jira_key AND j.run=e.run AND j.execution_id=e.execution_id
              AND j.admitted_at>=t.external_bound_at AND t.external_id=$6)))
        ORDER BY e.run,e.workflow_id,e.execution_id,e.step_number,(e.outcome='started') DESC`,
        [run.jiraKey, run.run, run.workflowId, run.executionId, taskId, externalId ?? null]);
      const evidence: TrackerStepEvidence[] = [];
      const prior = new Map<string, {run: RunIdentity; evidence: TrackerStepEvidence[]}>();
      for (const row of rows) {
        const item = {stepNumber: row.stepNumber, step: row.step, outcome: row.outcome};
        if (row.run === run.run) evidence.push(item);
        else {
          const key = row.run + ':' + row.executionId;
          const entry = prior.get(key) ?? {run:{jiraKey:run.jiraKey,run:row.run,workflowId:row.workflowId,executionId:row.executionId},evidence:[]};
          entry.evidence.push(item);
          prior.set(key, entry);
        }
      }
      return {taskId, evidence, prior: [...prior.values()], store: pgTrackerStepCommentStore(connection, taskId)};
    },

    async reserveComment(run) {
      if (!run.workflowId.startsWith('jira-lead/')) {
        await connection.query(
          `INSERT INTO jira_runs (jira_key, run, execution_id)
           VALUES ($1, $2, $3)
           ON CONFLICT (jira_key, run) DO NOTHING`,
          [run.jiraKey, run.run, run.executionId],
        );
      }
      const { rowCount } = await connection.query(
        `UPDATE jira_runs SET comment_reserved = true
         WHERE jira_key = $1 AND run = $2 AND execution_id = $3 AND NOT comment_reserved`,
        [run.jiraKey, run.run, run.executionId],
      );
      return rowCount === 1;
    },

    async releaseComment(run) {
      await connection.query(
        `UPDATE jira_runs SET comment_reserved = false
         WHERE jira_key = $1 AND run = $2 AND execution_id = $3`,
        [run.jiraKey, run.run, run.executionId],
      );
    },

    async recordCorrection({ jiraKey, run, fromStatus, toStatus }) {
      await connection.query(
        'INSERT INTO jira_status_corrections (jira_key, run, from_status, to_status) VALUES ($1, $2, $3, $4)',
        [jiraKey, run, fromStatus, toStatus],
      );
    },

  };
}

export function pgJiraReconciliationStore(
  pool: Pool,
  readLegacyPilot?: () => Promise<unknown>,
): JiraReconciliationStore {
  return {
    ...jiraCorrectionStore(pool),
    async withCorrectionLock(jiraKey, work) {
      const client = await pool.connect();
      const key = `jira-reopen:${jiraKey}`;
      let locked = false;
      try {
        // Session lock shares the key with the transaction-scoped allocation lock.
        // Each correction/reservation write autocommits before the external Jira call,
        // so the webhook can see the marker and a lost response cannot roll it back.
        await client.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
        locked = true;
        const { rows: [pending] } = await client.query<{ allocated_run: number }>(
          `SELECT allocated_run FROM jira_task_reopens WHERE jira_key = $1
             AND allocated_run > GREATEST(
               COALESCE((SELECT MAX(run) FROM jira_runs WHERE jira_key = $1), 0),
               COALESCE((SELECT MAX(run) FROM lead_dispatches WHERE jira_key = $1), 0))
             ORDER BY allocated_run DESC LIMIT 1`,
          [jiraKey],
        );
        return await work(pending?.allocated_run ?? null, jiraCorrectionStore(client));
      } finally {
        // Never return a connection with an uncertain session lock to the pool.
        let discard = !locked;
        if (locked) {
          try {
            const { rows: [result] } = await client.query<{ unlocked: boolean }>(
              'SELECT pg_advisory_unlock(hashtext($1)) AS unlocked', [key],
            );
            discard = result?.unlocked !== true;
          } catch {
            discard = true;
          }
        }
        client.release(discard);
      }
    },
    async withAllocationLock(jiraKey, run, work) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // Shared with the webhook reopen ledger; status correction must use this lock too.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`jira-reopen:${jiraKey}`]);
        const { rows: [history] } = await client.query<{ latest_run: number; started_run: number; existing_work: boolean }>(
          `SELECT GREATEST(
             COALESCE((SELECT MAX(run) FROM jira_runs WHERE jira_key = $1), 0),
             COALESCE((SELECT MAX(run) FROM lead_dispatches WHERE jira_key = $1), 0),
             COALESCE((SELECT MAX(run) FROM lead_events_with_archive WHERE jira_key = $1), 0),
             COALESCE((SELECT MAX(run) FROM task_scheduler_tasks WHERE jira_key = $1), 0)
           )::integer AS latest_run,
           GREATEST(
             COALESCE((SELECT MAX(run) FROM jira_runs WHERE jira_key = $1), 0),
             COALESCE((SELECT MAX(run) FROM lead_dispatches WHERE jira_key = $1), 0)
           )::integer AS started_run,
           EXISTS (SELECT 1 FROM jira_runs WHERE jira_key = $1 AND run = $2)
           OR EXISTS (SELECT 1 FROM lead_dispatches WHERE jira_key = $1 AND run = $2)
           OR EXISTS (SELECT 1 FROM task_scheduler_tasks WHERE jira_key = $1 AND run = $2)
           OR EXISTS (SELECT 1 FROM lead_events_with_archive WHERE jira_key = $1 AND run = $2) AS existing_work`,
          [jiraKey, typeof run === 'number' && Number.isInteger(run) && run >= 1 && run <= 2147483647 ? run : null],
        );
        const { rows: [reopen] } = await client.query<{ previous_run: number; allocated_run: number }>(
          'SELECT previous_run, allocated_run FROM jira_task_reopens WHERE jira_key = $1 AND allocated_run > $2 ORDER BY allocated_run DESC LIMIT 1',
          [jiraKey, history.started_run],
        );
        const { rows: [project] } = await client.query<{ created_at: Date; allowed: boolean; trigger_label: string | null }>(
          `SELECT created_at, lifecycle_status = 'ready' AND intake_enabled
             AND COALESCE(readiness->>'canAcceptWork','false') = 'true' AS allowed,
             NULLIF(settings #>> '{jira,triggerLabel}', '') AS trigger_label
           FROM project_lifecycle WHERE project_key = $1`,
          [projectKeyFromJiraKey(jiraKey)],
        );
        const { rows: [transition] } = await client.query<{ ready_at: string | null }>(
          `SELECT MAX(detail->>'occurredAt') AS ready_at FROM task_scheduler_events
            WHERE event = 'jira-blocker-updated' AND detail->>'jiraKey' = $1
              AND detail->>'transitionedTo' = 'ready' AND detail->>'actor' = 'jira-webhook'`,
          [jiraKey],
        );
        const { rows: [approval] } = await client.query<{ approved: boolean }>(
          `SELECT COALESCE((
            SELECT observed_run IS NOT DISTINCT FROM $4::integer OR (observed_run IS NULL AND $4::integer IS NOT DISTINCT FROM 1)
            FROM jira_backlog_approvals
            WHERE project_key = $1 AND jira_key = $2 AND connected_at = $3
            ORDER BY observed_action_id DESC LIMIT 1
          ), false) AS approved`,
          [projectKeyFromJiraKey(jiraKey), jiraKey, project?.created_at ?? null,
            typeof run === 'number' && Number.isInteger(run) && run >= 1 && run <= 2147483647 ? run : null],
        );
        const result = await work({
          backlogApproved: approval.approved,
          latestRun: history.latest_run,
          pendingReopen: reopen ? { previousRun: reopen.previous_run, allocatedRun: reopen.allocated_run } : null,
          connectedAt: project?.created_at?.toISOString() ?? null,
          readyTransitionAt: transition?.ready_at ?? null,
          triggerLabel: project?.trigger_label ?? null,
          projectReady: project?.allowed ?? false,
          existingNumberedWork: history.existing_work,
        }, async candidate => {
          // Same transaction and advisory lock as webhook recovery.
          if (!project?.allowed || reopen || !history.existing_work || run !== history.latest_run
              || run !== history.started_run || typeof run !== 'number' || run >= 2147483647
              || Date.parse(candidate.occurredAt) <= project.created_at.getTime()) return false;
          const { rows: [correction] } = await client.query<{ blocked: boolean }>(
            'SELECT EXISTS (SELECT 1 FROM jira_status_corrections WHERE jira_key = $1 AND run = $2 AND (webhook_event_id = $3 OR (lower(from_status) = lower($4) AND lower(to_status) = lower($5)))) AS blocked',
            [jiraKey, run, candidate.eventId, candidate.fromStatus, candidate.toStatus],
          );
          if (correction.blocked) return false;
          const inserted = await client.query(
            'INSERT INTO jira_task_reopens (reopen_event_id, jira_key, previous_run, allocated_run, from_status, to_status, actor) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING allocated_run',
            [candidate.eventId, jiraKey, run, run + 1, candidate.fromStatus, candidate.toStatus, candidate.actor],
          );
          if (inserted.rowCount !== 1) return false;
          await client.query(
            "INSERT INTO run_recovery_events (jira_key, run, event_type, actor, channel, detail) VALUES ($1, $2, 'jira-reopen-allocated', $3, 'jira', $4::jsonb)",
            [jiraKey, run + 1, candidate.actor, JSON.stringify({ reopenEventId: candidate.eventId, previousRun: run, allocatedRun: run + 1, fromStatus: candidate.fromStatus, toStatus: candidate.toStatus, recoveredFrom: 'jira-changelog', occurredAt: candidate.occurredAt })],
          );
          return true;
        });
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async listBacklogCandidates(projectKey) {
      const { rows } = await pool.query<JiraBacklogCandidate>(
        `SELECT candidate.action_id::text AS "actionId", candidate.jira_key AS "jiraKey",
                candidate.run, candidate.occurred_at AS "observedAt"
           FROM (
             SELECT DISTINCT ON (jira_key) action_id, jira_key, run, occurred_at, action, detail
             FROM jira_reconciliation_actions WHERE project_key = $1
             ORDER BY jira_key, action_id DESC
           ) candidate
           JOIN project_lifecycle project ON project.project_key = $1
           LEFT JOIN LATERAL (
             SELECT observed_action_id, observed_run FROM jira_backlog_approvals
             WHERE project_key = $1 AND jira_key = candidate.jira_key AND connected_at = project.created_at
             ORDER BY observed_action_id DESC LIMIT 1
           ) approved ON true
           WHERE candidate.action = 'skipped-ineligible'
             AND candidate.detail->>'reason' = 'Existing Ready backlog requires approval'
             AND (candidate.detail->>'connectionCreatedAt')::timestamptz = project.created_at
             AND (approved.observed_action_id IS NULL OR NOT (
               approved.observed_run IS NOT DISTINCT FROM candidate.run
               OR (approved.observed_run IS NULL AND candidate.run IS NOT DISTINCT FROM 1)))
           ORDER BY candidate.jira_key LIMIT 500`, [projectKey],
      );
      return rows;
    },

    async approveBacklogCandidates(projectKey, actionIds, actor) {
      const { rows } = await pool.query<JiraBacklogApproval>(
        `WITH latest AS (
           SELECT DISTINCT ON (jira_key) action_id, jira_key, run, occurred_at, action, detail
           FROM jira_reconciliation_actions WHERE project_key = $1 ORDER BY jira_key, action_id DESC
         ), inserted AS (
           INSERT INTO jira_backlog_approvals (project_key, jira_key, connected_at, observed_run, observed_action_id, approved_by)
           SELECT $1, latest.jira_key, project.created_at, latest.run, latest.action_id, $3
           FROM latest JOIN project_lifecycle project ON project.project_key = $1
           WHERE latest.action_id = ANY($2::bigint[]) AND latest.action = 'skipped-ineligible'
             AND latest.detail->>'reason' = 'Existing Ready backlog requires approval'
             AND (latest.detail->>'connectionCreatedAt')::timestamptz = project.created_at
           ON CONFLICT DO NOTHING RETURNING *
         )
         SELECT observed_action_id::text AS "actionId", jira_key AS "jiraKey", approved_by AS "approvedBy", approved_at AS "approvedAt"
         FROM inserted UNION ALL
         SELECT approved.observed_action_id::text, approved.jira_key, approved.approved_by, approved.approved_at
         FROM jira_backlog_approvals approved WHERE approved.project_key = $1 AND approved.observed_action_id = ANY($2::bigint[])
           AND approved.connected_at = (SELECT created_at FROM project_lifecycle WHERE project_key = $1)
           AND NOT EXISTS (
             SELECT 1 FROM jira_backlog_approvals newer
             WHERE newer.project_key = approved.project_key AND newer.jira_key = approved.jira_key
               AND newer.connected_at = approved.connected_at AND newer.observed_action_id > approved.observed_action_id)
           AND NOT EXISTS (
             SELECT 1 FROM inserted newer
             WHERE newer.jira_key = approved.jira_key AND newer.observed_action_id > approved.observed_action_id)
           AND NOT EXISTS (
             SELECT 1 FROM latest
             WHERE latest.jira_key = approved.jira_key AND latest.action = 'skipped-ineligible'
               AND latest.detail->>'reason' = 'Existing Ready backlog requires approval'
               AND NOT (approved.observed_run IS NOT DISTINCT FROM latest.run
                 OR (approved.observed_run IS NULL AND latest.run IS NOT DISTINCT FROM 1)))`,
        [projectKey, actionIds, actor],
      );
      return rows;
    },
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
        activeHold,
        latestEvent,
        checkpoint,
        pendingDecision,
        postMerge,
        lastEdit,
        initialDesc,
        delivery,
        openRepair,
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
        pool.query<{ hold_type: string }>(
          `SELECT hold_type FROM control_holds
           WHERE status IN ('active', 'pausing', 'paused')
             AND ((scope = 'global' AND scope_key = 'global')
               OR (scope = 'project' AND scope_key = $1))
           LIMIT 1`,
          [projectKeyFromJiraKey(jiraKey)],
        ).catch((error) => {
          if ((error as { code?: string }).code === '42P01') return { rows: [] as { hold_type: string }[] };
          throw error;
        }),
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
           WHERE jira_key = $1 AND run = $2 AND jira_sync->>'status' = 'done'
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
        pool.query<DeliveryRow>(
          `SELECT p.deployment AS "postMergeDeployment", d.deploy_required AS "deployRequired",
             d.status AS "deploymentStatus", d.smoke_check->>'status' AS "smokeStatus",
             COALESCE(v.status = 'blocked', false) OR COALESCE(r.status = 'blocked', false) AS "attemptsExhausted"
           FROM (SELECT $1::text AS jira_key, $2::integer AS run) k
           LEFT JOIN post_merge_runs p USING (jira_key, run)
           LEFT JOIN deployment_runs d USING (jira_key, run)
           LEFT JOIN verification_runs v USING (jira_key, run)
           LEFT JOIN independent_review_runs r USING (jira_key, run)`,
          [jiraKey, run],
        ),
        pool.query<Pick<JiraStatusRepair, 'repairId' | 'status' | 'toStatus'>>(
          `SELECT repair_id AS "repairId", status, to_status AS "toStatus" FROM jira_status_repairs
           WHERE jira_key = $1 AND run = $2 AND status IN ('pending', 'approved')`,
          [jiraKey, run],
        ),
      ]);

      const admittedExecutionId = admitted.rows[0]?.execution_id ?? null;
      const latestStepRaw = latestEvent.rows[0]?.step ?? null;
      const currentStep = latestStepRaw && stepSet.has(latestStepRaw)
        ? (latestStepRaw as Step)
        : (admittedExecutionId ? 'intake' : null);
      const rejectedInDb = latestEvent.rows[0]?.outcome === 'rejected';
      const closedMerged = postMerge.rows[0]?.status === 'closed';
      const intakeOnly = Boolean(admittedExecutionId && latestEvent.rows.length === 0 && !closedMerged);

      return {
        admittedExecutionId,
        cancelledInDb: cancellation.rows.length > 0,
        rejectedInDb,
        killSwitchActive: killSwitch.rows.length > 0 || activeHold.rows.length > 0,
        currentStep,
        openRecoveryCheckpointKind: checkpoint.rows[0]?.kind ?? null,
        awaitingHuman: pendingDecision.rows.length > 0,
        closedMerged,
        intakeOnly,
        lastKnownDescriptionSha256: lastEdit.rows[0]?.sha ?? initialDesc.rows[0]?.sha ?? null,
        delivery: deliveryEvidence(delivery.rows[0]),
        openRepair: openRepair.rows[0] ?? null,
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

    async previewRepair({ projectKey, jiraKey, run, fromStatus, toStatus, evidence }) {
      await pool.query(
        `UPDATE jira_status_repairs SET status = 'superseded', settled_at = clock_timestamp()
         WHERE jira_key = $1 AND run = $2 AND status IN ('pending', 'approved') AND to_status <> $3`,
        [jiraKey, run, toStatus],
      );
      const { rows } = await pool.query<{ repairId: string }>(
        `INSERT INTO jira_status_repairs (repair_id, project_key, jira_key, run, from_status, to_status, evidence)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (jira_key, run) WHERE status IN ('pending', 'approved')
         DO UPDATE SET evidence = EXCLUDED.evidence
         RETURNING repair_id AS "repairId"`,
        [randomUUID(), projectKey, jiraKey, run, fromStatus, toStatus, JSON.stringify(evidence)],
      );
      return rows[0];
    },

    async settleRepair(repairId, status) {
      await pool.query(
        `UPDATE jira_status_repairs SET status = $2, settled_at = clock_timestamp()
         WHERE repair_id = $1 AND status IN ('pending', 'approved')`,
        [repairId, status],
      );
    },

    async listRepairs(status, limit = 100, projectKeys) {
      if (projectKeys !== undefined) {
        if (projectKeys.length === 0) return [];
        const { rows } = await pool.query<JiraStatusRepair>(
          `SELECT ${repairColumns} FROM jira_status_repairs
           WHERE status = $1 AND UPPER(project_key) = ANY($2::text[])
           ORDER BY detected_at, repair_id LIMIT $3`,
          [status, projectKeys.map((key) => key.toUpperCase()), limit],
        );
        return rows;
      }
      const { rows } = await pool.query<JiraStatusRepair>(
        `SELECT ${repairColumns} FROM jira_status_repairs WHERE status = $1 ORDER BY detected_at, repair_id LIMIT $2`,
        [status, limit],
      );
      return rows;
    },

    async readRepairProjects(repairIds) {
      if (repairIds.length === 0) return [];
      const { rows } = await pool.query<{ repairId: string; projectKey: string }>(
        `SELECT repair_id AS "repairId", project_key AS "projectKey"
         FROM jira_status_repairs
         WHERE repair_id = ANY($1::uuid[])`,
        [repairIds],
      );
      return rows;
    },

    async approveRepairs(repairIds, actor) {
      const { rows } = await pool.query<JiraStatusRepair>(
        `UPDATE jira_status_repairs
         SET status = 'approved', approved_by = $2, approved_at = clock_timestamp()
         WHERE repair_id = ANY($1::uuid[]) AND status = 'pending'
         RETURNING ${repairColumns}`,
        [repairIds, actor],
      );
      return rows;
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
