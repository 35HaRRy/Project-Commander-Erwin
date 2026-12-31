import { jiraIssueTracker, jiraIssuePath, type TrackerStepCommentStore } from './task-tracker';
import { ApplicationFailure } from '@temporalio/activity';
import type { DeliveryJiraStatus } from './post-merge';
import type { ImplementationGitHubConfig } from './implementation';
import type { RunIdentity } from './contracts';

export interface PostMergePullRequestConfirmation {
  merged: boolean;
  mergedAt: string | null;
  mergeCommitSha: string | null;
  headSha: string;
  url: string;
  title: string;
  branch: string;
}

export interface PostMergeDeploymentObservation {
  state: 'none' | 'pending' | 'success' | 'failure';
  detail: string;
  url: string | null;
}

export interface PostMergeGitHubProvider {
  confirmMerge(target: { number: number }): Promise<PostMergePullRequestConfirmation>;
  listChangedFiles(target: { number: number }): Promise<string[]>;
  deploymentForSha(sha: string, target?: string): Promise<PostMergeDeploymentObservation>;
}

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function repositoryParts(repository: string): { owner: string; name: string } {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repository);
  if (!match) throw new Error('GitHub repository must be owner/name.');
  return { owner: match[1], name: match[2] };
}

function boundedText(value: unknown, fallback: string, maxLength = 1_000): string {
  return (text(value) ?? fallback).slice(0, maxLength);
}

export function githubPostMergeProvider(
  config: ImplementationGitHubConfig,
  options: { fetchFn?: FetchLike } = {},
): PostMergeGitHubProvider {
  const fetchFn = options.fetchFn ?? fetch;
  const apiUrl = (config.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const { owner, name } = repositoryParts(config.repository);
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const headers = {
    Authorization: `Bearer ${config.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  async function request(path: string): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchFn(apiUrl + path, {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      throw new Error(`GitHub post-merge request failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      const message = `GitHub post-merge request returned HTTP ${response.status}`;
      const rateLimited = response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after');
      const retryable = [408, 429].includes(response.status) || response.status >= 500 || (response.status === 403 && rateLimited);
      if (retryable) {
        const seconds = Number(response.headers.get('retry-after'));
        if (Number.isFinite(seconds) && seconds > 0) {
          throw ApplicationFailure.create({ message, nextRetryDelay: seconds * 1000 });
        }
        throw new Error(message);
      }
      throw ApplicationFailure.nonRetryable(message, 'GitHubPostMergeRejected');
    }
    try {
      return await response.json();
    } catch {
      throw new Error('GitHub post-merge request did not return JSON');
    }
  }

  return {
    async confirmMerge(target) {
      const data = await request(`${repoPath}/pulls/${target.number}`);
      if (!isObject(data) || !isObject(data.head)) throw new Error('GitHub returned an invalid pull request for post-merge confirmation');
      const headSha = text(data.head.sha);
      const url = text(data.html_url);
      const branch = text(data.head.ref);
      if (!headSha || !url || !branch) throw new Error('GitHub pull request is missing post-merge head, URL or branch evidence');
      const mergedAt = text(data.merged_at);
      return {
        merged: data.merged === true,
        mergedAt,
        mergeCommitSha: text(data.merge_commit_sha),
        headSha,
        url,
        title: boundedText(data.title, `Pull request #${target.number}`, 300),
        branch,
      };
    },

    async listChangedFiles(target) {
      const files: string[] = [];
      for (let page = 1; page <= 30; page += 1) {
        const batch = await request(`${repoPath}/pulls/${target.number}/files?per_page=100&page=${page}`);
        if (!Array.isArray(batch)) throw new Error('GitHub did not return a changed-file list');
        for (const item of batch) {
          const filename = isObject(item) ? text(item.filename) : null;
          if (filename) files.push(filename);
        }
        if (!Array.isArray(batch) || batch.length < 100) return [...new Set(files)];
      }
      return [...new Set(files)];
    },

    async deploymentForSha(sha, target) {
      const deployments = await request(`${repoPath}/deployments?sha=${encodeURIComponent(sha)}&per_page=100`);
      if (!Array.isArray(deployments)) throw new Error('GitHub did not return a deployment list');
      const candidates = deployments.filter(isObject);
      const normalizedTarget = target?.trim().toLowerCase();
      const deployment = normalizedTarget
        ? candidates.find((candidate) => text(candidate.environment)?.toLowerCase() === normalizedTarget)
        : candidates[0];
      if (!deployment || typeof deployment.id !== 'number') {
        return {
          state: 'none',
          detail: normalizedTarget
            ? `No deployment exists for the configured target ${target} on the merge commit`
            : 'No deployment exists for the merge commit',
          url: null,
        };
      }
      const statuses = await request(`${repoPath}/deployments/${deployment.id}/statuses?per_page=10`);
      if (!Array.isArray(statuses)) throw new Error('GitHub did not return deployment statuses');
      const latest = statuses.find(isObject);
      const state = text(latest?.state);
      const detail = boundedText(latest?.description, `Deployment ${deployment.id} has no status description`);
      const url = text(latest?.target_url) ?? text(latest?.log_url);
      if (state === 'success') return { state: 'success', detail, url };
      if (state === 'failure' || state === 'error') return { state: 'failure', detail, url };
      if (['pending', 'in_progress', 'queued', 'waiting'].includes(state ?? '')) return { state: 'pending', detail, url };
      return { state: 'none', detail, url };
    },
  };
}

export interface JiraPostMergeConfig {
  baseUrl: string;
  authorization: string;
  runField: string;
  cloudId?: string | null;
}

export interface JiraPostMergeCloseInput {
  run: RunIdentity;
  outcome: 'merged' | 'failed';
  summary: string;
  summaryUrl: string;
  reportSha256: string;
  targetStatus?: DeliveryJiraStatus;
  /** Internal durable report reservation (step 0 is separate from workflow steps). */
  commentDelivery?: TrackerStepCommentStore;
}

export interface JiraPostMergeCloseResult {
  status: 'closed';
  transitioned: boolean;
  commentId: string;
}

export interface JiraPostMergeClient {
  closeRun(input: JiraPostMergeCloseInput): Promise<JiraPostMergeCloseResult>;
}

export interface JiraPostMergeHooks {
  progress?: () => void;
  cancellationSignal?: () => AbortSignal | undefined;
  throwIfCancelled?: () => void;
}

const closeCommentProperty = 'pc-erwin-post-merge-report';
/** Transport reports these before a connection existed, so no POST reached Jira. */
class JiraReportNotConnected extends Error {}


interface JiraIssueState {
  key?: string;
  fields?: { status?: { name?: string } } & Record<string, unknown>;
}

interface JiraComment {
  id: string;
  properties?: { key: string; value: unknown }[];
}

function commentBelongs(comment: JiraComment, workflowId: string): boolean {
  return comment.properties?.some(({ key, value }) => key === closeCommentProperty
    && isObject(value) && value.workflowId === workflowId) === true;
}

function adfText(textValue: string) {
  return { type: 'text', text: textValue };
}

export function jiraPostMergeClient(
  config: JiraPostMergeConfig,
  send: FetchLike = fetch,
  hooks: JiraPostMergeHooks = {},
): JiraPostMergeClient {
  const root = config.cloudId
    ? `https://api.atlassian.com/ex/jira/${encodeURIComponent(config.cloudId)}`
    : config.baseUrl.replace(/\/+$/, '');

  async function request(jiraKey: string, path: string, method = 'GET', body?: unknown): Promise<unknown> {
    const url = root + jiraIssuePath(jiraKey) + path;
    let response: Response;
    hooks.throwIfCancelled?.();
    hooks.progress?.();
    const timeout = AbortSignal.timeout(8_000);
    const cancellation = hooks.cancellationSignal?.();
    const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
    try {
      response = await send(url, {
        method,
        redirect: 'error',
        signal,
        headers: {
          Authorization: config.authorization,
          Accept: 'application/json',
          ...(body !== undefined && { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      hooks.throwIfCancelled?.();
      const message = `Jira request failed before a response was received: ${error instanceof Error ? error.message : String(error)}`;
      const code = (error as {cause?: {code?: string}} | null)?.cause?.code;
      if (code && ['ECONNREFUSED','ENOTFOUND','EAI_AGAIN'].includes(code)) throw new JiraReportNotConnected(message);
      throw new Error(message);
    }
    if (!response.ok) {
      const message = `Jira request failed (HTTP ${response.status})`;
      if ([408, 429].includes(response.status) || response.status >= 500) {
        const seconds = Number(response.headers.get('retry-after'));
        if (Number.isFinite(seconds) && seconds > 0) {
          throw ApplicationFailure.create({ message, nextRetryDelay: seconds * 1000 });
        }
        throw new Error(message);
      }
      throw ApplicationFailure.nonRetryable(message, 'JiraRequestRejected');
    }
    if (response.status === 204) {
      hooks.throwIfCancelled?.();
      return null;
    }
    const contentType = response.headers.get('content-type') ?? '';
    const parsed = contentType.includes('json') ? await response.json() : null;
    hooks.throwIfCancelled?.();
    return parsed;
  }

  async function findComment(input: JiraPostMergeCloseInput): Promise<JiraComment | null> {
    const prefix = jiraIssuePath(input.run.jiraKey);
    const tracker = jiraIssueTracker(<T>(path: string, method?: string, body?: unknown) =>
      request(input.run.jiraKey, path.slice(prefix.length), method, body) as Promise<T>);
    return (await tracker.listComments(input.run.jiraKey)).find(comment => commentBelongs(comment, input.run.workflowId)) ?? null;
  }

  function reportComment(input: JiraPostMergeCloseInput) {
    const report = input.summary.slice(0, 30_000);
    return {
      body: {
        type: 'doc',
        version: 1,
        content: [
          { type: 'paragraph', content: [
            adfText(`Run summary ${input.run.jiraKey} Run ${input.run.run} — outcome ${input.outcome}; report ${input.reportSha256}. `),
            { type: 'text', text: 'Open durable Run summary', marks: [{ type: 'link', attrs: { href: input.summaryUrl } }] },
          ] },
          { type: 'codeBlock', content: [adfText(report)] },
        ],
      },
      properties: [{
        key: closeCommentProperty,
        value: {
          workflowId: input.run.workflowId,
          run: input.run.run,
          reportSha256: input.reportSha256,
        },
      }],
    };
  }

  return {
    async closeRun(input) {
      const assertOwnership = (issue: JiraIssueState | null) => {
        const owningRun = issue?.fields?.[config.runField];
        if (owningRun !== input.run.run) {
          throw ApplicationFailure.nonRetryable(
            `Jira issue ${input.run.jiraKey} belongs to Run ${String(owningRun)}, not closing Run ${input.run.run}`,
            'JiraRunOwnershipMismatch',
          );
        }
      };
      assertOwnership(await request(input.run.jiraKey, '') as JiraIssueState | null);
      const comment = reportComment(input);
      let existing = await findComment(input);
      assertOwnership(await request(input.run.jiraKey, '') as JiraIssueState | null);
      let commentId: string;
      if (existing) {
        await request(input.run.jiraKey, `/comment/${encodeURIComponent(existing.id)}`, 'PUT', comment);
        commentId = existing.id;
      } else {
        if (input.commentDelivery && !await input.commentDelivery.reserve(input.run, 0)) {
          throw new Error('Waiting to reconcile the reserved Jira final report comment');
        }
        let created: unknown;
        try {
          created = await request(input.run.jiraKey, '/comment', 'POST', comment);
        } catch (error) {
          // A definite connection failure or HTTP 429 proves no creation; other failures are
          // ambiguous, and the durable reservation must remain.
          if (error instanceof JiraReportNotConnected || error instanceof Error && error.message === 'Jira request failed (HTTP 429)') {
            await input.commentDelivery?.release(input.run, 0);
          }
          throw error;
        }
        commentId = isObject(created) && typeof created.id === 'string' ? created.id : '';
        if (!commentId) {
          existing = await findComment(input);
          if (!existing) throw new Error('Jira accepted the post-merge comment but it could not be reconciled');
          commentId = existing.id;
        }
      }

      await input.commentDelivery?.delivered(input.run, 0);
      const currentIssue = await request(input.run.jiraKey, '') as JiraIssueState | null;
      assertOwnership(currentIssue);
      const targetStatus = input.targetStatus ?? (input.outcome === 'failed' ? 'Failed' : 'Done');
      const currentStatus = currentIssue?.fields?.status?.name;
      let transitioned = false;
      if (currentStatus !== targetStatus) {
        const data = await request(input.run.jiraKey, '/transitions');
        const transitions = isObject(data) && Array.isArray(data.transitions) ? data.transitions.filter(isObject) : [];
        const transition = transitions.find((candidate) => isObject(candidate.to) && candidate.to.name === targetStatus);
        if (!transition || typeof transition.id !== 'string') {
          throw ApplicationFailure.nonRetryable(
            `Jira has no available transition to ${targetStatus} for the post-merge close`,
            'JiraTransitionUnavailable',
          );
        }
        hooks.throwIfCancelled?.();
        await request(input.run.jiraKey, '/transitions', 'POST', { transition: { id: transition.id } });
        transitioned = true;
      }
      return { status: 'closed', transitioned, commentId };
    },
  };
}
