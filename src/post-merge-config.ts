import type { ImplementationActivityConfig } from './activities';
import type { PostMergeActivityConfig } from './post-merge-activities';

function validHttpUrl(value: string, name: string): string {
  const url = URL.parse(value);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be an HTTP(S) URL without credentials, query or fragment.`);
  }
  return url.href.replace(/\/+$/, '');
}

export function validJiraBaseUrl(value: string): string {
  const url = URL.parse(value);
  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url?.hostname ?? '');
  if (!url || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw new Error('JIRA_BASE_URL must use HTTPS, or loopback HTTP for local fixtures, so post-merge credentials are never sent in plaintext.');
  }
  return validHttpUrl(value, 'JIRA_BASE_URL');
}

export function postMergeActivityConfig(
  env: NodeJS.ProcessEnv,
  implementation: Pick<ImplementationActivityConfig, 'github' | 'evidenceBaseUrl'> = {},
  runtime: Pick<PostMergeActivityConfig, 'readPilot' | 'jiraFetch'> = {},
): PostMergeActivityConfig {
  const config: PostMergeActivityConfig = {
    ...(implementation.github ? { github: implementation.github } : {}),
    ...(implementation.evidenceBaseUrl ? { evidenceBaseUrl: implementation.evidenceBaseUrl } : {}),
  };
  if (runtime.readPilot) config.readPilot = runtime.readPilot;
  if (runtime.jiraFetch) config.jiraFetch = runtime.jiraFetch;
  const configured = ['JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_API_TOKEN'].some((key) => env[key]?.trim());
  if (!configured) return config;
  const { JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_CLOUD_ID, JIRA_RUN_FIELD } = env;
  if (!JIRA_EMAIL || !JIRA_API_TOKEN || !JIRA_RUN_FIELD || !/^customfield_[1-9][0-9]*$/.test(JIRA_RUN_FIELD)
    || (JIRA_CLOUD_ID && !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(JIRA_CLOUD_ID))) {
    throw new Error('Jira post-merge close requires JIRA_EMAIL, JIRA_API_TOKEN, a valid JIRA_RUN_FIELD and a valid optional JIRA_CLOUD_ID; JIRA_BASE_URL may be supplied statically or resolved from the admitted project.');
  }
  config.jira = {
    ...(JIRA_BASE_URL ? { baseUrl: validJiraBaseUrl(JIRA_BASE_URL) } : {}),
    authorization: 'Basic ' + Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64'),
    runField: JIRA_RUN_FIELD,
    ...(JIRA_CLOUD_ID ? { cloudId: JIRA_CLOUD_ID } : {}),
  };
  return config;
}
