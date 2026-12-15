import type { ScaffoldClient, ScaffoldPullRequest } from './project-lifecycle.js';

type FetchLike = (url: URL, options: {
  method?: string;
  headers: Record<string, string>;
  body?: string;
  redirect: 'error';
  signal: AbortSignal;
}) => Promise<Response>;

interface GitHubScaffoldingOptions {
  repository: string;
  token: string;
  apiUrl?: string;
  fetchImpl?: FetchLike;
}

function encodePath(path: string): string {
  return path.split('/').map((part) => encodeURIComponent(part)).join('/');
}

function jsonObject(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`GitHub returned unexpected ${context}.`);
  }
  return value as Record<string, unknown>;
}

export function createGitHubScaffoldingClient(options: GitHubScaffoldingOptions): ScaffoldClient {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.repository)) {
    throw new Error('repository must be a GitHub owner/name.');
  }
  if (!options.token.trim()) throw new Error('A GitHub token is required.');
  const base = new URL(options.apiUrl ?? 'https://api.github.com');
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
    throw new Error('GitHub API URL must use HTTPS and must not contain credentials, query or fragment.');
  }
  const send = options.fetchImpl ?? fetch;
  const apiRoot = base.href.replace(/\/+$/, '');
  const repoPath = `/repos/${options.repository}`;

  async function request(path: string, method = 'GET', body?: unknown, allowNotFound = false): Promise<unknown> {
    const url = new URL(apiRoot + path);
    let response: Response;
    try {
      response = await send(url, {
        method,
        headers: {
          Authorization: 'Bearer ' + options.token,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new Error('GitHub scaffolding request failed before a response was received.');
    }
    if (allowNotFound && response.status === 404) return null;
    if (!response.ok) throw new Error(`GitHub scaffolding request returned HTTP ${response.status}.`);
    if (response.status === 204) return null;
    try {
      return await response.json();
    } catch {
      throw new Error('GitHub scaffolding request did not return JSON.');
    }
  }

  async function readContent(path: string, ref: string): Promise<{ content: string; sha: string | null } | null> {
    const query = new URLSearchParams({ ref }).toString();
    const result = await request(`${repoPath}/contents/${encodePath(path)}?${query}`, 'GET', undefined, true);
    if (result === null) return null;
    const file = jsonObject(result, 'file content');
    if (typeof file.content !== 'string') throw new Error('GitHub returned unexpected file content.');
    return {
      content: Buffer.from(file.content.replace(/\n/g, ''), 'base64').toString('utf8'),
      sha: typeof file.sha === 'string' ? file.sha : null,
    };
  }

  function pullRequest(value: unknown): ScaffoldPullRequest {
    const pr = jsonObject(value, 'pull request');
    if (typeof pr.number !== 'number' || typeof pr.html_url !== 'string' || !['open', 'closed'].includes(String(pr.state))) {
      throw new Error('GitHub returned unexpected pull request.');
    }
    return {
      number: pr.number,
      url: pr.html_url,
      state: pr.state as 'open' | 'closed',
      merged: pr.merged === true,
    };
  }

  return {
    async defaultBranch() {
      const repository = jsonObject(await request(repoPath), 'repository');
      const name = repository.default_branch;
      if (typeof name !== 'string' || !name) throw new Error('GitHub did not return the default branch.');
      const branch = jsonObject(await request(`${repoPath}/branches/${encodeURIComponent(name)}`), 'branch');
      const commit = jsonObject(branch.commit, 'branch commit');
      if (typeof commit.sha !== 'string' || !/^[a-f0-9]{40}$/i.test(commit.sha)) {
        throw new Error('GitHub did not return the default branch head.');
      }
      return { name, sha: commit.sha };
    },

    async getFile(path, ref) {
      return (await readContent(path, ref))?.content ?? null;
    },

    async createBranch(branch, sha) {
      try {
        await request(`${repoPath}/git/refs`, 'POST', { ref: `refs/heads/${branch}`, sha });
        return 'created';
      } catch (error) {
        const existing = await request(`${repoPath}/git/ref/heads/${branch}`, 'GET', undefined, true);
        if (existing) return 'exists';
        throw error;
      }
    },

    async resetBranch(branch, sha) {
      await request(`${repoPath}/git/refs/heads/${branch}`, 'PATCH', { sha, force: true });
    },

    async upsertFile(path, content, branch, message) {
      const existing = await readContent(path, branch);
      if (existing?.content === content) return 'unchanged';
      await request(`${repoPath}/contents/${encodePath(path)}`, 'PUT', {
        message,
        content: Buffer.from(content, 'utf8').toString('base64'),
        branch,
        ...(existing?.sha && { sha: existing.sha }),
      });
      return existing ? 'updated' : 'created';
    },

    async findPullRequest(branch) {
      const [owner] = options.repository.split('/');
      const query = new URLSearchParams({ state: 'all', head: `${owner}:${branch}` }).toString();
      const pulls = await request(`${repoPath}/pulls?${query}`);
      if (!Array.isArray(pulls)) throw new Error('GitHub returned unexpected pull request list.');
      let closed: ScaffoldPullRequest | null = null;
      for (const value of pulls) {
        const summary = pullRequest(value);
        if (summary.state === 'open') return summary;
        closed ??= summary;
      }
      if (!closed) return null;
      return pullRequest(await request(`${repoPath}/pulls/${closed.number}`));
    },

    async createPullRequest(input) {
      try {
        return pullRequest(await request(`${repoPath}/pulls`, 'POST', {
          title: input.title,
          body: input.body,
          head: input.branch,
          base: input.base,
        }));
      } catch (error) {
        const existing = await this.findPullRequest(input.branch);
        if (existing) return existing;
        throw error;
      }
    },
  };
}
