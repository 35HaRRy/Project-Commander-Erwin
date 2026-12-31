import { jiraIssueTracker, trackerCommentProperty } from './task-tracker';
import { createHash } from 'node:crypto';
import { ApplicationFailure } from '@temporalio/activity';
import type { RunIdentity, SimulatedTaskInput } from './contracts';
import type { JiraRunStore } from './jira-runs';
import { agentTaskIntakeEligible } from './agent-task-proposals';
import { descriptionSha256 } from './description-hash';
import { descriptionToText, extractJiraTaskInput, isValidJiraPilotBaseUrl, sameDescriptionMeaning } from './jira-task-input';
import { jiraSchedulerStatus } from './jira-webhook';

interface JiraConfig {
  runField: string;
  stepField: string;
  temporalUi: string;
  authorization: string;
  cloudId?: string;
}

interface JiraPilot {
  baseUrl: string;
  projectKey: string;
  cloudId?: string | null;
  triggerLabel?: string;
  task?: SimulatedTaskInput;
}

/** The registered Project policy. Jira content never supplies or changes it. */
function registeredPolicy(record: unknown): SimulatedTaskInput['project'] {
  const project = (record as { project?: { confidential?: unknown; permittedProviders?: unknown } } | null)?.project;
  return {
    ...(typeof project?.confidential === 'boolean' ? { confidential: project.confidential } : {}),
    ...(Array.isArray(project?.permittedProviders)
      ? { permittedProviders: project.permittedProviders.filter((entry): entry is string => typeof entry === 'string') }
      : {}),
  };
}

interface Issue {
  id?: string;
  key?: string;
  fields?: {
    project?: { key?: string };
    status?: { name?: string };
    labels?: unknown;
    [field: string]: unknown;
  };
}

interface CommentPage {
  total: number;
  comments: {
    id: string;
    properties?: { key: string; value: unknown }[];
  }[];
}

const commentProperty = 'pc-erwin-run';

export type DescriptionRecheckResult =
  | { status: 'unavailable' }
  | { status: 'unchanged'; labels: string[] }
  | { status: 'changed'; labels: string[]; description: string; descriptionSha256: string };

function readyPilot(value: unknown): JiraPilot | null {
  const record = value as { readiness?: { canAcceptWork?: boolean } } | null;
  return record?.readiness?.canAcceptWork === true ? routedPilot(value) : null;
}

function routedPilot(value: unknown): JiraPilot | null {
  const record = value as {
    version?: number;
    project?: { jira?: JiraPilot };
  } | null;
  const jira = record?.project?.jira;
  const validCloudId = jira?.cloudId === undefined || jira.cloudId === null
    || (typeof jira.cloudId === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(jira.cloudId));
  return record?.version === 1 && jira && validCloudId
    && typeof jira.baseUrl === 'string' && isValidJiraPilotBaseUrl(jira.baseUrl)
    && typeof jira.projectKey === 'string' && /^[A-Z][A-Z0-9_]+$/.test(jira.projectKey) ? jira : null;
}

function belongsToRun(issue: Issue | null, pilot: JiraPilot, key: RunIdentity, field: string) {
  return issue?.key === key.jiraKey && issue.fields?.project?.key === pilot.projectKey
    && issue.fields[field] === key.run && Array.isArray(issue.fields.labels)
    && !issue.fields.labels.includes('disengaged');
}

class JiraHttpError extends Error {
  constructor(readonly status: number, readonly retryAfter: string | null) {
    super(`Jira request failed (HTTP ${status})`);
  }
}

class JiraConnectionUnavailable extends Error {
  constructor() {
    super('Jira request failed before connecting');
  }
}

function jiraFailure(error: unknown): never {
  if (error instanceof JiraHttpError) {
    if ([408, 429].includes(error.status) || error.status >= 500) {
      const seconds = Number(error.retryAfter);
      if (Number.isFinite(seconds) && seconds > 0) {
        throw ApplicationFailure.create({ message: error.message, nextRetryDelay: seconds * 1000 });
      }
      throw error;
    }
    throw ApplicationFailure.nonRetryable(error.message, 'JiraRequestRejected');
  }
  throw error;
}

export function createJiraActivities(
  config: JiraConfig, store: JiraRunStore, readPilot: (run?: RunIdentity) => Promise<unknown>, send = fetch,
  readRouting = readPilot,
) {
  function issueApi(pilot: JiraPilot, jiraKey: string) {
    const cloudId = pilot.cloudId === null ? undefined : pilot.cloudId ?? config.cloudId;
    const root = cloudId ? `https://api.atlassian.com/ex/jira/${cloudId}` : pilot.baseUrl;
    const tracker = jiraIssueTracker(async <T = unknown>(
      path: string, method = 'GET', body?: unknown, allowMissing = false,
    ): Promise<T> => {
      const url = new URL(`${root}${path}`);
      let response: Response;
      try {
        response = await send(url, {
          method, redirect: 'error', signal: AbortSignal.timeout(8_000),
          headers: {
            Authorization: config.authorization, Accept: 'application/json',
            ...(body !== undefined && { 'Content-Type': 'application/json' }),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
      } catch (error) {
        const code = (error as { cause?: { code?: string } } | null)?.cause?.code;
        if (code && ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) {
          throw new JiraConnectionUnavailable();
        }
        throw new Error('Jira request failed before a response was received');
      }
      if (allowMissing && response.status === 404) return null as T;
      if (!response.ok) throw new JiraHttpError(response.status, response.headers.get('retry-after'));
      return (method === 'GET' ? await response.json() : undefined) as T;
    });
    return tracker.issueRequest(jiraKey);
  }

  type IssueApi = ReturnType<typeof issueApi>;
  const readIssue = (jira: IssueApi) =>
    jira<Issue | null>(`?fields=project,status,labels,summary,description,${config.runField},${config.stepField}`, 'GET', undefined, true);

  async function upsertComment(jira: IssueApi, run: RunIdentity, outputUrl: string) {
    const properties = [{ key: commentProperty, value: { workflowId: run.workflowId } }];
    const comment = {
      body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [
        { type: 'text', text: `Erwin Run ${run.run} — In Progress | intake | Accepted for processing. ` },
        { type: 'text', text: 'Lead Run history', marks: [{ type: 'link', attrs: { href: outputUrl } }] },
      ] }] },
      properties,
    };
    for (let startAt = 0;;) {
      const page = await jira<CommentPage>(`/comment?expand=properties&maxResults=100&startAt=${startAt}`);
      const match = page.comments.find(({ properties }) => properties?.some(({ key, value }) =>
        value !== null && typeof value === 'object'
        && 'workflowId' in value && value.workflowId === run.workflowId
        && (key === commentProperty || (key === trackerCommentProperty
          && 'stepNumber' in value && value.stepNumber === 1
          && 'executionId' in value && value.executionId === run.executionId)),
      ));
      if (match) {
        return; // Preserve the historical intake comment; progress uses separate step markers.
      }
      startAt += page.comments.length;
      if (startAt >= page.total) break;
      if (!page.comments.length) throw new Error('Jira comment listing did not return every page');
    }

    // Jira comment POST has no idempotency key; an ambiguous attempt must only be reconciled, never repeated.
    if (!await store.reserveComment(run)) throw new Error('Waiting to reconcile the reserved Jira Run comment');
    try {
      await jira('/comment', 'POST', comment);
    } catch (error) {
      if (error instanceof JiraConnectionUnavailable || (error instanceof JiraHttpError && error.status === 429)) {
        await store.releaseComment(run);
      }
      throw error;
    }
  }

  return {
    async admitJiraRun(run: RunIdentity): Promise<JiraPilot | null> {
      const record = await readPilot(run);
      const pilot = readyPilot(record);
      if (!pilot || run.jiraKey.split('-')[0] !== pilot.projectKey) return null;
      try {
        const issue = await readIssue(issueApi(pilot, run.jiraKey));
        const labels = Array.isArray(issue?.fields?.labels)
          ? issue.fields.labels.filter((label): label is string => typeof label === 'string')
          : [];
        if (!belongsToRun(issue, pilot, run, config.runField)
          || !agentTaskIntakeEligible({ status: issue?.fields?.status?.name ?? '', labels })
          || (pilot.triggerLabel && !labels.includes(pilot.triggerLabel))) {
          return null;
        }
        await store.observeIdentity?.(run.jiraKey, issue?.id);
        const task = extractJiraTaskInput(issue);
        return await store.claim(run) ? (task ? { ...pilot, task: { ...task, project: registeredPolicy(record) } } : pilot) : null;
      } catch (error) {
        jiraFailure(error);
      }
    },
    async recheckTaskDescription(run: RunIdentity, description: string | undefined): Promise<DescriptionRecheckResult> {
      try {
        const pilot = routedPilot(await readRouting(run));
        if (!pilot) return { status: 'unavailable' };
        const issue = await readIssue(issueApi(pilot, run.jiraKey));
        if (issue?.key !== run.jiraKey || issue.fields?.[config.runField] !== run.run) return { status: 'unavailable' };
        if (issue.fields.project?.key !== pilot.projectKey) return { status: 'unavailable' };
        await store.observeIdentity?.(run.jiraKey, issue.id);
        const live = descriptionToText(issue.fields.description);
        const labels = Array.isArray(issue.fields.labels)
          ? issue.fields.labels.filter((label): label is string => typeof label === 'string')
          : [];
        return sameDescriptionMeaning(live, description ?? '')
          ? { status: 'unchanged', labels }
          : { status: 'changed', labels, description: live, descriptionSha256: descriptionSha256(live) };
      } catch (error) {
        return jiraFailure(error);
      }
    },
    async releaseJiraRun(run: RunIdentity) {
      await store.release(run);
    },
    async projectJiraIntake(run: RunIdentity, pilot: JiraPilot, namespace: string) {
      try {
        const jira = issueApi(pilot, run.jiraKey);
        const issue = await readIssue(jira);
        const status = issue?.fields?.status?.name;
        if (!belongsToRun(issue, pilot, run, config.runField) || !['Ready', 'In Progress'].includes(status ?? '')) {
          return;
        }
        await store.observeIdentity?.(run.jiraKey, issue?.id);
        if (status === 'Ready') {
          const { transitions } = await jira<{ transitions: { id: string; to: { name: string } }[] }>('/transitions');
          const target = transitions.find(({ to }) => to.name === 'In Progress');
          if (!target) throw ApplicationFailure.nonRetryable(
            'Jira has no available transition from Ready to In Progress', 'JiraTransitionUnavailable',
          );
          await jira('/transitions', 'POST', { transition: { id: target.id } });
        }
        if (issue?.fields?.[config.stepField] !== 'intake') {
          await jira('', 'PUT', { fields: { [config.stepField]: 'intake' } });
        }
        const url = `${config.temporalUi}/namespaces/${encodeURIComponent(namespace)}/workflows/`
          + `${encodeURIComponent(run.workflowId)}/${encodeURIComponent(run.executionId)}/history`;
        await jira('/remotelink', 'POST', {
          globalId: `pc-erwin:${run.workflowId}`, object: { title: `Erwin Run ${run.run} history`, url },
        });
        await upsertComment(jira, run, url);
      } catch (error) {
        jiraFailure(error);
      }
    },
    async recheckJiraTaskScope(run: RunIdentity, pilot: JiraPilot): Promise<{
      available: boolean;
      description: string | null;
      descriptionSha256: string | null;
      cancelled: boolean;
    }> {
      try {
        const jira = issueApi(pilot, run.jiraKey);
        const issue = await readIssue(jira);
        if (!issue || issue.key !== run.jiraKey || issue.fields?.project?.key !== pilot.projectKey || issue.fields?.[config.runField] !== run.run) {
          return { available: false, description: null, descriptionSha256: null, cancelled: false };
        }
        await store.observeIdentity?.(run.jiraKey, issue.id);
        const description = descriptionToText(issue.fields?.description) ?? '';
        const descriptionSha256 = createHash('sha256').update(description, 'utf8').digest('hex');
        const statusName = typeof issue.fields?.status?.name === 'string' ? issue.fields.status.name : '';
        const cancelled = jiraSchedulerStatus(issue.fields?.status) === 'cancelled' || /cancel/i.test(statusName);
        return {
          available: true,
          description,
          descriptionSha256,
          cancelled,
        };
      } catch {
        return { available: false, description: null, descriptionSha256: null, cancelled: false };
      }
    },
  };
}
