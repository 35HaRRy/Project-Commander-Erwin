import type { ImplementationGitHubConfig } from './implementation';
import {
  TransientVerificationError,
  type CiCheckObservation,
  type CiVerificationProvider,
  type VerificationTarget,
} from './verification';

export { TransientVerificationError } from './verification';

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
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 500) : null;
}

function joinDetail(parts: (string | null)[]): string | null {
  const detail = parts.filter((part): part is string => Boolean(part)).join(' — ');
  return detail || null;
}

export function githubCiVerificationProvider(
  config: ImplementationGitHubConfig,
  options: { fetchFn?: FetchLike; perPage?: number } = {},
): CiVerificationProvider {
  const fetchFn = options.fetchFn ?? fetch;
  const perPage = options.perPage ?? 100;
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > 100) throw new Error('GitHub verification perPage must be 1..100.');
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
      response = await fetchFn(apiUrl + path, { headers, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    } catch (error) {
      throw new TransientVerificationError(`GitHub CI verification request failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      if (response.status === 429 || response.status >= 500) {
        throw new TransientVerificationError(`GitHub CI verification is temporarily unavailable (HTTP ${response.status})`);
      }
      throw new Error(`GitHub CI verification request returned HTTP ${response.status}`);
    }
    return response.json();
  }

  async function paginateArray<T>(path: string, readItems: (data: unknown) => T[]): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; page <= 20; page += 1) {
      const separator = path.includes('?') ? '&' : '?';
      const data = await request(`${path}${separator}per_page=${perPage}&page=${page}`);
      const batch = readItems(data);
      items.push(...batch);
      if (batch.length < perPage) return items;
    }
    throw new Error('GitHub CI verification returned too many pages of results.');
  }

  return {
    async getCurrentHeadSha(target: VerificationTarget): Promise<string> {
      const data = await request(`${repoPath}/pulls/${target.number}`);
      const head = isObject(data) && isObject(data.head) ? data.head : {};
      const sha = text(head.sha);
      if (!sha) throw new Error(`GitHub PR #${target.number} did not include a current head SHA.`);
      return sha;
    },

    async listChecks(headSha: string): Promise<CiCheckObservation[]> {
      const encodedSha = encodeURIComponent(headSha);
      const checkRuns = await paginateArray(`${repoPath}/commits/${encodedSha}/check-runs`, (data) => {
        const runs = isObject(data) && Array.isArray(data.check_runs) ? data.check_runs : [];
        return runs.filter(isObject).map((run): CiCheckObservation => {
          const output = isObject(run.output) ? run.output : {};
          const app = isObject(run.app) ? run.app : {};
          return {
            name: text(run.name) ?? 'unnamed-check',
            appId: typeof app.id === 'number' ? app.id : null,
            headSha: text(run.head_sha) ?? headSha,
            status: text(run.status),
            conclusion: text(run.conclusion),
            state: null,
            detail: joinDetail([text(output.title), text(output.summary) ?? text(run.details_url)]),
            url: text(run.html_url) ?? text(run.details_url),
            observedAt: text(run.completed_at) ?? text(run.started_at),
          };
        });
      });
      const statuses = await paginateArray(`${repoPath}/commits/${encodedSha}/statuses`, (data) => {
        return Array.isArray(data) ? data.filter(isObject).map((status): CiCheckObservation => ({
          name: text(status.context) ?? 'unnamed-status',
          headSha: text(status.sha) ?? headSha,
          status: null,
          conclusion: null,
          state: text(status.state),
          detail: text(status.description),
          url: text(status.target_url),
          observedAt: text(status.updated_at) ?? text(status.created_at),
        })) : [];
      });
      return [...checkRuns, ...statuses];
    },
  };
}
