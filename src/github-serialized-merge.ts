import type { ImplementationGitHubConfig } from './implementation';
import { githubMergeQueueProvider } from './github-merge-queue';
import { githubCiVerificationProvider } from './github-verification';
import type { MergeQueueTarget } from './merge-queue';
import {
  UncertainSerializedMergeError,
  type DirectMergeResult,
  type SerializedMergeProvider,
  type SerializedMergeSnapshot,
  type SerializedMergeTargetBranch,
  type UpdateBranchResult,
} from './serialized-merge';

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

function repositoryParts(repository: string): { owner: string; name: string } {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repository);
  if (!match) throw new Error('GitHub repository must be owner/name.');
  return { owner: match[1], name: match[2] };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function errorMessage(body: unknown, fallback: string): string {
  if (!isObject(body)) return fallback;
  const message = text(body.message);
  const errors = Array.isArray(body.errors) ? body.errors.filter(isObject).map((error) => text(error.message)).filter(Boolean).join(', ') : '';
  return [message, errors].filter(Boolean).join(' — ') || fallback;
}

export function githubSerializedMergeProvider(
  config: ImplementationGitHubConfig,
  options: { fetchFn?: FetchLike } = {},
): SerializedMergeProvider {
  const fetchFn = options.fetchFn ?? fetch;
  const apiUrl = (config.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const { owner, name } = repositoryParts(config.repository);
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const headers = {
    Authorization: `Bearer ${config.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const mergeQueue = githubMergeQueueProvider(config, { fetchFn });
  const ci = githubCiVerificationProvider(config, { fetchFn });

  async function rawRequest(path: string, init: RequestInit = {}): Promise<Response> {
    let response: Response;
    try {
      response = await fetchFn(apiUrl + path, {
        ...init,
        headers: { ...headers, ...(init.headers ?? {}) },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      throw new UncertainSerializedMergeError(`GitHub serialized-merge request result is uncertain: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      throw new UncertainSerializedMergeError(`GitHub serialized-merge request returned HTTP ${response.status}; the result must be reconciled before retrying`);
    }
    return response;
  }

  async function json(response: Response): Promise<unknown> {
    if (response.status === 204) return null;
    try {
      return await response.json();
    } catch {
      return null;
    }
  }

  async function getJson(path: string): Promise<unknown> {
    const response = await rawRequest(path);
    if (!response.ok) {
      throw new UncertainSerializedMergeError(`GitHub serialized-merge read returned HTTP ${response.status}; reconcile before continuing`);
    }
    return json(response);
  }

  return {
    inspectTarget: (branch?: string) => mergeQueue.inspectTarget(branch),

    async readPullRequest(target: MergeQueueTarget): Promise<SerializedMergeSnapshot> {
      const data = await getJson(`${repoPath}/pulls/${target.number}`);
      if (!isObject(data)) throw new UncertainSerializedMergeError(`GitHub PR #${target.number} returned unexpected data`);
      const head = isObject(data.head) ? data.head : {};
      const base = isObject(data.base) ? data.base : {};
      const headSha = text(head.sha);
      if (!headSha) throw new UncertainSerializedMergeError(`GitHub PR #${target.number} did not include its head SHA`);
      return {
        pullRequest: {
          number: target.number,
          state: (text(data.state) ?? 'OPEN').toUpperCase(),
          merged: data.merged === true,
          mergedAt: text(data.merged_at),
          mergeCommitSha: text(data.merge_commit_sha),
          headSha,
          baseSha: text(base.sha),
          baseBranch: text(base.ref) ?? config.baseBranch,
        },
      };
    },

    async readTargetBranch(branch: string): Promise<SerializedMergeTargetBranch> {
      const data = await getJson(`${repoPath}/branches/${encodeURIComponent(branch)}`);
      const commit = isObject(data) && isObject(data.commit) ? data.commit : {};
      const sha = text(commit.sha);
      if (!sha) throw new UncertainSerializedMergeError(`GitHub target branch ${branch} did not include a head SHA`);
      return {
        name: branch,
        sha,
        protected: isObject(data) && data.protected === true,
      };
    },

    async readCommitParents(sha: string): Promise<string[]> {
      const data = await getJson(`${repoPath}/commits/${encodeURIComponent(sha)}`);
      const parents = isObject(data) && Array.isArray(data.parents) ? data.parents : [];
      return parents.filter(isObject).map((parent) => text(parent.sha)).filter((parent): parent is string => Boolean(parent));
    },

    async mergeTargetIntoPullRequestBranch(input: {
      targetBranch: string;
      targetSha: string;
      pullRequestBranch: string;
      commitMessage: string;
    }): Promise<UpdateBranchResult> {
      const response = await rawRequest(`${repoPath}/merges`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          base: input.pullRequestBranch,
          head: input.targetSha,
          commit_message: input.commitMessage,
        }),
      });
      const body = await json(response);
      if (response.status === 204) return { status: 'up-to-date' };
      if (response.status === 201) {
        const sha = isObject(body) ? text(body.sha) : null;
        if (!sha) throw new UncertainSerializedMergeError('GitHub created a branch merge commit but did not return its SHA');
        return { status: 'merged', sha };
      }
      if (response.status === 409) {
        return { status: 'conflict', detail: errorMessage(body, 'GitHub reported a merge conflict while updating the PR branch') };
      }
      if (response.status === 422) {
        return { status: 'conflict', detail: errorMessage(body, 'GitHub could not merge the target branch into the PR branch') };
      }
      if (!response.ok) {
        throw new Error(`GitHub branch update returned HTTP ${response.status}: ${errorMessage(body, 'merge branch request failed')}`);
      }
      throw new UncertainSerializedMergeError(`GitHub branch update returned an unexpected HTTP ${response.status}`);
    },

    listChecks: (headSha: string, target: MergeQueueTarget) => ci.listChecks(headSha, target),

    async mergePullRequest(input: {
      number: number;
      headSha: string;
      commitTitle: string;
      commitMessage: string;
    }): Promise<DirectMergeResult> {
      const response = await rawRequest(`${repoPath}/pulls/${input.number}/merge`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          commit_title: input.commitTitle,
          commit_message: input.commitMessage,
          sha: input.headSha,
          merge_method: 'merge',
        }),
      });
      const body = await json(response);
      if (response.ok) {
        if (!isObject(body) || body.merged !== true) {
          throw new UncertainSerializedMergeError('GitHub direct merge returned success without merged confirmation');
        }
        return { status: 'merged', mergeCommitSha: text(body.sha) };
      }
      const detail = errorMessage(body, `GitHub direct merge returned HTTP ${response.status}`);
      if (response.status === 409) return { status: 'head-mismatch', detail };
      if (response.status === 405 || response.status === 422) {
        if (/conflict|mergeable/i.test(detail)) return { status: 'conflict', detail };
        if (/merge commits are not allowed|merge method|merging is disabled/i.test(detail)) {
          return { status: 'protection-blocked', detail };
        }
        throw new UncertainSerializedMergeError(`GitHub direct merge was rejected while the head, target or checks may have moved; reconcile before retrying: ${detail}`);
      }
      throw new UncertainSerializedMergeError(`GitHub direct merge returned HTTP ${response.status}; reconcile the PR before retrying: ${detail}`);
    },
  };
}
