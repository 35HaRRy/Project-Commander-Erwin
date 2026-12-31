import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import {
  Client,
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdReusePolicy,
  WorkflowNotFoundError,
} from '@temporalio/client';
import type { Pool } from 'pg';
import { steps, type Step, jiraDeliverySignal, taskQueue, workflowIdFor, type RunKey, type Simulation } from './contracts';
import { projectKeyFromJiraKey } from './auth';
import { allowedProjectsForRequest, verifiedActor } from './auth-middleware';
import type { pgCancellationStore } from './cancellation-store';
import {
  canResumeScope,
  controlConfirmationPhrase,
  controlScopes,
  emergencyPauseSignalName,
  emergencyResumeSignalName,
  evaluateQueuedIntakeAdmission,
  isValidConfirmation,
  normalizeScopeKey,
  resolveEffectiveProjectControl,
  resolveResumeChoicesForRuns,
  resumeChoices,
  runIdentityKey,
  type ControlScope,
  type QueuedIntakeAdmissionContext,
  type QueuedIntakeCandidate,
  type QueuedIntakeTask,
  type ResumeChoice,
  type ResumeTaskOverride,
} from './emergency-controls';
import type { EmergencyControlsStore } from './emergency-controls-store';
import { pgStepControlsStore } from './step-controls-store';
import { stepConfirmation } from './step-controls';
import { SIMULATED_WRITES_DISABLED_MESSAGE } from './simulation-policy';
import type { JiraTaskStatus } from './task-scheduler';
import type { jiraLead, lead } from './workflows';

export interface EmergencyControlsApiOptions {
  pool: Pool;
  temporal: Client;
  cancellationStore: ReturnType<typeof pgCancellationStore>;
  emergencyControlsStore: EmergencyControlsStore;
  allowSimulatedWrites?: boolean;
  supervisor?: string;
  decisionEvidenceBaseUrl?: string;
}

const projectKeyPattern = '^[A-Z][A-Z0-9_]{0,39}$';
const actorSchema = { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' };

interface ScopedControlBody {
  scope: ControlScope;
  projectKey?: string;
  actor: string;
  confirmation: string;
  reason?: string;
}

interface ResumeControlBody extends ScopedControlBody {
  defaultChoice?: ResumeChoice;
  taskChoices?: Record<string, ResumeChoice>;
  maxAdmitBatch?: number;
}

function parseActiveWorkflowIdentity(workflowId: string): { jiraKey: string; run: number; kind: 'lead' | 'jiraLead' } | null {
  const leadMatch = workflowId.match(/^lead\/([A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9})\/([1-9][0-9]{0,9})$/);
  if (leadMatch) {
    return { jiraKey: leadMatch[1], run: Number(leadMatch[2]), kind: 'lead' };
  }
  const jiraMatch = workflowId.match(/^jira-lead\/([A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9})\/([1-9][0-9]{0,9})$/);
  if (jiraMatch) {
    return { jiraKey: jiraMatch[1], run: Number(jiraMatch[2]), kind: 'jiraLead' };
  }
  return null;
}

function matchesScope(jiraKey: string, scope: ControlScope, scopeKey: string): boolean {
  if (scope === 'global') return true;
  return projectKeyFromJiraKey(jiraKey) === scopeKey;
}

async function discoverActiveRunsInScope(
  temporal: Client,
  cancellationStore: ReturnType<typeof pgCancellationStore>,
  scope: ControlScope,
  scopeKey: string,
): Promise<Array<{ jiraKey: string; run: number; workflowId: string; executionId: string; kind: 'lead' | 'jiraLead' }>> {
  const seen = new Set<string>();
  const discovered: Array<{ jiraKey: string; run: number; workflowId: string; executionId: string; kind: 'lead' | 'jiraLead' }> = [];

  const inspectWorkflow = async (jiraKey: string, run: number, workflowId: string) => {
    if (seen.has(workflowId)) return;
    if (!matchesScope(jiraKey, scope, scopeKey)) return;
    seen.add(workflowId);
    const parsed = parseActiveWorkflowIdentity(workflowId);
    const kind = parsed?.kind ?? 'lead';
    const handle = temporal.workflow.getHandle(workflowId);
    try {
      const description = await handle.describe();
      if (description.status.name === 'RUNNING') {
        discovered.push({ jiraKey, run, workflowId, executionId: description.runId, kind });
      }
    } catch (error) {
      if (!(error instanceof WorkflowNotFoundError)) throw error;
    }
  };

  for (const identity of await cancellationStore.activeLeadRuns()) {
    await inspectWorkflow(identity.jiraKey, identity.run, identity.workflowId);
  }

  for await (const execution of temporal.workflow.list({ query: 'ExecutionStatus="Running"' })) {
    const parsed = parseActiveWorkflowIdentity(execution.workflowId);
    if (parsed) {
      await inspectWorkflow(parsed.jiraKey, parsed.run, execution.workflowId);
    }
  }

  return discovered;
}

async function loadAdmissionContextFromDb(
  pool: Pool,
  emergencyControlsStore: EmergencyControlsStore,
  candidates: ReadonlyArray<QueuedIntakeTask>,
  maxAdmitBatch: number,
): Promise<QueuedIntakeAdmissionContext> {
  const activeHolds = await emergencyControlsStore.listActiveHolds();
  const globalHold = activeHolds.find((hold) => hold.scope === 'global') ?? null;
  const activeProjectHoldKeys = new Set<string>();
  for (const hold of activeHolds) {
    if (hold.scope === 'project') {
      activeProjectHoldKeys.add(hold.scopeKey);
    }
  }

  const cancelledRunKeys = new Set<string>();
  const unrecoveredKillSwitchTasks = new Set<string>();
  const readyProjects = new Set<string>();
  const projectWipLimits: Record<string, number> = {};
  const activeProjectWip: Record<string, number> = {};
  const budgetExhaustedScopes = new Set<string>();
  const blockerStatuses: Record<string, JiraTaskStatus> = {};

  const jiraKeys = [...new Set(candidates.map((item) => item.jiraKey))];
  const projectKeys = [...new Set(candidates.map((item) => item.projectKey))];

  if (jiraKeys.length > 0) {
    const cancelled = await pool.query<{ jira_key: string; run: number }>(
      `SELECT jira_key, run FROM run_cancellations WHERE jira_key = ANY($1::text[])`,
      [jiraKeys],
    );
    for (const row of cancelled.rows) {
      cancelledRunKeys.add(runIdentityKey({ jiraKey: row.jira_key, run: row.run }));
    }

    const unrecovered = await pool.query<{ jira_key: string }>(
      `SELECT DISTINCT jira_key FROM run_cancellations
       WHERE jira_key = ANY($1::text[])
         AND scope = 'kill-switch'
         AND recovered_at IS NULL`,
      [jiraKeys],
    );
    for (const row of unrecovered.rows) {
      unrecoveredKillSwitchTasks.add(row.jira_key);
    }
  }

  const blockerKeys = [...new Set(candidates.flatMap((item) => item.blockedBy))];
  if (blockerKeys.length > 0) {
    const blockers = await pool.query<{ jira_key: string; status: string }>(
      `SELECT jira_key, status FROM task_scheduler_jira_blockers WHERE jira_key = ANY($1::text[])`,
      [blockerKeys],
    );
    for (const row of blockers.rows) {
      blockerStatuses[row.jira_key] = row.status as JiraTaskStatus;
    }
  }

  const configRows = await pool.query<{ scope: string; scope_key: string; concurrency_limit: number }>(
    `SELECT scope, scope_key, concurrency_limit
       FROM task_scheduler_config
      WHERE scope IN ('global', 'project')`,
  );
  let globalWipLimit = 10;
  let defaultProjectWipLimit = 4;
  for (const row of configRows.rows) {
    if (row.scope === 'global' && row.scope_key === '') {
      globalWipLimit = row.concurrency_limit;
    } else if (row.scope === 'project' && row.scope_key === '') {
      defaultProjectWipLimit = row.concurrency_limit;
    } else if (row.scope === 'project' && row.scope_key) {
      projectWipLimits[row.scope_key] = row.concurrency_limit;
    }
  }
  for (const pKey of projectKeys) {
    if (!(pKey in projectWipLimits)) {
      projectWipLimits[pKey] = defaultProjectWipLimit;
    }
  }

  const activeRunsResult = await pool.query<{ jira_key: string }>(
    `SELECT ld.jira_key
       FROM lead_dispatches ld
       LEFT JOIN run_cancellations rc ON rc.jira_key = ld.jira_key AND rc.run = ld.run
       LEFT JOIN run_artifacts ra ON ra.jira_key = ld.jira_key AND ra.run = ld.run
      WHERE rc.jira_key IS NULL AND ra.jira_key IS NULL`,
  );
  const activeGlobalWip = Math.max(0, activeRunsResult.rows.length);
  for (const row of activeRunsResult.rows) {
    const pKey = projectKeyFromJiraKey(row.jira_key);
    activeProjectWip[pKey] = (activeProjectWip[pKey] ?? 0) + 1;
  }

  if (projectKeys.length > 0) {
    // Default projects not registered in `project_lifecycle` table (e.g., simulated runs) as ready;
    // registered projects must be lifecycle_status='ready' and intake_enabled=true.
    for (const pKey of projectKeys) readyProjects.add(pKey);
    const projectRows = await pool.query<{ project_key: string; lifecycle_status: string; intake_enabled: boolean }>(
      `SELECT project_key, lifecycle_status, intake_enabled FROM project_lifecycle WHERE project_key = ANY($1::text[])`,
      [projectKeys],
    ).catch((error) => {
      if ((error as { code?: string }).code === '42P01') return { rows: [] as Array<{ project_key: string; lifecycle_status: string; intake_enabled: boolean }> };
      throw error;
    });
    for (const row of projectRows.rows) {
      if (row.lifecycle_status !== 'ready' || !row.intake_enabled) {
        readyProjects.delete(row.project_key);
      }
    }

    const accountIds = ['global', ...projectKeys.map((key) => `project:${key}`)];
    const budgetRows = await pool.query<{
      account_id: string;
      cap_micros: string;
      spent_micros: string;
      reserved_micros: string;
    }>(
      `SELECT account_id, cap_micros::text, spent_micros::text, reserved_micros::text
         FROM budget_accounts
        WHERE account_id = ANY($1::text[])`,
      [accountIds],
    ).catch((error) => {
      if ((error as { code?: string }).code === '42P01') return { rows: [] as Array<{ account_id: string; cap_micros: string; spent_micros: string; reserved_micros: string }> };
      throw error;
    });
    for (const row of budgetRows.rows) {
      const remaining = Number(row.cap_micros) - Number(row.spent_micros) - Number(row.reserved_micros);
      if (remaining <= 0) {
        if (row.account_id === 'global') {
          budgetExhaustedScopes.add('global');
        } else if (row.account_id.startsWith('project:')) {
          budgetExhaustedScopes.add(row.account_id.slice('project:'.length));
        }
      }
    }
  }

  let providerQuotaBlocked = false;
  const quotaRows = await pool.query<{ status: string }>(
    `SELECT status FROM subscription_accounts`,
  ).catch((error) => {
    if ((error as { code?: string }).code === '42P01') return { rows: [] as Array<{ status: string }> };
    throw error;
  });
  if (quotaRows.rows.length > 0) {
    providerQuotaBlocked = !quotaRows.rows.some((row) => row.status === 'healthy' || row.status === 'degraded');
  }

  return {
    globalHold,
    activeProjectHoldKeys,
    cancelledRunKeys,
    unrecoveredKillSwitchTasks,
    readyProjects,
    blockerStatuses,
    activeGlobalWip,
    globalWipLimit,
    activeProjectWip,
    projectWipLimits,
    budgetExhaustedScopes,
    providerQuotaBlocked,
    admissionBatchSize: maxAdmitBatch,
  };
}

async function admitQueuedCandidates(
  options: EmergencyControlsApiOptions,
  scope: ControlScope,
  scopeKey: string,
  maxAdmitBatch: number,
) {
  const { pool, temporal, cancellationStore, emergencyControlsStore, supervisor, decisionEvidenceBaseUrl } = options;
  const queued = await emergencyControlsStore.listQueuedTasks({
    ...(scope === 'project' ? { projectKey: scopeKey } : {}),
    includeSettled: false,
  });
  if (queued.length === 0) {
    return {
      admittedTasks: [] as Array<{ jiraKey: string; run: number; workflowId: string }>,
      deferredTasks: [] as Array<{ jiraKey: string; run: number; status: string; reason: string }>,
    };
  }

  const context = await loadAdmissionContextFromDb(pool, emergencyControlsStore, queued, maxAdmitBatch);
  const candidates: Array<QueuedIntakeCandidate & { row: QueuedIntakeTask }> = queued.map((row) => ({
    jiraKey: row.jiraKey,
    run: row.run,
    projectKey: row.projectKey,
    priority: row.priority,
    priorityRank: row.priorityRank,
    blockedBy: row.blockedBy,
    enqueuedAt: row.enqueuedAt,
    row,
  }));

  const evaluation = evaluateQueuedIntakeAdmission(candidates, context);
  const admittedTasks: Array<{ jiraKey: string; run: number; workflowId: string }> = [];
  const deferredTasks: Array<{ jiraKey: string; run: number; status: string; reason: string }> = [];

  for (const item of evaluation.toAdmit) {
    const row = item.row;
    const key: RunKey = { jiraKey: row.jiraKey, run: row.run };
    if (row.source === 'jira-webhook' || row.source === 'jira-reconciliation') {
      const workflowId = `jira-lead/${key.jiraKey}/${key.run}`;
      await cancellationStore.registerLeadDispatch({ jiraKey: key.jiraKey, run: key.run, workflowId });
      try {
        const handle = await temporal.workflow.signalWithStart<typeof jiraLead>('jiraLead', {
          args: supervisor || decisionEvidenceBaseUrl ? [key, supervisor, decisionEvidenceBaseUrl] : [key],
          taskQueue,
          workflowId,
          workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
          signal: jiraDeliverySignal,
        });
        await emergencyControlsStore.markQueuedTaskAdmitted(key, workflowId, handle.signaledRunId);
        admittedTasks.push({ jiraKey: key.jiraKey, run: key.run, workflowId });
      } catch (error) {
        if (error instanceof WorkflowExecutionAlreadyStartedError) {
          await emergencyControlsStore.markQueuedTaskAdmitted(key, workflowId, 'existing');
          admittedTasks.push({ jiraKey: key.jiraKey, run: key.run, workflowId });
        } else {
          deferredTasks.push({
            jiraKey: key.jiraKey,
            run: key.run,
            status: 'deferred',
            reason: `Admission dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
      continue;
    }

    if (!options.allowSimulatedWrites) {
      await emergencyControlsStore.updateQueuedTaskStatus(key, 'deferred', SIMULATED_WRITES_DISABLED_MESSAGE);
      deferredTasks.push({
        jiraKey: key.jiraKey,
        run: key.run,
        status: 'deferred',
        reason: SIMULATED_WRITES_DISABLED_MESSAGE,
      });
      continue;
    }

    const simulation = {
      ...(row.payload as Record<string, unknown>),
      jiraKey: key.jiraKey,
      run: key.run,
    } as Simulation;
    const workflowId = workflowIdFor(key);
    await cancellationStore.registerLeadDispatch({ jiraKey: key.jiraKey, run: key.run, workflowId });
    try {
      const effectiveSupervisor = simulation.supervisor ?? supervisor;
      const handle = await temporal.workflow.start<typeof lead>('lead', {
        args: effectiveSupervisor ? [simulation, effectiveSupervisor, decisionEvidenceBaseUrl] : [simulation],
        taskQueue,
        workflowId,
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
      });
      await emergencyControlsStore.markQueuedTaskAdmitted(key, workflowId, handle.firstExecutionRunId);
      admittedTasks.push({ jiraKey: key.jiraKey, run: key.run, workflowId });
    } catch (error) {
      if (error instanceof WorkflowExecutionAlreadyStartedError) {
        await emergencyControlsStore.markQueuedTaskAdmitted(key, workflowId, 'existing');
        admittedTasks.push({ jiraKey: key.jiraKey, run: key.run, workflowId });
      } else {
        await cancellationStore.deleteLeadDispatch(key);
        deferredTasks.push({
          jiraKey: key.jiraKey,
          run: key.run,
          status: 'deferred',
          reason: `Admission dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  }

  for (const rem of evaluation.remaining) {
    await emergencyControlsStore.updateQueuedTaskStatus(
      { jiraKey: rem.task.jiraKey, run: rem.task.run },
      rem.status,
      rem.reason,
    );
    deferredTasks.push({
      jiraKey: rem.task.jiraKey,
      run: rem.task.run,
      status: rem.status,
      reason: rem.reason,
    });
  }

  return { admittedTasks, deferredTasks };
}

export const registerEmergencyControlsApi: FastifyPluginAsync<EmergencyControlsApiOptions> = async (app, options) => {
  const { pool, temporal, cancellationStore, emergencyControlsStore, supervisor, decisionEvidenceBaseUrl } = options;

  const scopedBodySchema = {
    type: 'object',
    required: ['scope', 'actor', 'confirmation'],
    additionalProperties: false,
    properties: {
      scope: { type: 'string', enum: controlScopes },
      projectKey: { type: 'string', pattern: projectKeyPattern },
      actor: actorSchema,
      confirmation: { type: 'string', minLength: 1, maxLength: 200 },
      reason: { type: 'string', minLength: 1, maxLength: 500 },
    },
  };

  const resumeBodySchema = {
    type: 'object',
    required: ['scope', 'actor', 'confirmation'],
    additionalProperties: false,
    properties: {
      scope: { type: 'string', enum: controlScopes },
      projectKey: { type: 'string', pattern: projectKeyPattern },
      actor: actorSchema,
      confirmation: { type: 'string', minLength: 1, maxLength: 200 },
      reason: { type: 'string', minLength: 1, maxLength: 500 },
      defaultChoice: { type: 'string', enum: resumeChoices },
      taskChoices: {
        type: 'object',
        additionalProperties: { type: 'string', enum: resumeChoices },
      },
      maxAdmitBatch: { type: 'integer', minimum: 1, maximum: 50 },
    },
  };

  function validateScopeAndConfirmation(
    action: 'pause-intake' | 'emergency-pause' | 'emergency-stop' | 'resume',
    body: ScopedControlBody,
  ): { ok: true; scopeKey: string } | { ok: false; message: string } {
    if (body.scope === 'project' && !body.projectKey?.trim()) {
      return { ok: false, message: 'projectKey is required when scope is project' };
    }
    const scopeKey = normalizeScopeKey(body.scope, body.projectKey);
    if (!isValidConfirmation(action, body.scope, scopeKey, body.confirmation)) {
      const expected = controlConfirmationPhrase(action, body.scope, scopeKey);
      return { ok: false, message: `Action ${action} requires exact confirmation: ${expected}` };
    }
    return { ok: true, scopeKey };
  }

  const stepControls = pgStepControlsStore(pool);
  app.get<{ Querystring: { projectKey?: string } }>('/api/emergency-controls/steps', {
    schema: { querystring: {
      type: 'object', additionalProperties: false,
      properties: { projectKey: { type: 'string', pattern: projectKeyPattern } },
    } },
  }, async (request, reply) => {
    const allowed = allowedProjectsForRequest(request);
    const projectKey = request.query.projectKey;
    if (projectKey && allowed && allowed !== 'all' && !allowed.has(projectKey)) {
      return reply.code(403).send({ message: 'Project access denied' });
    }
    return stepControls.status(projectKey, allowed && allowed !== 'all' ? allowed : undefined);
  });

  app.post<{ Body: ScopedControlBody & { step: Step; disabled: boolean } }>('/api/emergency-controls/steps', {
    schema: { body: {
      ...scopedBodySchema,
      required: [...scopedBodySchema.required, 'step', 'disabled'],
      properties: {
        ...scopedBodySchema.properties,
        step: { type: 'string', enum: steps },
        disabled: { type: 'boolean' },
      },
    } },
  }, async (request, reply) => {
    const { scope, projectKey, step, disabled, confirmation, reason } = request.body;
    if (scope === 'project' && !projectKey) return reply.code(400).send({ message: 'projectKey is required for Project step controls' });
    if (scope === 'global' && projectKey) return reply.code(400).send({ message: 'Global step controls must not specify a Project' });
    const scopeKey = normalizeScopeKey(scope, projectKey);
    const expected = stepConfirmation(scope, scopeKey, step, disabled);
    if (confirmation !== expected) return reply.code(400).send({ message: `Exact confirmation required: ${expected}` });
    return stepControls.change({ scope, scopeKey, step, disabled, actor: verifiedActor(request, request.body.actor),
      ...(reason?.trim() ? { reason: reason.trim() } : {}) });
  });

  app.get<{ Querystring: { projectKey?: string } }>('/api/emergency-controls/status', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          projectKey: { type: 'string', pattern: projectKeyPattern },
        },
      },
    },
  }, async (request) => {
    const allowed = allowedProjectsForRequest(request);
    const requestedProject = request.query.projectKey?.trim().toUpperCase();
    const canViewProject = (key: string) => (!requestedProject || requestedProject === key)
      && (!allowed || allowed === 'all' || allowed.has(key));
    const unrestricted = !requestedProject && (!allowed || allowed === 'all');
    const activeHoldsBefore = await emergencyControlsStore.listActiveHolds();
    for (const hold of activeHoldsBefore) {
      if (hold.holdType === 'emergency-pause' && hold.status === 'pausing' && (hold.scope === 'global' || canViewProject(hold.scopeKey))) {
        await emergencyControlsStore.refreshEmergencyPauseStatus(hold.scope, hold.scope === 'project' ? hold.scopeKey : undefined);
      }
    }

    const activeHolds = await emergencyControlsStore.listActiveHolds();
    const globalHold = activeHolds.find((hold) => hold.scope === 'global') ?? null;
    const projectHolds = activeHolds.filter((hold) => hold.scope === 'project' && canViewProject(hold.scopeKey));

    const projectSet = new Set<string>();
    if (requestedProject && canViewProject(requestedProject)) projectSet.add(requestedProject);
    for (const hold of projectHolds) projectSet.add(hold.scopeKey);

    const projectRows = await pool.query<{ project_key: string }>('SELECT project_key FROM project_lifecycle ORDER BY project_key ASC');
    for (const row of projectRows.rows) if (canViewProject(row.project_key)) projectSet.add(row.project_key);

    const pausedRuns = (await emergencyControlsStore.listPausedRuns({
      ...(request.query.projectKey ? { projectKey: request.query.projectKey.trim().toUpperCase() } : {}),
      includeResumed: false,
    })).filter(run => canViewProject(run.projectKey));
    for (const run of pausedRuns) projectSet.add(run.projectKey);

    const queuedTasks = (await emergencyControlsStore.listQueuedTasks({
      ...(request.query.projectKey ? { projectKey: request.query.projectKey.trim().toUpperCase() } : {}),
      includeSettled: false,
    })).filter(task => canViewProject(task.projectKey));
    for (const task of queuedTasks) projectSet.add(task.projectKey);

    const effectiveProjects = [...projectSet]
      .sort()
      .map((projectKey) => {
        const projectHold = projectHolds.find((hold) => hold.scopeKey === projectKey) ?? null;
        return resolveEffectiveProjectControl(projectKey, globalHold, projectHold);
      });

    // Global hold is authoritative for every visible Project, but global audit
    // details can reference other Projects' Runs. Only unrestricted callers may
    // read global events; scoped callers see only events for visible Projects.
    const recentEvents = (await emergencyControlsStore.listRecentEvents(30))
      .filter(event => unrestricted || (event.scope === 'project' && canViewProject(event.scopeKey)));

    return {
      globalHold,
      projectHolds,
      effectiveProjects,
      pausedRuns,
      queuedTasks,
      recentEvents,
    };
  });

  app.post<{ Body: ScopedControlBody }>('/api/emergency-controls/pause-intake', {
    schema: { body: scopedBodySchema },
  }, async (request, reply) => {
    const check = validateScopeAndConfirmation('pause-intake', request.body);
    if (!check.ok) return reply.code(400).send({ message: check.message });

    const actor = request.body.actor.trim();
    const reason = request.body.reason?.trim();
    const hold = await emergencyControlsStore.activateHold({
      scope: request.body.scope,
      projectKey: request.body.projectKey,
      holdType: 'pause-intake',
      actor,
      ...(reason ? { reason } : {}),
    });

    if (hold.holdType !== 'pause-intake') return reply.code(409).send({ message: 'A stronger emergency hold remains active', hold });

    await emergencyControlsStore.recordControlAction({
      actionId: typeof request.headers['idempotency-key'] === 'string' && request.headers['idempotency-key'].trim()
        ? `pause-intake:${request.headers['idempotency-key'].trim().slice(0, 150)}`
        : randomUUID(),
      action: 'pause-intake',
      actor,
      ...(reason ? { reason } : {}),
      detail: { scope: hold.scope, scopeKey: hold.scopeKey, holdType: hold.holdType },
    });

    return reply.code(200).send({
      status: 'intake-paused',
      hold,
    });
  });

  app.post<{ Body: ScopedControlBody }>('/api/emergency-controls/emergency-pause', {
    schema: { body: scopedBodySchema },
  }, async (request, reply) => {
    const check = validateScopeAndConfirmation('emergency-pause', request.body);
    if (!check.ok) return reply.code(400).send({ message: check.message });

    const actor = request.body.actor.trim();
    const reason = request.body.reason?.trim();
    const hold = await emergencyControlsStore.activateHold({
      scope: request.body.scope,
      projectKey: request.body.projectKey,
      holdType: 'emergency-pause',
      actor,
      ...(reason ? { reason } : {}),
    });

    if (hold.holdType !== 'emergency-pause') return reply.code(409).send({ message: 'Emergency Stop remains active', hold });

    const activeRuns = await discoverActiveRunsInScope(temporal, cancellationStore, request.body.scope, check.scopeKey);
    const requestedAt = new Date().toISOString();
    const affectedRuns: Array<{ jiraKey: string; run: number; workflowId: string }> = [];

    for (const activeRun of activeRuns) {
      await emergencyControlsStore.recordPausedRunRequest({
        jiraKey: activeRun.jiraKey,
        run: activeRun.run,
        workflowId: activeRun.workflowId,
        executionId: activeRun.executionId,
        holdScope: request.body.scope,
        holdScopeKey: check.scopeKey,
        actor,
        ...(reason ? { reason } : {}),
      });
      try {
        const handle = temporal.workflow.getHandle(activeRun.workflowId, activeRun.executionId);
        await handle.signal(emergencyPauseSignalName, {
          scope: request.body.scope,
          scopeKey: check.scopeKey,
          actor,
          ...(reason ? { reason } : {}),
          requestedAt,
        });
        affectedRuns.push({ jiraKey: activeRun.jiraKey, run: activeRun.run, workflowId: activeRun.workflowId });
      } catch (error) {
        if (!(error instanceof WorkflowNotFoundError)) throw error;
      }
    }

    const refreshedHold = await emergencyControlsStore.refreshEmergencyPauseStatus(
      request.body.scope,
      request.body.scope === 'project' ? check.scopeKey : undefined,
    );

    await emergencyControlsStore.recordControlAction({
      actionId: typeof request.headers['idempotency-key'] === 'string' && request.headers['idempotency-key'].trim()
        ? `emergency-pause:${request.headers['idempotency-key'].trim().slice(0, 150)}`
        : randomUUID(),
      action: 'emergency-pause',
      actor,
      ...(reason ? { reason } : {}),
      detail: {
        scope: request.body.scope,
        scopeKey: check.scopeKey,
        affectedRuns: affectedRuns.map((item) => item.workflowId),
        holdStatus: refreshedHold?.status ?? 'pausing',
      },
    });

    return reply.code(202).send({
      status: refreshedHold?.status === 'paused' ? 'emergency-paused' : 'emergency-pausing',
      hold: refreshedHold,
      affectedRuns,
      affectedCount: affectedRuns.length,
    });
  });

  app.post<{ Body: ScopedControlBody }>('/api/emergency-controls/emergency-stop', {
    schema: { body: scopedBodySchema },
  }, async (request, reply) => {
    const check = validateScopeAndConfirmation('emergency-stop', request.body);
    if (!check.ok) return reply.code(400).send({ message: check.message });

    const actor = request.body.actor.trim();
    const reason = request.body.reason?.trim();
    const hold = await emergencyControlsStore.activateHold({
      scope: request.body.scope,
      projectKey: request.body.projectKey,
      holdType: 'emergency-stop',
      actor,
      ...(reason ? { reason } : {}),
    });

    if (request.body.scope === 'global') {
      await cancellationStore.escalateIncompleteRunCancellationsToKillSwitch();
    }

    const activeRuns = await discoverActiveRunsInScope(temporal, cancellationStore, request.body.scope, check.scopeKey);
    const cancelledWorkflows: string[] = [];

    for (const activeRun of activeRuns) {
      const requested = await cancellationStore.requestCancellation({
        jiraKey: activeRun.jiraKey,
        run: activeRun.run,
        workflowId: activeRun.workflowId,
        executionId: activeRun.executionId,
        actor,
        ...(reason ? { reason } : {}),
        scope: 'kill-switch',
      });
      if (requested.duplicate && requested.record.scope === 'run') {
        await cancellationStore.escalateCancellationToKillSwitch({ jiraKey: activeRun.jiraKey, run: activeRun.run });
      }
      try {
        const handle = temporal.workflow.getHandle(activeRun.workflowId, activeRun.executionId);
        await handle.cancel();
        cancelledWorkflows.push(activeRun.workflowId);
      } catch (error) {
        if (!(error instanceof WorkflowNotFoundError)) throw error;
        if (!requested.duplicate) {
          await cancellationStore.deleteCancellation({ jiraKey: activeRun.jiraKey, run: activeRun.run });
        }
      }
    }

    await emergencyControlsStore.recordControlAction({
      actionId: typeof request.headers['idempotency-key'] === 'string' && request.headers['idempotency-key'].trim()
        ? `emergency-stop:${request.headers['idempotency-key'].trim().slice(0, 150)}`
        : randomUUID(),
      action: 'emergency-stop',
      actor,
      ...(reason ? { reason } : {}),
      detail: {
        scope: hold.scope,
        scopeKey: hold.scopeKey,
        cancelledWorkflows,
      },
    });

    return reply.code(202).send({
      status: 'emergency-stop-requested',
      hold,
      cancelledWorkflows,
      cancelledCount: cancelledWorkflows.length,
    });
  });

  app.post<{ Body: ResumeControlBody }>('/api/emergency-controls/resume', {
    schema: { body: resumeBodySchema },
  }, async (request, reply) => {
    const check = validateScopeAndConfirmation('resume', request.body);
    if (!check.ok) return reply.code(400).send({ message: check.message });

    const actor = request.body.actor.trim();
    const reason = request.body.reason?.trim();
    const defaultChoice: ResumeChoice = request.body.defaultChoice ?? 'resume-from-checkpoint';
    const taskChoices = request.body.taskChoices ?? {};
    const maxAdmitBatch = request.body.maxAdmitBatch ?? 3;

    const activeHolds = await emergencyControlsStore.listActiveHolds();
    const globalHold = activeHolds.find((hold) => hold.scope === 'global') ?? null;
    const projectHold = request.body.scope === 'project'
      ? (activeHolds.find((hold) => hold.scope === 'project' && hold.scopeKey === check.scopeKey) ?? null)
      : null;

    const pausedRunsInScope = await emergencyControlsStore.listPausedRuns({
      ...(request.body.scope === 'project' ? { projectKey: check.scopeKey } : {}),
      includeResumed: false,
    });

    const eligibility = canResumeScope(
      request.body.scope,
      check.scopeKey,
      globalHold,
      projectHold,
      pausedRunsInScope.length,
    );
    if (!eligibility.allowed) {
      return reply.code(409).send({ message: eligibility.reason });
    }

    const liftedHold = await emergencyControlsStore.liftHold({
      scope: request.body.scope,
      projectKey: request.body.projectKey,
      actor,
      ...(reason ? { reason } : {}),
    });

    const cancelledRunKeys = new Set<string>();
    for (const pausedRun of pausedRunsInScope) {
      if (await cancellationStore.readCancellation({ jiraKey: pausedRun.jiraKey, run: pausedRun.run })) {
        cancelledRunKeys.add(runIdentityKey({ jiraKey: pausedRun.jiraKey, run: pausedRun.run }));
      }
    }

    const remainingActiveProjectHoldKeys = new Set<string>();
    for (const hold of await emergencyControlsStore.listActiveHolds()) {
      if (hold.scope === 'project' && hold.holdType !== 'pause-intake') {
        remainingActiveProjectHoldKeys.add(hold.scopeKey);
      }
    }

    const taskOverrides: ResumeTaskOverride[] = [];
    for (const [overrideKey, choice] of Object.entries(taskChoices)) {
      const hashMatch = overrideKey.match(/^([A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9})#([1-9][0-9]{0,9})$/);
      if (hashMatch) {
        taskOverrides.push({ jiraKey: hashMatch[1], run: Number(hashMatch[2]), choice });
      } else {
        for (const pausedRun of pausedRunsInScope) {
          if (pausedRun.jiraKey === overrideKey) {
            taskOverrides.push({ jiraKey: pausedRun.jiraKey, run: pausedRun.run, choice });
          }
        }
      }
    }

    const resumePlan = resolveResumeChoicesForRuns({
      scope: request.body.scope,
      scopeKey: check.scopeKey,
      pausedRuns: pausedRunsInScope.map((item) => ({
        jiraKey: item.jiraKey,
        run: item.run,
        projectKey: item.projectKey,
        workflowId: item.workflowId,
        status: item.status,
      })),
      cancelledRunKeys,
      activeProjectHoldKeys: remainingActiveProjectHoldKeys,
      defaultChoice,
      taskOverrides,
    });

    const resumedAt = new Date().toISOString();
    const resumedRuns: Array<{ jiraKey: string; run: number; choice: ResumeChoice }> = [];
    const restartedRuns: Array<{ jiraKey: string; previousRun: number; newRun: number; workflowId: string }> = [];
    const skippedRestarts: Array<{ jiraKey: string; run: number; reason: string }> = [];

    for (const action of resumePlan.actions) {
      const pausedRow = pausedRunsInScope.find((row) => row.jiraKey === action.jiraKey && row.run === action.run);
      if (!pausedRow) continue;

      if (action.choice === 'keep-paused') {
        continue;
      }

      if (action.choice === 'restart-from-beginning') {
        const currentHolds = await emergencyControlsStore.listActiveHolds();
        if (currentHolds.some(hold => hold.scope === 'global' || hold.scopeKey === action.projectKey)) {
          skippedRestarts.push({ jiraKey: action.jiraKey, run: action.run, reason: 'New Runs remain blocked by an active intake or emergency hold' });
          continue;
        }
        const nextRun = action.run + 1;
        const parsed = parseActiveWorkflowIdentity(pausedRow.workflowId);
        const newKey: RunKey = { jiraKey: action.jiraKey, run: nextRun };
        if (parsed?.kind === 'jiraLead') {
          skippedRestarts.push({
            jiraKey: action.jiraKey,
            run: action.run,
            reason: `Jira-backed Run kept paused: choose restart-from-plan to restart in place, or cancel Run ${action.run} first (to release its scheduler slot) before updating Jira Run to ${nextRun} and returning the issue to Ready`,
          });
          continue;
        }
        if (!options.allowSimulatedWrites) {
          skippedRestarts.push({
            jiraKey: action.jiraKey,
            run: action.run,
            reason: SIMULATED_WRITES_DISABLED_MESSAGE,
          });
          continue;
        }
        const newWorkflowId = workflowIdFor(newKey);
        const newInput: Simulation = { jiraKey: newKey.jiraKey, run: newKey.run };
        await cancellationStore.registerLeadDispatch({ jiraKey: newKey.jiraKey, run: newKey.run, workflowId: newWorkflowId });
        await temporal.workflow.start<typeof lead>('lead', {
          args: supervisor ? [newInput, supervisor, decisionEvidenceBaseUrl] : [newInput],
          taskQueue,
          workflowId: newWorkflowId,
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
        });

        await emergencyControlsStore.markPausedRunResumed({
          jiraKey: action.jiraKey,
          run: action.run,
          actor,
          choice: 'restart-from-beginning',
          restartedRun: nextRun,
        });

        try {
          const oldHandle = pausedRow.executionId
            ? temporal.workflow.getHandle(pausedRow.workflowId, pausedRow.executionId)
            : temporal.workflow.getHandle(pausedRow.workflowId);
          await oldHandle.signal(emergencyResumeSignalName, {
            choice: 'restart-from-beginning',
            actor,
            ...(reason ? { reason } : {}),
            resumedAt,
          });
        } catch (error) {
          if (!(error instanceof WorkflowNotFoundError)) throw error;
        }

        restartedRuns.push({ jiraKey: action.jiraKey, previousRun: action.run, newRun: nextRun, workflowId: newWorkflowId });
        resumedRuns.push({ jiraKey: action.jiraKey, run: action.run, choice: action.choice });
        continue;
      }

      await emergencyControlsStore.markPausedRunResumed({
        jiraKey: action.jiraKey,
        run: action.run,
        actor,
        choice: action.choice,
      });

      try {
        const handle = pausedRow.executionId
          ? temporal.workflow.getHandle(pausedRow.workflowId, pausedRow.executionId)
          : temporal.workflow.getHandle(pausedRow.workflowId);
        await handle.signal(emergencyResumeSignalName, {
          choice: action.choice,
          actor,
          ...(reason ? { reason } : {}),
          resumedAt,
        });
      } catch (error) {
        if (!(error instanceof WorkflowNotFoundError)) throw error;
      }

      resumedRuns.push({ jiraKey: action.jiraKey, run: action.run, choice: action.choice });
    }

    const admission = await admitQueuedCandidates(options, request.body.scope, check.scopeKey, maxAdmitBatch);

    await emergencyControlsStore.recordControlAction({
      actionId: typeof request.headers['idempotency-key'] === 'string' && request.headers['idempotency-key'].trim()
        ? `resume:${request.headers['idempotency-key'].trim().slice(0, 150)}`
        : randomUUID(),
      action: 'resume',
      actor,
      ...(reason ? { reason } : {}),
      detail: {
        scope: request.body.scope,
        scopeKey: check.scopeKey,
        defaultChoice,
        resumedRuns,
        restartedRuns,
        skippedRestarts,
        preservedByProjectHold: resumePlan.preservedByProjectHold,
        rejectedCancelled: resumePlan.rejectedCancelled,
        admittedCount: admission.admittedTasks.length,
        deferredCount: admission.deferredTasks.length,
      },
    });

    return reply.code(200).send({
      status: 'resumed',
      liftedHold,
      resumedRuns,
      restartedRuns,
      skippedRestarts,
      preservedByProjectHold: resumePlan.preservedByProjectHold,
      rejectedCancelled: resumePlan.rejectedCancelled,
      admittedTasks: admission.admittedTasks,
      deferredTasks: admission.deferredTasks,
    });
  });

  app.post<{ Body: { scope: ControlScope; projectKey?: string; maxAdmitBatch?: number } }>(
    '/api/emergency-controls/admit-queued',
    {
      schema: {
        body: {
          type: 'object',
          required: ['scope'],
          additionalProperties: false,
          properties: {
            scope: { type: 'string', enum: controlScopes },
            projectKey: { type: 'string', pattern: projectKeyPattern },
            maxAdmitBatch: { type: 'integer', minimum: 1, maximum: 50 },
          },
        },
      },
    },
    async (request, reply) => {
      if (request.body.scope === 'project' && !request.body.projectKey?.trim()) {
        return reply.code(400).send({ message: 'projectKey is required when scope is project' });
      }
      const scopeKey = normalizeScopeKey(request.body.scope, request.body.projectKey);
      const admission = await admitQueuedCandidates(
        options,
        request.body.scope,
        scopeKey,
        request.body.maxAdmitBatch ?? 3,
      );
      return reply.code(200).send({
        status: 'admission-evaluated',
        scope: request.body.scope,
        scopeKey,
        ...admission,
      });
    },
  );
};
