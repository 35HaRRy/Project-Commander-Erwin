export interface PilotProject {
  repository: string;
  jira: { baseUrl: string; projectKey: string };
  confidential: boolean;
  permittedProviders: string[];
  budget: { monthlyUsd: number; perTaskUsd: number };
  deploy: { enabled: boolean; target: string | null };
}

type RequiredCheck = { context: string; appId: number | null };
type Eligibility = 'eligible' | 'ineligible' | 'unknown';
type Issue = { code: string; category: 'configuration' | 'access' | 'temporary' | 'inconclusive'; detail: string };

class ProbeError extends Error {
  constructor(readonly issue: Issue, readonly status?: number) {
    super(issue.detail);
  }
}

type Api = ReturnType<typeof api>;

function api(base: string, headers: Record<string, string>) {
  return async (path: string, code: string, allowNotFound = false, body?: object) => {
    let response: Response;
    try {
      response = await fetch(base + path, {
        headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
        redirect: 'error', signal: AbortSignal.timeout(8_000),
        ...(body && { method: 'POST', body: JSON.stringify(body) }),
      });
    } catch {
      throw new ProbeError({ code, category: 'temporary', detail: 'The API request failed or timed out.' });
    }
    if (allowNotFound && response.status === 404) return null;
    if (!response.ok) {
      const temporary = response.status >= 500 || [408, 429].includes(response.status)
        || (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0'
          || response.headers.has('retry-after')));
      throw new ProbeError({
        code, category: temporary ? 'temporary' : 'access', detail: `API returned HTTP ${response.status}.`,
      }, response.status);
    }
    try {
      return await response.json();
    } catch {
      throw new ProbeError({ code, category: 'inconclusive', detail: 'The API did not return JSON.' });
    }
  };
}

function inconclusive(code: string, detail: string): never {
  throw new ProbeError({ code, category: 'inconclusive', detail });
}

async function hasClassicMergeQueue(github: Api, repository: string, branch: string) {
  const [owner, name] = repository.split('/');
  const result = await github('/graphql', 'merge-queue-configuration', false, {
    query: `query ($owner: String!, $name: String!, $branch: String!) {
      repository(owner: $owner, name: $name) { mergeQueue(branch: $branch) { id } }
    }`,
    variables: { owner, name, branch },
  });
  const queue = result?.data?.repository?.mergeQueue;
  if (result?.errors?.length || (queue !== null && typeof queue?.id !== 'string')) {
    inconclusive('merge-queue-configuration', 'GitHub did not confirm the default branch merge queue configuration.');
  }
  return queue !== null;
}

async function collect<T>(
  request: Api, path: string, code: string, extract: (data: unknown) => unknown,
): Promise<T[]> {
  const items: T[] = [];
  for (let page = 1; page <= 10; page++) {
    const separator = path.includes('?') ? '&' : '?';
    const batch = extract(await request(`${path}${separator}per_page=100&page=${page}`, code));
    if (!Array.isArray(batch)) inconclusive(code, 'The API did not return the expected list.');
    items.push(...batch);
    if (batch.length < 100) return items;
  }
  return inconclusive(code, 'The API list exceeded the readiness probe limit.');
}

async function checkEligibility(github: Api, repository: {
  owner?: { type?: string; login?: string }; visibility?: string;
}): Promise<Eligibility> {
  const owner = repository.owner;
  if (owner?.type === 'User') return 'ineligible';
  if (owner?.type !== 'Organization') return 'unknown';
  if (repository.visibility === 'public') return 'eligible';
  if (!owner.login || !['private', 'internal'].includes(repository.visibility ?? '')) return 'unknown';
  const org = await github('/orgs/' + encodeURIComponent(owner.login), 'merge-queue-eligibility');
  if (org?.plan?.name === 'enterprise') return 'eligible';
  if (['free', 'team'].includes(org?.plan?.name)) return 'ineligible';
  return 'unknown';
}

const requiredJiraStatuses = ['Ready', 'In Progress', 'Awaiting Human', 'Blocked', 'Failed', 'Done', 'Cancelled'];
const deliveryOutcomes = ['Awaiting Human', 'Blocked', 'Failed', 'Done', 'Cancelled'];

async function unavailableJiraTransitions(jira: Api, projectKey: string): Promise<string[]> {
  const code = 'jira-transitions-unavailable';
  const names = (items: unknown): unknown[] => (Array.isArray(items) ? items.map((item) => item?.name) : []);
  const issueTypes = await jira(`/rest/api/3/project/${projectKey}/statuses`, code);
  if (!Array.isArray(issueTypes) || !issueTypes.length) return inconclusive(code, 'Jira did not return the project workflow statuses.');
  const intakeTypes = issueTypes.filter((type) => type?.subtask !== true && names(type?.statuses).includes('Ready'));
  if (!intakeTypes.length) return ['no issue type has the Ready status'];
  const problems = intakeTypes.flatMap((type) => {
    const missing = requiredJiraStatuses.filter((status) => !names(type?.statuses).includes(status));
    return missing.length ? [`${type?.name}: ${missing.join(', ')}`] : [];
  });
  if (problems.length) return problems;
  // Jira lists transitions only for an existing Task, so a status without a sample Task is checked by name alone.
  const missingFrom = async (type: string, from: string, required: string[]): Promise<string[]> => {
    const jql = encodeURIComponent(`project = "${projectKey}" AND issuetype = ${JSON.stringify(type)} AND status = "${from}" ORDER BY updated DESC`);
    const sample: unknown = (await jira(`/rest/api/3/search/jql?jql=${jql}&fields=status&maxResults=1`, code))?.issues?.[0]?.key;
    if (typeof sample !== 'string') return [];
    const available = await jira(`/rest/api/3/issue/${encodeURIComponent(sample)}/transitions`, code);
    const targets = Array.isArray(available?.transitions) ? names(available.transitions.map((item: { to?: unknown }) => item?.to)) : [];
    const missing = required.filter((status) => !targets.includes(status));
    return missing.length ? [`from ${from} on ${sample}: ${missing.join(', ')}`] : [];
  };
  const missing: string[] = [];
  for (const { name } of intakeTypes) {
    missing.push(...await missingFrom(String(name), 'Ready', ['In Progress']), ...await missingFrom(String(name), 'In Progress', deliveryOutcomes));
  }
  return missing;
}

async function checkJira(project: PilotProject, env: NodeJS.ProcessEnv): Promise<{ cloudId: string | null; unavailableTransitions: string[] }> {
  if (!env.JIRA_EMAIL || !env.JIRA_API_TOKEN) {
    throw new ProbeError({ code: 'jira-access', category: 'access', detail: 'Set JIRA_EMAIL and JIRA_API_TOKEN.' });
  }
  const headers = {
    Authorization: 'Basic ' + Buffer.from(`${env.JIRA_EMAIL}:${env.JIRA_API_TOKEN}`).toString('base64'),
    Accept: 'application/json',
  };
  const me = '/rest/api/3/myself';
  let jira = api(project.jira.baseUrl, headers);
  let cloudId: string | null = null;
  let user;
  try {
    user = await jira(me, 'jira-access');
  } catch (error) {
    if (!(error instanceof ProbeError) || error.issue.category !== 'access'
      || (error.status !== 401 && error.status !== 403)) throw error;
    const tenant = await api(project.jira.baseUrl, { Accept: 'application/json' })('/_edge/tenant_info', 'jira-access');
    if (typeof tenant?.cloudId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(tenant.cloudId)) {
      inconclusive('jira-access', 'The configured Jira site did not provide a valid Cloud ID.');
    }
    cloudId = tenant.cloudId;
    jira = api('https://api.atlassian.com/ex/jira/' + tenant.cloudId, headers);
    user = await jira(me, 'jira-access');
  }
  const result = await jira('/rest/api/3/project/' + project.jira.projectKey, 'jira-access');
  if (!user?.accountId || result?.key !== project.jira.projectKey) {
    inconclusive('jira-access', 'Jira did not verify the authenticated account and configured project.');
  }
  return { cloudId, unavailableTransitions: await unavailableJiraTransitions(jira, project.jira.projectKey) };
}

async function branchRequirements(github: Api, repo: string, branch: string) {
  const rules = await collect<{
    type: string;
    parameters?: {
      strict_required_status_checks_policy?: boolean;
      required_status_checks?: { context: string; integration_id?: number }[];
    };
  }>(github, `${repo}/rules/branches/${branch}`, 'branch-protection', (data) => data);
  const classic = await github(
    `${repo}/branches/${branch}/protection/required_status_checks`, 'branch-protection', true,
  );
  const rulesets = rules.filter((rule) => rule.type === 'required_status_checks');
  const classicChecks: { context: string; app_id?: number }[] = classic?.checks
    ?? classic?.contexts?.map((context: string) => ({ context })) ?? [];
  const checks: RequiredCheck[] = classicChecks.map(({ context, app_id }) => ({ context, appId: app_id ?? null }));
  for (const rule of rulesets) {
    for (const check of rule.parameters?.required_status_checks ?? []) {
      checks.push({ context: check.context, appId: check.integration_id ?? null });
    }
  }
  if (checks.some(({ context }) => typeof context !== 'string' || !context)) {
    inconclusive('branch-protection', 'A required check did not have a valid context.');
  }
  return {
    checks: checks.map(({ context, appId }) => ({ context, appId: appId && appId > 0 ? appId : null }))
      .filter((check, i, all) => all.findIndex(({ context, appId }) =>
        context === check.context && appId === check.appId) === i),
    strict: classic?.strict === true || rulesets.some(({ parameters }) =>
      parameters?.strict_required_status_checks_policy === true && parameters.required_status_checks?.length),
    native: rules.some((rule) => rule.type === 'merge_queue'),
  };
}

async function missingCi(github: Api, repo: string, sha: string, checks: RequiredCheck[]) {
  const commit = `${repo}/commits/${sha}`;
  const [runs, statuses] = await Promise.all([
    collect<{ name: string; app?: { id: number }; status: string; conclusion: string }>(
      github, commit + '/check-runs?filter=latest', 'ci', (data) =>
        (data as { check_runs?: unknown } | null)?.check_runs,
    ),
    collect<{ context: string; state: string }>(github, commit + '/statuses', 'ci', (data) => data),
  ]);
  return checks.filter(({ context, appId }) => {
    const matchingRuns = runs.filter((run) => run.name === context && (appId === null || run.app?.id === appId));
    const latestStatus = appId === null ? statuses.find((status) => status.context === context) : undefined;
    return !(matchingRuns.length || latestStatus)
      || matchingRuns.some(({ status, conclusion }) =>
        status !== 'completed' || !['success', 'neutral', 'skipped'].includes(conclusion))
      || (latestStatus !== undefined && latestStatus.state !== 'success');
  });
}

export async function inspectPilot(project: PilotProject, env: NodeJS.ProcessEnv) {
  const issues: Issue[] = [];
  const configuration = (code: string, detail: string) => issues.push({ code, category: 'configuration', detail });
  const recordError = (error: unknown, code: string) => {
    issues.push(error instanceof ProbeError ? error.issue : {
      code, category: 'inconclusive', detail: 'The API returned unexpected data.',
    });
  };
  let eligibility: Eligibility = 'unknown';
  let path: 'native' | 'serialized' | null = null;
  let branch: string | null = null;
  let commit: string | null = null;
  let requiredChecks: RequiredCheck[] = [];
  let jiraCloudId: string | null = null;

  await Promise.all([
    checkJira(project, env).then((result) => {
      jiraCloudId = result.cloudId;
      if (result.unavailableTransitions.length) {
        configuration('jira-transitions-unavailable',
          `Jira cannot move Tasks to every required status. ${result.unavailableTransitions.join('; ')}`);
      }
    }).catch((error: unknown) => recordError(error, 'jira-access')),
    (async () => {
      const token = env.GH_TOKEN ?? env.GITHUB_TOKEN;
      if (!token) {
        throw new ProbeError({ code: 'github-access', category: 'access', detail: 'Set GH_TOKEN or GITHUB_TOKEN.' });
      }
      let githubBase: URL;
      try {
        githubBase = new URL(env.GITHUB_API_URL ?? 'https://api.github.com');
      } catch {
        throw new ProbeError({ code: 'github-access', category: 'configuration', detail: 'GITHUB_API_URL must be a valid HTTPS URL.' });
      }
      if (githubBase.protocol !== 'https:' || githubBase.username || githubBase.password || githubBase.search || githubBase.hash) {
        throw new ProbeError({ code: 'github-access', category: 'configuration', detail: 'GITHUB_API_URL must use HTTPS without credentials, query or fragment.' });
      }
      const githubHeaders = {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      };
      const github = api(githubBase.href.replace(/\/+$/, ''), githubHeaders);
      const graphqlBase = new URL(githubBase.href);
      graphqlBase.pathname = graphqlBase.pathname.replace(/\/api\/v3\/?$/, '/api');
      const githubGraphql = api(graphqlBase.href.replace(/\/+$/, ''), githubHeaders);
      const repo = '/repos/' + project.repository;
      const repository = await github(repo, 'github-access');
      const defaultBranch: unknown = repository?.default_branch;
      if (typeof defaultBranch !== 'string' || !defaultBranch || typeof repository.permissions?.push !== 'boolean') {
        inconclusive('github-access', 'GitHub did not confirm the default branch and repository permissions.');
      }
      branch = defaultBranch;
      if (!repository.permissions.push) {
        issues.push({ code: 'github-access', category: 'access', detail: 'The GitHub account lacks push access.' });
      }
      if (repository.archived || repository.disabled) {
        configuration('repository-inactive', 'The repository is archived or disabled.');
      }
      let eligibilityError: unknown;
      try {
        eligibility = await checkEligibility(github, repository);
      } catch (error) {
        eligibilityError = error;
      }
      const branchName = encodeURIComponent(defaultBranch);
      const info = await github(`${repo}/branches/${branchName}`, 'branch-protection');
      const sha: unknown = info?.commit?.sha;
      if (typeof info?.protected !== 'boolean' || typeof sha !== 'string' || !/^[a-f0-9]{40}$/i.test(sha)) {
        inconclusive('branch-protection', 'GitHub did not confirm branch protection and the branch head.');
      }
      commit = sha;
      if (!info.protected) {
        configuration('branch-unprotected', 'The default branch is not protected.');
        configuration('required-checks-missing', 'The default branch has no required checks.');
        return;
      }
      const requirements = await branchRequirements(github, repo, branchName);
      requiredChecks = requirements.checks;
      const native = requirements.native || (repository.owner?.type === 'Organization' && eligibility !== 'ineligible'
        && await hasClassicMergeQueue(githubGraphql, project.repository, defaultBranch));
      if (native && repository.owner?.type === 'Organization') eligibility = 'eligible';
      if (eligibility === 'unknown') {
        recordError(eligibilityError ?? new ProbeError({
          code: 'merge-queue-eligibility', category: 'inconclusive',
          detail: 'GitHub Merge Queue eligibility could not be established.',
        }), 'merge-queue-eligibility');
      }
      if (!requiredChecks.length) configuration('required-checks-missing', 'The default branch has no required checks.');
      if (eligibility === 'eligible' && !native) {
        configuration('merge-queue-not-configured', 'Enable GitHub Merge Queue on the default branch.');
      }
      if (eligibility === 'ineligible' && !requirements.strict) {
        configuration('strict-checks-missing', 'Require up-to-date branches for serialized merges.');
      }
      if (requiredChecks.length) {
        if (eligibility === 'eligible' && native) path = 'native';
        if (eligibility === 'ineligible' && requirements.strict) path = 'serialized';
      }
      if (requiredChecks.length) {
        const missing = await missingCi(github, repo, sha, requiredChecks);
        if (missing.length) {
          configuration('required-ci-not-passing', 'Required checks not passing on the default branch: ' +
            missing.map(({ context, appId }) => appId ? `${context} (app ${appId})` : context).join(', '));
        }
      }
    })().catch((error: unknown) => recordError(error, 'github-readiness')),
  ]);

  return {
    checkedAt: new Date().toISOString(),
    canAcceptWork: issues.length === 0 && path !== null,
    jiraCloudId,
    branch, commit, requiredChecks,
    mergeQueue: { eligibility, path },
    issues: issues.sort((a, b) => a.code.localeCompare(b.code)),
  };
}
