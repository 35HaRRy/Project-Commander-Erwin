import type { ImplementationGitHubConfig } from './implementation';
import type {
  MergeQueueEntrySnapshot,
  MergeQueueInspection,
  MergeQueueIssue,
  MergeQueueSnapshot,
  MergeQueueTarget,
  RequiredMergeQueueCheck,
} from './merge-queue';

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

class MergeQueueProbeError extends Error {
  constructor(readonly issue: MergeQueueIssue, readonly status?: number) {
    super(issue.detail);
    this.name = 'MergeQueueProbeError';
  }
}

function serviceIssue(code: string, detail: string): MergeQueueIssue {
  return { code, category: 'service', detail };
}

function emptyInspection(branch: string): MergeQueueInspection {
  return {
    eligibility: 'unknown',
    path: null,
    branch,
    protection: {
      protected: false,
      mergeQueueConfigured: false,
      strictRequiredChecks: false,
      requiredChecks: [],
    },
    issues: [],
  };
}

export function githubMergeQueueProvider(
  config: ImplementationGitHubConfig,
  options: { fetchFn?: FetchLike } = {},
) {
  const fetchFn = options.fetchFn ?? fetch;
  const apiUrl = (config.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const graphqlUrl = (() => {
    const url = new URL(apiUrl);
    url.pathname = url.pathname.replace(/\/api\/v3\/?$/, '/api') .replace(/\/+$/, '') + '/graphql';
    return url.href;
  })();
  const { owner, name } = repositoryParts(config.repository);
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const headers = {
    Authorization: `Bearer ${config.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  async function requestRest(path: string, allowNotFound = false): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchFn(apiUrl + path, { headers, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    } catch (error) {
      throw new MergeQueueProbeError(serviceIssue('github-service', `GitHub merge queue probe failed: ${error instanceof Error ? error.message : String(error)}`));
    }
    if (allowNotFound && response.status === 404) return null;
    if (!response.ok) {
      const temporary = response.status >= 500 || response.status === 429 || response.status === 408
        || (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')));
      throw new MergeQueueProbeError({
        code: 'github-service',
        category: temporary ? 'service' : 'inconclusive',
        detail: `GitHub merge queue probe returned HTTP ${response.status}`,
      }, response.status);
    }
    try {
      return await response.json();
    } catch {
      throw new MergeQueueProbeError({ code: 'github-service', category: 'inconclusive', detail: 'GitHub did not return JSON for the merge queue probe' });
    }
  }

  async function requestRestList(path: string): Promise<unknown[]> {
    const items: unknown[] = [];
    for (let page = 1; page <= 10; page += 1) {
      const separator = path.includes('?') ? '&' : '?';
      const batch = await requestRest(`${path}${separator}per_page=100&page=${page}`);
      if (!Array.isArray(batch)) {
        throw new MergeQueueProbeError({ code: 'github-service', category: 'inconclusive', detail: 'GitHub did not return the expected merge queue protection list' });
      }
      items.push(...batch);
      if (batch.length < 100) return items;
    }
    throw new MergeQueueProbeError({ code: 'github-service', category: 'inconclusive', detail: 'GitHub branch rules exceeded the merge queue protection probe limit' });
  }

  async function requestGraphql(query: string, variables: Record<string, unknown>): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchFn(graphqlUrl, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ query, variables }),
      });
    } catch (error) {
      throw new MergeQueueProbeError(serviceIssue('github-service', `GitHub merge queue GraphQL request failed: ${error instanceof Error ? error.message : String(error)}`));
    }
    if (!response.ok) {
      const temporary = response.status >= 500 || response.status === 429 || response.status === 408
        || (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')));
      throw new MergeQueueProbeError({
        code: 'github-service',
        category: temporary ? 'service' : 'inconclusive',
        detail: `GitHub merge queue GraphQL request returned HTTP ${response.status}`,
      }, response.status);
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new MergeQueueProbeError({ code: 'github-service', category: 'inconclusive', detail: 'GitHub GraphQL did not return JSON' });
    }
    if (isObject(data) && Array.isArray(data.errors) && data.errors.length) {
      throw new MergeQueueProbeError({
        code: 'github-service',
        category: 'inconclusive',
        detail: `GitHub GraphQL returned errors: ${data.errors.map((error) => isObject(error) ? text(error.message) ?? 'unknown' : 'unknown').join(', ')}`,
      });
    }
    return data;
  }

  function issueFrom(error: unknown, code: string): MergeQueueIssue {
    return error instanceof MergeQueueProbeError
      ? { ...error.issue, code: error.issue.code === 'github-service' ? code : error.issue.code }
      : { code, category: 'inconclusive', detail: 'GitHub returned unexpected merge queue probe data' };
  }

  async function inspectEligibility(repository: Record<string, unknown>): Promise<'eligible' | 'ineligible' | 'unknown'> {
    const ownerData = isObject(repository.owner) ? repository.owner : {};
    const ownerType = text(ownerData.type);
    if (ownerType === 'User') return 'ineligible';
    if (ownerType !== 'Organization') return 'unknown';
    if (text(repository.visibility) === 'public') return 'eligible';
    if (!['private', 'internal'].includes(text(repository.visibility) ?? '')) return 'unknown';
    const login = text(ownerData.login);
    if (!login) return 'unknown';
    const org = await requestRest(`/orgs/${encodeURIComponent(login)}`);
    const plan = isObject(org) && isObject(org.plan) ? text(org.plan.name) : null;
    if (plan === 'enterprise') return 'eligible';
    if (plan === 'free' || plan === 'team') return 'ineligible';
    return 'unknown';
  }

  function parseRequirements(rules: unknown, classic: unknown): {
    requiredChecks: RequiredMergeQueueCheck[];
    strictRequiredChecks: boolean;
    mergeQueueConfigured: boolean;
  } {
    const checks: RequiredMergeQueueCheck[] = [];
    let strict = false;
    let queue = false;
    const ruleList = Array.isArray(rules) ? rules.filter(isObject) : [];
    for (const rule of ruleList) {
      if (rule.type === 'merge_queue') queue = true;
      if (rule.type !== 'required_status_checks') continue;
      const parameters = isObject(rule.parameters) ? rule.parameters : {};
      strict ||= parameters.strict_required_status_checks_policy === true;
      const required = Array.isArray(parameters.required_status_checks) ? parameters.required_status_checks.filter(isObject) : [];
      for (const check of required) {
        const context = text(check.context);
        if (!context) continue;
        const integration = typeof check.integration_id === 'number' && check.integration_id > 0 ? check.integration_id : null;
        checks.push({ context, appId: integration });
      }
    }
    if (isObject(classic)) {
      strict ||= classic.strict === true;
      const classicChecks = Array.isArray(classic.checks) ? classic.checks.filter(isObject) : [];
      for (const check of classicChecks) {
        const context = text(check.context);
        if (!context) continue;
        checks.push({ context, appId: typeof check.app_id === 'number' && check.app_id > 0 ? check.app_id : null });
      }
      if (Array.isArray(classic.contexts)) {
        for (const value of classic.contexts) {
          const context = text(value);
          if (context) checks.push({ context, appId: null });
        }
      }
    }
    return {
      requiredChecks: checks.filter((check, index, all) => all.findIndex((candidate) =>
        candidate.context === check.context && candidate.appId === check.appId) === index),
      strictRequiredChecks: strict,
      mergeQueueConfigured: queue,
    };
  }

  function entryFrom(data: unknown): MergeQueueEntrySnapshot | null {
    if (!isObject(data)) return null;
    const state = text(data.state);
    if (!['QUEUED', 'AWAITING_CHECKS', 'MERGEABLE', 'UNMERGEABLE', 'LOCKED'].includes(state ?? '')) return null;
    const headCommit = isObject(data.headCommit) ? data.headCommit : {};
    const baseCommit = isObject(data.baseCommit) ? data.baseCommit : {};
    const headSha = text(headCommit.oid);
    const baseSha = text(baseCommit.oid);
    const id = text(data.id);
    const enqueuedAt = text(data.enqueuedAt);
    if (!id || !headSha || !baseSha || !enqueuedAt) return null;
    return {
      id,
      state: state as MergeQueueEntrySnapshot['state'],
      position: typeof data.position === 'number' ? data.position : 0,
      enqueuedAt,
      headSha,
      baseSha,
    };
  }

  function snapshotFrom(data: unknown, number: number): MergeQueueSnapshot {
    const repository = isObject(data) && isObject(data.data) && isObject(data.data.repository) ? data.data.repository : {};
    const pull = isObject(repository.pullRequest) ? repository.pullRequest : {};
    const nodeId = text(pull.id);
    const state = text(pull.state) ?? 'OPEN';
    const headSha = text(pull.headRefOid);
    if (!nodeId || !headSha) throw new MergeQueueProbeError({ code: 'github-service', category: 'inconclusive', detail: `GitHub PR #${number} did not include its node id and head SHA` });
    const mergeCommit = isObject(pull.mergeCommit) ? pull.mergeCommit : {};
    return {
      pullRequest: {
        nodeId,
        number,
        state,
        merged: pull.merged === true,
        mergedAt: text(pull.mergedAt),
        mergeCommitSha: text(mergeCommit.oid),
        headSha,
        baseSha: text(pull.baseRefOid),
        baseBranch: text(pull.baseRefName) ?? config.baseBranch,
        isInMergeQueue: pull.isInMergeQueue === true,
      },
      entry: entryFrom(pull.mergeQueueEntry),
    };
  }

  return {
    async inspectTarget(branch?: string): Promise<MergeQueueInspection> {
      const inspection = emptyInspection(branch?.trim() || config.baseBranch);
      let repository: Record<string, unknown> | null = null;
      try {
        const data = await requestRest(repoPath);
        if (!isObject(data)) throw new Error('invalid repository response');
        repository = data;
        const defaultBranch = text(data.default_branch);
        if (defaultBranch) inspection.branch = branch?.trim() || config.baseBranch || defaultBranch;
      } catch (error) {
        inspection.issues.push(issueFrom(error, 'github-access'));
      }

      if (repository) {
        try {
          inspection.eligibility = await inspectEligibility(repository);
        } catch (error) {
          inspection.issues.push(issueFrom(error, 'merge-queue-eligibility'));
        }
      }
      if (inspection.eligibility === 'ineligible') {
        inspection.issues.push({
          code: 'merge-queue-unsupported',
          category: 'unsupported',
          detail: 'GitHub Merge Queue is not available for this repository owner, visibility and plan combination',
        });
      } else if (inspection.eligibility === 'unknown') {
        inspection.issues.push({
          code: 'merge-queue-eligibility',
          category: 'inconclusive',
          detail: 'GitHub Merge Queue eligibility could not be established',
        });
      }

      let protectedBranch = false;
      let rules: unknown = [];
      let classic: unknown = null;
      try {
        const branchName = encodeURIComponent(inspection.branch);
        const branch = await requestRest(`${repoPath}/branches/${branchName}`);
        protectedBranch = isObject(branch) && branch.protected === true;
        if (!protectedBranch) {
          inspection.issues.push({ code: 'branch-unprotected', category: 'configuration', detail: 'The target branch is not protected' });
        }
      } catch (error) {
        inspection.issues.push(issueFrom(error, 'branch-protection'));
      }
      const branchName = encodeURIComponent(inspection.branch);
      try {
        rules = await requestRestList(`${repoPath}/rules/branches/${branchName}`);
      } catch (error) {
        inspection.issues.push(issueFrom(error, 'branch-protection'));
      }
      try {
        classic = await requestRest(`${repoPath}/branches/${branchName}/protection/required_status_checks`, true);
      } catch (error) {
        // The ruleset endpoint is authoritative when available; classic branch protection often needs
        // Administration read permission that merge automation tokens do not have.
        if (!(error instanceof MergeQueueProbeError && error.status === 403)) {
          inspection.issues.push(issueFrom(error, 'branch-protection'));
        }
      }

      const requirements = parseRequirements(rules, classic);
      let graphQueue = false;
      if (inspection.eligibility !== 'ineligible') {
        try {
          const data = await requestGraphql(`query ($owner: String!, $name: String!, $branch: String!) {
            repository(owner: $owner, name: $name) { mergeQueue(branch: $branch) { id } }
          }`, { owner, name, branch: inspection.branch });
          const repositoryData = isObject(data) && isObject(data.data) && isObject(data.data.repository) ? data.data.repository : {};
          graphQueue = isObject(repositoryData.mergeQueue) && typeof repositoryData.mergeQueue.id === 'string';
        } catch (error) {
          inspection.issues.push(issueFrom(error, 'merge-queue-configuration'));
        }
      }

      inspection.protection = {
        protected: protectedBranch,
        mergeQueueConfigured: requirements.mergeQueueConfigured || graphQueue,
        strictRequiredChecks: requirements.strictRequiredChecks,
        requiredChecks: requirements.requiredChecks,
      };
      if (!inspection.protection.requiredChecks.length) {
        inspection.issues.push({ code: 'required-checks-missing', category: 'configuration', detail: 'The target branch has no required checks' });
      }
      if (inspection.eligibility === 'eligible' && !inspection.protection.mergeQueueConfigured) {
        inspection.issues.push({ code: 'merge-queue-not-configured', category: 'configuration', detail: 'Enable GitHub Merge Queue on the target branch' });
      }
      const unique = new Map<string, MergeQueueIssue>();
      for (const issue of inspection.issues) unique.set(`${issue.code}/${issue.category}/${issue.detail}`, issue);
      inspection.issues = [...unique.values()].sort((left, right) => left.code.localeCompare(right.code));
      inspection.path = inspection.issues.length === 0 && inspection.eligibility === 'eligible' && inspection.protection.mergeQueueConfigured
        ? 'native'
        : null;
      return inspection;
    },

    async readPullRequest(target: MergeQueueTarget): Promise<MergeQueueSnapshot> {
      const data = await requestGraphql(`query ($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            id number state merged mergedAt headRefOid baseRefOid baseRefName isInMergeQueue
            mergeCommit { oid }
            mergeQueueEntry {
              id state position enqueuedAt
              headCommit { oid }
              baseCommit { oid }
            }
          }
        }
      }`, { owner, name, number: target.number });
      return snapshotFrom(data, target.number);
    },

    async dequeuePullRequest(input: {
      pullRequestNodeId: string;
      clientMutationId: string;
    }): Promise<void> {
      await requestGraphql(`mutation ($input: DequeuePullRequestInput!) {
        dequeuePullRequest(input: $input) {
          mergeQueueEntry { id state }
        }
      }`, {
        input: {
          id: input.pullRequestNodeId,
          clientMutationId: input.clientMutationId,
        },
      });
    },

    async enqueuePullRequest(input: {
      pullRequestNodeId: string;
      expectedHeadSha: string;
      clientMutationId: string;
    }): Promise<MergeQueueEntrySnapshot> {
      const data = await requestGraphql(`mutation ($input: EnqueuePullRequestInput!) {
        enqueuePullRequest(input: $input) {
          mergeQueueEntry {
            id state position enqueuedAt
            headCommit { oid }
            baseCommit { oid }
          }
        }
      }`, {
        input: {
          pullRequestId: input.pullRequestNodeId,
          expectedHeadOid: input.expectedHeadSha,
          clientMutationId: input.clientMutationId,
        },
      });
      const payload = isObject(data) && isObject(data.data) && isObject(data.data.enqueuePullRequest) ? data.data.enqueuePullRequest : {};
      const entry = entryFrom(payload.mergeQueueEntry);
      if (!entry) throw new MergeQueueProbeError({ code: 'github-service', category: 'inconclusive', detail: 'GitHub did not return the merge queue entry after enqueuePullRequest' });
      return entry;
    },
  };
}
