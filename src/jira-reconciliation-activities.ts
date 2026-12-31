import { jiraIssueTracker, syncTrackerStepComments } from './task-tracker';
import { ApplicationFailure } from '@temporalio/activity';
import {
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdReusePolicy,
  WorkflowNotFoundError,
  type Client,
} from '@temporalio/client';
import { jiraDeliverySignal, taskQueue, workflowIdFor, type RunIdentity, type Step } from './contracts';
import { descriptionToText } from './jira-task-input';
import {
  planIssueReconciliation,
  deriveAuthoritativeJiraStatus,
  type CanonicalJiraStatus,
  type ReconciliationIssueSnapshot,
  type TemporalRunState,
  type TemporalWorkflowStatusName,
} from './jira-reconciliation';
import type {
  JiraReconciliationStore,
  JiraCorrectionStore,
  ManagedJiraProject,
  ReconciliationSummary,
  RunDbReconciliationState,
} from './jira-reconciliation-store';
import { jiraEditSignalName } from './run-recovery';
import { enqueueJiraRun, extractJiraIssueScheduling } from './jira-scheduler-intake';
import { jiraSchedulerStatus, isRunNumber, jiraKeyPattern } from './jira-webhook';
import { chooseJiraIntakeRun } from './jira-run-allocation';
import { findVerifiedReopen } from './jira-reopen-changelog';
import type { TaskSchedulerStore } from './task-scheduler-store';

export interface JiraReconciliationConfig {
  runField: string;
  stepField: string;
  temporalUi: string;
  authorization: string;
  cloudId?: string;
  namespace?: string;
  supervisor?: string;
  evidenceBaseUrl?: string;
}

export interface JiraReconciliationInput {
  trigger?: string;
  scheduleId?: string;
  workflowId?: string;
  jiraKey?: string;
}

export interface JiraReconciliationResult {
  reconciliationId: string | null;
  status: 'succeeded' | 'skipped';
  reason?: string;
  summary: ReconciliationSummary;
}

interface JiraSearchIssue {
  id?: string;
  key?: string;
  fields?: {
    project?: { key?: string };
    status?: { name?: string };
    labels?: unknown;
    description?: unknown;
    [field: string]: unknown;
  };
}

interface JiraSearchPage {
  issues?: JiraSearchIssue[];
  nextPageToken?: string;
  isLast?: boolean;
  startAt?: number;
  total?: number;
}

interface CommentPage {
  total: number;
  comments: {
    id: string;
    properties?: { key: string; value: unknown }[];
  }[];
}

const commentProperty = 'pc-erwin-run';

class JiraHttpError extends Error {
  constructor(readonly status: number, readonly retryAfter: string | null) {
    super(`Jira reconciliation request failed (HTTP ${status})`);
  }
}

class JiraConnectionUnavailable extends Error {
  constructor() {
    super('Jira reconciliation request failed before connecting');
  }
}

function classifyJiraError(error: unknown): never {
  if (error instanceof JiraHttpError) {
    if ([408, 429].includes(error.status) || error.status >= 500) {
      const seconds = Number(error.retryAfter);
      if (Number.isFinite(seconds) && seconds > 0) {
        throw ApplicationFailure.create({
          message: error.message,
          type: 'JiraTransientOutage',
          nextRetryDelay: seconds * 1000,
        });
      }
      throw error;
    }
    throw ApplicationFailure.nonRetryable(error.message, 'JiraRequestRejected');
  }
  throw error;
}

function isWorkflowNotFound(error: unknown): boolean {
  if (error instanceof WorkflowNotFoundError) return true;
  if (error && typeof error === 'object' && 'name' in error && error.name === 'WorkflowNotFoundError') {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /workflow not found|not found/i.test(message);
}

function extractDescriptionText(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  return descriptionToText(raw);
}

function emptySummary(): ReconciliationSummary {
  return {
    projectsChecked: 0,
    issuesChecked: 0,
    intakeStarted: 0,
    statusCorrected: 0,
    cancellationsSynced: 0,
    editsReconciled: 0,
    skipped: 0,
    alreadyInSync: 0,
  };
}

export function createJiraReconciliationActivities(deps: {
  config: JiraReconciliationConfig | null;
  store: Pick<
    JiraReconciliationStore,
    | 'listManagedProjects'
    | 'startRun'
    | 'finishRun'
    | 'recordAction'
    | 'readRunDbState'
    | 'recordCancellation'
    | 'recordDescriptionEditSignaled'
    | 'registerLeadDispatch'
    | 'reserveComment'
    | 'releaseComment'
    | 'previewRepair'
    | 'settleRepair'
    | 'recordCorrection'
  > & Partial<Pick<JiraReconciliationStore, 'withAllocationLock' | 'withCorrectionLock' | 'trackerProgress'>>;
  temporal: Pick<Client, 'workflow'>;
  send?: typeof fetch;
  schedulerStore?: TaskSchedulerStore;
}) {
  const send = deps.send ?? fetch;

  function projectRoot(project: ManagedJiraProject, config: JiraReconciliationConfig): string {
    const cloudId = project.cloudId ?? config.cloudId;
    return cloudId ? `https://api.atlassian.com/ex/jira/${cloudId}` : project.baseUrl.replace(/\/$/, '');
  }

  function jiraRequest(project: ManagedJiraProject, config: JiraReconciliationConfig) {
    const root = projectRoot(project, config);
    return async <T = unknown>(
      path: string,
      method = 'GET',
      body?: unknown,
      allowMissing = false,
    ): Promise<T> => {
      const url = new URL(`${root}${path}`);
      let response: Response;
      try {
        response = await send(url, {
          method,
          redirect: 'error',
          signal: AbortSignal.timeout(8_000),
          headers: {
            Authorization: config.authorization,
            Accept: 'application/json',
            ...(body !== undefined && { 'Content-Type': 'application/json' }),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
      } catch (error) {
        const code = (error as { cause?: { code?: string } } | null)?.cause?.code;
        if (code && ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) {
          throw new JiraConnectionUnavailable();
        }
        throw new Error('Jira reconciliation request failed before a response was received');
      }
      if (allowMissing && response.status === 404) return null as T;
      if (!response.ok) throw new JiraHttpError(response.status, response.headers.get('retry-after'));
      return (method === 'GET' ? await response.json() : undefined) as T;
    };
  }

  async function searchProjectIssues(
    project: ManagedJiraProject,
    config: JiraReconciliationConfig,
    jiraKey?: string,
  ): Promise<ReconciliationIssueSnapshot[]> {
    const request = jiraIssueTracker(jiraRequest(project, config));
    const fields = ['project', 'status', 'labels', 'description', 'priority', 'issuelinks', 'created', 'updated', config.runField, config.stepField].join(',');
    const issues: ReconciliationIssueSnapshot[] = [];
    let nextPageToken: string | undefined;

    for (let pageIndex = 0; pageIndex < 50; pageIndex += 1) {
      const params = new URLSearchParams({
        jql: `project = "${project.projectKey}"${jiraKey && jiraKeyPattern.test(jiraKey) ? ` AND key = "${jiraKey}"` : ''} ORDER BY updated DESC`,
        fields,
        maxResults: '100',
      });
      if (nextPageToken) params.set('nextPageToken', nextPageToken);
      const page = await request.search<JiraSearchPage>(params.toString());
      for (const raw of page.issues ?? []) {
        if (typeof raw.key !== 'string') continue;
        const rawFields = raw.fields ?? {};
        const labels = Array.isArray(rawFields.labels)
          ? rawFields.labels.filter((item): item is string => typeof item === 'string')
          : [];
        const stepValue = rawFields[config.stepField];
        const scheduling = extractJiraIssueScheduling(raw);
        issues.push({
          jiraKey: raw.key,
          projectKey: rawFields.project?.key ?? project.projectKey,
          statusName: rawFields.status?.name ?? '',
          schedulerStatus: jiraSchedulerStatus(rawFields.status),
          labels,
          run: rawFields[config.runField],
          step: typeof stepValue === 'string' && stepValue.trim() ? stepValue.trim() : null,
          description: extractDescriptionText(rawFields.description),
          priority: scheduling.priority,
          readyAt: scheduling.readyAt,
          blockedBy: scheduling.blockedBy,
          blockerStatuses: scheduling.blockerStatuses,
        });
      }
      if (page.isLast !== false || !page.nextPageToken) break;
      nextPageToken = page.nextPageToken;
    }

    return issues;
  }

  async function describeWorkflowForRun(
    jiraKey: string,
    run: number,
  ): Promise<{ workflowId: string; executionId: string; status: TemporalWorkflowStatusName; closeTime?: Date } | null> {
    const candidates = [`jira-lead/${jiraKey}/${run}`, workflowIdFor({ jiraKey, run })];
    for (const candidate of candidates) {
      try {
        const desc = await deps.temporal.workflow.getHandle(candidate).describe();
        return {
          workflowId: candidate,
          executionId: desc.runId,
          status: desc.status.name as TemporalWorkflowStatusName,
          closeTime: desc.closeTime,
        };
      } catch (error) {
        if (!isWorkflowNotFound(error)) throw error;
      }
    }
    return null;
  }

  async function upsertReconciliationComment(
    request: ReturnType<typeof jiraRequest>,
    run: RunIdentity,
    targetStatus: CanonicalJiraStatus,
    targetStep: Step | null,
    config: JiraReconciliationConfig,
    correctionStore: JiraCorrectionStore,
  ): Promise<void> {
    const namespace = config.namespace ?? 'default';
    const outputUrl = `${config.temporalUi}/namespaces/${encodeURIComponent(namespace)}/workflows/`
      + `${encodeURIComponent(run.workflowId)}/${encodeURIComponent(run.executionId)}/history`;
    const stepLabel = targetStep ?? 'intake';
    const properties = [{ key: commentProperty, value: { workflowId: run.workflowId } }];
    const comment = {
      body: {
        type: 'doc',
        version: 1,
        content: [{
          type: 'paragraph',
          content: [
            { type: 'text', text: `Erwin Run ${run.run} — ${targetStatus} | ${stepLabel} | Reconciled from Temporal. ` },
            { type: 'text', text: 'Lead Run history', marks: [{ type: 'link', attrs: { href: outputUrl } }] },
          ],
        }],
      },
      properties,
    };

    const issuePath = `/rest/api/3/issue/${encodeURIComponent(run.jiraKey)}`;
    for (let startAt = 0;;) {
      const page = await request<CommentPage>(`${issuePath}/comment?expand=properties&maxResults=100&startAt=${startAt}`);
      const match = page.comments.find(({ properties: props }) => props?.some(({ key, value }) =>
        key === commentProperty && value !== null && typeof value === 'object'
        && 'workflowId' in value && (value as { workflowId?: unknown }).workflowId === run.workflowId,
      ));
      if (match) {
        await request(`${issuePath}/comment/${encodeURIComponent(match.id)}`, 'PUT', comment);
        return;
      }
      startAt += page.comments.length;
      if (startAt >= page.total) break;
      if (!page.comments.length) throw new Error('Jira comment listing did not return every page');
    }

    // Never create a duplicate comment when a concurrent intake or earlier reconciliation reserved it.
    if (!await correctionStore.reserveComment(run)) {
      return;
    }
    try {
      await request(`${issuePath}/comment`, 'POST', comment);
    } catch (error) {
      if (error instanceof JiraConnectionUnavailable || (error instanceof JiraHttpError && error.status === 429)) {
        await correctionStore.releaseComment(run);
      }
      throw error;
    }
  }

  /**
   * Reconstruct a lost webhook only with confirmed ended Run identity and a complete,
   * post-close, continuous Jira status history. Reservation commits before the intake
   * path writes the Jira Run or enqueues it.
   */
  async function recoverMissingReopen(project: ManagedJiraProject, config: JiraReconciliationConfig, issue: ReconciliationIssueSnapshot): Promise<string | null> {
    if (!deps.store.withAllocationLock || project.legacy || !project.ready
        || !isRunNumber(issue.run) || !['Ready', 'Waiting'].includes(issue.statusName)
        || issue.labels.includes('disengaged')) return null;
    const run = issue.run;
    // Read DB/Temporal evidence before holding the allocation connection; the locked
    // store revalidates the latest Run and reservation before any ledger insertion.
    const db = await deps.store.readRunDbState(issue.jiraKey, run);
    if (!db.admittedExecutionId) return null;
    const desc = await describeWorkflowForRun(issue.jiraKey, run);
    if (!desc || !desc.closeTime || ['RUNNING', 'CONTINUED_AS_NEW'].includes(desc.status)) return null;
    const terminal = deriveAuthoritativeJiraStatus({ ...db, exists: true,
      workflowId: desc.workflowId, executionId: desc.executionId, workflowStatus: desc.status });
    if (!terminal || !['Done', 'Failed', 'Cancelled'].includes(terminal)) return null;
    const closedAt = desc.closeTime;
    return deps.store.withAllocationLock(issue.jiraKey, run, async (evidence, reserve) => {
      if (!reserve || !evidence.projectReady || !evidence.connectedAt || evidence.pendingReopen
          || !evidence.existingNumberedWork || evidence.latestRun !== run) return null;
      const tracker = jiraIssueTracker(jiraRequest(project, config));
      const snapshot = () => tracker.read<JiraSearchIssue | null>(
        issue.jiraKey, `?fields=project,status,labels,updated,${config.runField}`, true,
      );
      const live = await snapshot();
      const matches = (value: JiraSearchIssue | null) => value?.key === issue.jiraKey
        && value.fields?.project?.key === project.projectKey && value.fields[config.runField] === run
        && value.fields.status?.name === issue.statusName && Array.isArray(value.fields.labels)
        && !value.fields.labels.includes('disengaged');
      if (!matches(live) || typeof live?.fields?.updated !== 'string') return 'Unverified live Task snapshot during reopen recovery';
      const candidate = await findVerifiedReopen(
        async startAt => {
          try {
            return await tracker.changelog(issue.jiraKey, `?startAt=${startAt}&maxResults=50`, true);
          } catch (error) {
            // Jira can expose the Task while denying its changelog. Treat that
            // Task's history as unverified, without aborting unrelated Tasks.
            // Authentication, transient outages, and rate limits still propagate.
            if (error instanceof JiraHttpError && error.status === 403) return null;
            throw error;
          }
        },
        closedAt, terminal, issue.statusName,
      );
      if (!candidate) return 'Ready or Waiting after terminal Run requires verified reopen history';
      const confirmed = await snapshot();
      if (!matches(confirmed) || confirmed?.fields?.updated !== live.fields.updated) {
        return 'Ready or Waiting after terminal Run requires verified reopen history';
      }
      if (!await reserve(candidate)) return 'Reopen history conflicts with the existing Run or a reconciler correction';
      return null;
    });
  }
  async function prepareJiraIntake(project: ManagedJiraProject, config: JiraReconciliationConfig, issue: ReconciliationIssueSnapshot) {
    // Preserve the planner's explicit disengaged exclusion and audit outcome.
    if (!deps.store.withAllocationLock || issue.statusName !== 'Ready' || issue.labels.includes('disengaged')) {
      return { issue, reason: null as string | null };
    }
    return deps.store.withAllocationLock(issue.jiraKey, issue.run, async evidence => {
      // Legacy explicitly configured pilots retain numbered intake, but never auto-allocate blank Runs.
      if (isRunNumber(issue.run) && !evidence.pendingReopen
          && ((project.legacy && !evidence.connectedAt) || evidence.existingNumberedWork)) return { issue, reason: null };
      const tracker = jiraIssueTracker(jiraRequest(project, config));
      const live = await tracker.read<JiraSearchIssue | null>(
        issue.jiraKey, `?fields=project,status,labels,created,${config.runField}`, true,
      );
      if (!live || live.key !== issue.jiraKey || live.fields?.project?.key !== project.projectKey) {
        return { issue, reason: 'Live Jira issue no longer belongs to this Project' };
      }
      const fields = live.fields;
      if (!evidence.pendingReopen && fields[config.runField] !== issue.run) return { issue, reason: 'Stale Jira snapshot; retry reconciliation' };
      const labels = Array.isArray(fields.labels) ? fields.labels.filter((value): value is string => typeof value === 'string') : [];
      const legacy = project.legacy === true && !evidence.connectedAt;
      const liveRun = fields[config.runField];
      if (legacy) {
        if (!project.ready || fields.status?.name !== 'Ready' || labels.includes('disengaged')
            || !isRunNumber(liveRun) || (evidence.pendingReopen && liveRun !== evidence.pendingReopen.allocatedRun)) {
          return { issue, reason: 'Legacy pilot requires a manually assigned eligible Run' };
        }
        return { issue: { ...issue, labels, run: liveRun }, reason: null };
      }
      const decision = chooseJiraIntakeRun({
        status: fields.status?.name ?? '', labels, run: fields[config.runField],
        createdAt: typeof fields.created === 'string' ? fields.created : null,
      }, evidence);
      if (decision.action === 'skip') {
        return { issue: { ...issue, statusName: fields.status?.name ?? '', labels, run: fields[config.runField] }, reason: decision.reason, connectionCreatedAt: evidence.connectedAt };
      }
      if (decision.write) {
        await tracker.edit(issue.jiraKey, { [config.runField]: decision.run });
        const verified = await tracker.read<JiraSearchIssue | null>(
          issue.jiraKey, `?fields=project,status,labels,${config.runField}`, true,
        );
        if (verified?.key !== issue.jiraKey || verified.fields?.project?.key !== project.projectKey
          || verified.fields[config.runField] !== decision.run || verified.fields.status?.name !== 'Ready'
          || !Array.isArray(verified.fields.labels) || verified.fields.labels.includes('disengaged')
          || (evidence.triggerLabel && !verified.fields.labels.includes(evidence.triggerLabel))) {
          return { issue, reason: 'Jira Run write could not be verified as still eligible; retry reconciliation' };
        }
      }
      return { issue: { ...issue, labels, run: decision.run }, reason: null };
    });
  }

  async function correctJiraStatus(
    project: ManagedJiraProject,
    config: JiraReconciliationConfig,
    input: {
      jiraKey: string;
      run: number;
      workflowId: string | null;
      executionId: string | null;
      toStatus: CanonicalJiraStatus;
      targetStep: Step | null;
      fromStatus: string;
    },
    correctionStore: JiraCorrectionStore,
  ): Promise<'corrected' | 'transition-unavailable' | 'status-changed'> {
    const request = jiraRequest(project, config);
    const tracker = jiraIssueTracker(request);
    const live = await tracker.read<JiraSearchIssue | null>(
      input.jiraKey, `?fields=status,${config.runField},${config.stepField}`, true,
    );
    if (!live || live.fields?.[config.runField] !== input.run) return 'status-changed';

    const currentStatus = live.fields?.status?.name ?? '';
    const isStatus = (name: string) => currentStatus.trim().toLowerCase() === name.trim().toLowerCase();
    if (!isStatus(input.fromStatus) && !isStatus(input.toStatus)) return 'status-changed';
    if (currentStatus.trim().toLowerCase() !== input.toStatus.toLowerCase()) {
      const { transitions } = await tracker.transitions<{ transitions: { id: string; to: { name: string } }[] }>(input.jiraKey);
      const target = transitions.find(({ to }) => to.name.trim().toLowerCase() === input.toStatus.toLowerCase());
      if (!target) return 'transition-unavailable';
      await correctionStore.recordCorrection({
        jiraKey: input.jiraKey, run: input.run, fromStatus: currentStatus, toStatus: input.toStatus,
      });
      await tracker.transition(input.jiraKey, target.id);
    }

    if (input.targetStep && live.fields?.[config.stepField] !== input.targetStep) {
      await tracker.edit(input.jiraKey, { [config.stepField]: input.targetStep });
    }

    if (input.workflowId && input.executionId && !deps.store.trackerProgress) {
      await upsertReconciliationComment(
        request,
        {
          jiraKey: input.jiraKey,
          run: input.run,
          workflowId: input.workflowId,
          executionId: input.executionId,
        },
        input.toStatus,
        input.targetStep,
        config,
        correctionStore,
      );
    }
    return 'corrected';
  }

  return {
    async reconcileJiraWithTemporal(input: JiraReconciliationInput = {}): Promise<JiraReconciliationResult> {
      const summary = emptySummary();
      const trigger = input.trigger ?? 'scheduled-15m';
      if (!deps.config) {
        return {
          reconciliationId: null,
          status: 'skipped',
          reason: 'Jira reconciliation is not configured in this environment',
          summary,
        };
      }
      const config = deps.config;
      const reconciliationId = await deps.store.startRun({
        scheduleId: input.scheduleId ?? null,
        workflowId: input.workflowId ?? null,
        trigger,
      });

      try {
        const progressJobs: (() => Promise<void>)[] = [];
        const projects = await deps.store.listManagedProjects();
        summary.projectsChecked = projects.length;

        for (const project of projects) {
          if (input.jiraKey && !input.jiraKey.startsWith(project.projectKey + '-')) continue;
          const fetchedAt = new Date();
          const issues = await searchProjectIssues(project, config, input.jiraKey);
          summary.issuesChecked += issues.length;

          for (const snapshot of issues) {
            if (input.jiraKey && snapshot.jiraKey !== input.jiraKey) continue;
            let issue = snapshot;
            if (deps.schedulerStore && issue.schedulerStatus) {
              const parsedUpdated = issue.readyAt ? Date.parse(issue.readyAt) : Number.NaN;
              const observedAt = Number.isFinite(parsedUpdated) && parsedUpdated <= fetchedAt.getTime()
                ? new Date(parsedUpdated)
                : fetchedAt;
              await deps.schedulerStore.recordJiraBlocker(
                issue.jiraKey,
                issue.schedulerStatus,
                'jira-reconciliation',
                observedAt,
              );
            }
            const recoveryReason = await recoverMissingReopen(project, config, issue);
            if (recoveryReason) {
              summary.skipped += 1;
              await deps.store.recordAction(reconciliationId, { projectKey: project.projectKey,
                jiraKey: issue.jiraKey, run: isRunNumber(issue.run) ? issue.run : null,
                action: 'skipped-ineligible', detail: { reason: recoveryReason } });
              continue;
            }
            const prepared = await prepareJiraIntake(project, config, issue);
            issue = prepared.issue;
            if (prepared.reason) {
              summary.skipped += 1;
              await deps.store.recordAction(reconciliationId, { projectKey: project.projectKey, jiraKey: issue.jiraKey,
                run: isRunNumber(issue.run) ? issue.run : null, action: 'skipped-ineligible', detail: { reason: prepared.reason, ...('connectionCreatedAt' in prepared ? { connectionCreatedAt: prepared.connectionCreatedAt } : {}) } });
              continue;
            }
            const runNumber = typeof issue.run === 'number' && Number.isInteger(issue.run) && issue.run >= 1
              ? issue.run
              : null;
            let temporalState: TemporalRunState | null = null;
            let dbState: RunDbReconciliationState = {
              admittedExecutionId: null,
              cancelledInDb: false,
              killSwitchActive: false,
              currentStep: null,
              openRecoveryCheckpointKind: null,
              awaitingHuman: false,
              closedMerged: false,
              intakeOnly: false,
              lastKnownDescriptionSha256: null,
            };

            if (runNumber !== null) {
              dbState = await deps.store.readRunDbState(issue.jiraKey, runNumber);
              const desc = await describeWorkflowForRun(issue.jiraKey, runNumber);
              if (desc) {
                temporalState = {
                  exists: true,
                  workflowId: desc.workflowId,
                  executionId: desc.executionId,
                  workflowStatus: desc.status,
                  currentStep: dbState.currentStep,
                  cancelledInDb: dbState.cancelledInDb,
                  admittedInDb: Boolean(dbState.admittedExecutionId),
                  rejectedInDb: Boolean(dbState.rejectedInDb),
                  openRecoveryCheckpointKind: dbState.openRecoveryCheckpointKind,
                  awaitingHuman: dbState.awaitingHuman,
                  closedMerged: dbState.closedMerged,
                  intakeOnly: dbState.intakeOnly,
                  delivery: dbState.delivery,
                };
              }
            }

            const openRepair = dbState.openRepair ?? null;
            const planned = planIssueReconciliation({
              projectReady: project.ready,
              issue,
              temporalState,
              cancelledInDb: dbState.cancelledInDb,
              killSwitchActive: dbState.killSwitchActive,
              admittedExecutionId: dbState.admittedExecutionId,
              lastKnownDescriptionSha256: dbState.lastKnownDescriptionSha256,
              endedRun: dbState,
              approvedRepair: openRepair?.status === 'approved' ? openRepair : null,
            });

            if (openRepair && issue.statusName.trim().toLowerCase() !== 'done') {
              const applied = openRepair.status === 'approved'
                && issue.statusName.trim().toLowerCase() === openRepair.toStatus.toLowerCase();
              await deps.store.settleRepair(openRepair.repairId, applied ? 'applied' : 'superseded');
            } else if (openRepair && planned.action === 'already-in-sync') {
              await deps.store.settleRepair(openRepair.repairId, 'superseded');
            }

            if (planned.action === 'intake-started') {
              const workflowId = `jira-lead/${planned.jiraKey}/${planned.run}`;
              if (deps.schedulerStore) {
                const { task, created } = await enqueueJiraRun(deps.schedulerStore, {
                  jiraKey: planned.jiraKey,
                  run: planned.run,
                  projectKey: issue.projectKey,
                  priority: issue.priority,
                  readyAt: issue.readyAt,
                  blockedBy: issue.blockedBy,
                  blockerStatuses: issue.blockerStatuses,
                  actor: 'jira-reconciliation',
                  occurredAt: fetchedAt,
                });
                summary.intakeStarted += 1;
                await deps.store.recordAction(reconciliationId, {
                  projectKey: project.projectKey,
                  jiraKey: planned.jiraKey,
                  run: planned.run,
                  action: 'intake-started',
                  detail: { workflowId, queued: true, created, schedulerStatus: task.status },
                });
              } else {
                await deps.store.registerLeadDispatch({ jiraKey: planned.jiraKey, run: planned.run, workflowId });
                try {
                  await deps.temporal.workflow.signalWithStart('jiraLead', {
                    args: config.supervisor || config.evidenceBaseUrl
                      ? [{ jiraKey: planned.jiraKey, run: planned.run }, config.supervisor, config.evidenceBaseUrl]
                      : [{ jiraKey: planned.jiraKey, run: planned.run }],
                    taskQueue,
                    workflowId,
                    workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
                    signal: jiraDeliverySignal,
                  });
                } catch (error) {
                  if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
                }
                summary.intakeStarted += 1;
                await deps.store.recordAction(reconciliationId, {
                  projectKey: project.projectKey,
                  jiraKey: planned.jiraKey,
                  run: planned.run,
                  action: 'intake-started',
                  detail: { workflowId },
                });
              }
            } else if (planned.action === 'historical-done-discrepancy') {
              const repair = await deps.store.previewRepair({
                projectKey: project.projectKey,
                jiraKey: planned.jiraKey,
                run: planned.run,
                fromStatus: planned.fromStatus,
                toStatus: planned.toStatus,
                evidence: {
                  workflowId: planned.workflowId,
                  workflowStatus: temporalState?.workflowStatus ?? null,
                  cancelled: dbState.cancelledInDb,
                  mergedAndClosed: dbState.closedMerged,
                  delivery: dbState.delivery ?? null,
                },
              });
              summary.skipped += 1;
              await deps.store.recordAction(reconciliationId, {
                projectKey: project.projectKey,
                jiraKey: planned.jiraKey,
                run: planned.run,
                action: planned.action,
                detail: { repairId: repair.repairId, fromStatus: planned.fromStatus, toStatus: planned.toStatus },
              });
            } else if (planned.action === 'status-corrected') {
              const result = deps.store.withCorrectionLock
                ? await deps.store.withCorrectionLock(planned.jiraKey, async (pendingRun, correctionStore) =>
                  pendingRun !== null && pendingRun !== planned.run
                    ? 'status-changed' as const : correctJiraStatus(project, config, planned, correctionStore))
                : await correctJiraStatus(project, config, planned, deps.store);
              if (result === 'corrected') {
                summary.statusCorrected += 1;
                if (planned.repairId) await deps.store.settleRepair(planned.repairId, 'applied');
              } else {
                summary.skipped += 1;
              }
              await deps.store.recordAction(reconciliationId, {
                projectKey: project.projectKey,
                jiraKey: planned.jiraKey,
                run: planned.run,
                action: result === 'corrected' ? 'status-corrected'
                  : result === 'status-changed' ? 'skipped-status-changed' : result,
                detail: {
                  fromStatus: planned.fromStatus,
                  toStatus: planned.toStatus,
                  targetStep: planned.targetStep,
                  workflowId: planned.workflowId,
                  ...(planned.repairId ? { repairId: planned.repairId } : {}),
                },
              });
            } else if (planned.action === 'jira-cancel-synced') {
              const executionId = temporalState?.executionId ?? '';
              if (executionId) {
                await deps.store.recordCancellation({
                  jiraKey: planned.jiraKey,
                  run: planned.run,
                  workflowId: planned.workflowId,
                  executionId,
                  actor: 'jira-reconciler',
                  reason: planned.reason,
                });
              }
              try {
                await deps.temporal.workflow.getHandle(planned.workflowId).cancel();
              } catch (error) {
                if (!isWorkflowNotFound(error)) throw error;
              }
              summary.cancellationsSynced += 1;
              await deps.store.recordAction(reconciliationId, {
                projectKey: project.projectKey,
                jiraKey: planned.jiraKey,
                run: planned.run,
                action: 'jira-cancel-synced',
                detail: { workflowId: planned.workflowId, reason: planned.reason },
              });
            } else if (planned.action === 'description-edit-synced') {
              const eventId = `reconcile-desc:${planned.jiraKey}:${planned.run}:${reconciliationId}:${planned.descriptionSha256.slice(0, 12)}`;
              await deps.temporal.workflow.getHandle(planned.workflowId).signal(jiraEditSignalName, {
                kind: 'description-changed',
                eventId,
                description: planned.description,
                descriptionSha256: planned.descriptionSha256,
                actor: 'jira-reconciler',
                occurredAt: new Date().toISOString(),
              });
              await deps.store.recordDescriptionEditSignaled({
                jiraKey: planned.jiraKey,
                run: planned.run,
                eventId,
                descriptionSha256: planned.descriptionSha256,
                actor: 'jira-reconciler',
              });
              summary.editsReconciled += 1;
              await deps.store.recordAction(reconciliationId, {
                projectKey: project.projectKey,
                jiraKey: planned.jiraKey,
                run: planned.run,
                action: 'description-edit-synced',
                detail: {
                  workflowId: planned.workflowId,
                  eventId: planned.eventId,
                  descriptionSha256: planned.descriptionSha256,
                },
              });
            } else if (planned.action === 'already-in-sync') {
              // The allocator replaced direct API-to-Lead delivery. Preserve the Ready
              // signal when a previous admission read is still in flight, without
              // creating a second dispatch or signaling a different execution.
              if (project.ready && issue.statusName.trim().toLowerCase() === 'ready'
                  && temporalState?.workflowStatus === 'RUNNING'
                  && temporalState.workflowId.startsWith('jira-lead/')
                  && temporalState.admittedInDb === false
                  && !dbState.cancelledInDb && !dbState.killSwitchActive) {
                try {
                  await deps.temporal.workflow.getHandle(temporalState.workflowId, temporalState.executionId).signal(jiraDeliverySignal);
                } catch (error) {
                  if (!isWorkflowNotFound(error)) throw error;
                }
              }
              summary.alreadyInSync += 1;
            } else {
              summary.skipped += 1;
              await deps.store.recordAction(reconciliationId, {
                projectKey: project.projectKey,
                jiraKey: issue.jiraKey,
                run: runNumber,
                action: planned.action,
                detail: { reason: planned.reason },
              });
            }
            // Queue ancillary progress only AFTER the entire pass of authoritative
            // cancellation, status/description correction and dispatch. Even a
            // slow or failed progress preflight, identity lookup or lock cannot
            // delay those actions for this Task or later Tasks.
            // Recheck ownership before every append; never change old Run state.
            if (deps.store.trackerProgress && runNumber !== null
                && (temporalState?.executionId || dbState.admittedExecutionId)
                && project.ready && !issue.labels.includes('disengaged')
                && issue.projectKey === project.projectKey
                && issue.jiraKey.startsWith(project.projectKey + '-')) {
              const tracker = jiraIssueTracker(jiraRequest(project, config));
              const ref = issue.jiraKey;
              const fields = `?fields=project,status,labels,${config.runField}`;
              const owns = (live: JiraSearchIssue | null) => live?.key === ref
                && (live.fields?.project?.key ?? (project.legacy ? project.projectKey : null)) === project.projectKey
                && live.fields?.[config.runField] === runNumber
                && Array.isArray(live.fields.labels) && !live.fields.labels.includes('disengaged');
              let progressPending = false;
              const progressSync = async (pendingRun: number | null, progressStore: Pick<JiraCorrectionStore, 'trackerProgress'>) => {
                if (!progressStore.trackerProgress || pendingRun !== null && pendingRun !== runNumber) return;
                const live = await tracker.read<JiraSearchIssue | null>(ref, fields, true);
                if (!owns(live)) return;
                const run = {jiraKey: ref, run: runNumber, workflowId: temporalState?.workflowId ?? `jira-lead/${ref}/${runNumber}`,
                  executionId: (temporalState?.executionId ?? dbState.admittedExecutionId)!};
                const progress = await progressStore.trackerProgress(run, live?.id);
                for (const item of [{run,evidence:progress.evidence}, ...progress.prior]) {
                  // Only append immutable evidence for older admitted executions
                  // following an observed immutable tracker issue ID. Never
                  // transition or edit an older Run, even when it is now visible.
                  try { await syncTrackerStepComments({tracker, run: item.run, evidence: item.evidence, taskId: progress.taskId, store: progress.store,
                    historyUrl: `${config.temporalUi}/namespaces/${encodeURIComponent(config.namespace ?? 'default')}/workflows/`
                      + `${encodeURIComponent(item.run.workflowId)}/${encodeURIComponent(item.run.executionId)}/history`,
                    verifyOwnership: async () => {
                      const fresh = await tracker.read<JiraSearchIssue | null>(ref, fields, true);
                      return owns(fresh) && fresh?.id === live?.id;
                    },
                    knownNotSent: error => error instanceof JiraConnectionUnavailable
                      || error instanceof JiraHttpError && error.status === 429,
                  }); } catch {
                    // Comment delivery is an ancillary projection. Do not let an
                    // unavailable comment endpoint hold cancellation, recovery,
                    // or status correction hostage. Reservations stay durable.
                    progressPending = true;
                  }
                }
              };
              progressJobs.push(async () => {
                try {
                  if (deps.store.withCorrectionLock) await deps.store.withCorrectionLock(ref, progressSync);
                  else await progressSync(null, deps.store);
                } catch {
                  progressPending = true; // preflight, identity lookup and lock are ancillary too
                }
                if (progressPending) await deps.store.recordAction(reconciliationId, {
                  projectKey: project.projectKey, jiraKey: ref, run: runNumber,
                  action: 'tracker-progress-pending', detail: {reason: 'Step comment delivery requires reconciliation'},
                });
              });
            }
          }
        }

        for (const progress of progressJobs) await progress();
        await deps.store.finishRun(reconciliationId, 'succeeded', summary);
        return { reconciliationId, status: 'succeeded', summary };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await deps.store.finishRun(reconciliationId, 'failed', summary, message);
        classifyJiraError(error);
      }
    },
  };
}
