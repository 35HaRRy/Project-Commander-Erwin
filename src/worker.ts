import { readFile } from 'node:fs/promises';
import { NativeConnection, Worker } from '@temporalio/worker';
import { Pool } from 'pg';
import { createActivities, type PlannerActivityConfig } from './activities';
import { taskQueue } from './contracts';
import { decisionStore } from './decision-store';
import { createJiraActivities } from './jira-activities';
import { jiraRunStore } from './jira-runs';
import { jiraFieldPattern } from './jira-webhook';
import { createSlackActivities } from './slack-decision';
import { defaultStage1Bundle, type Stage1Bundle } from './triage-rules';

function bundleLoader(env: NodeJS.ProcessEnv): () => Stage1Bundle | Promise<Stage1Bundle> {
  const path = env.STAGE1_BUNDLE_PATH;
  if (!path) return () => defaultStage1Bundle();
  return async () => JSON.parse(await readFile(path, 'utf8')) as Stage1Bundle;
}

function jiraActivities(pool: Pool, env: NodeJS.ProcessEnv) {
  if (!env.JIRA_PILOT_RECORD) return {};
  const path = env.JIRA_PILOT_RECORD;
  const { JIRA_RUN_FIELD, JIRA_STEP_FIELD, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_CLOUD_ID, TEMPORAL_UI_URL } = env;
  if (!JIRA_RUN_FIELD || !jiraFieldPattern.test(JIRA_RUN_FIELD) || !JIRA_STEP_FIELD
    || !jiraFieldPattern.test(JIRA_STEP_FIELD) || JIRA_STEP_FIELD === JIRA_RUN_FIELD
    || !JIRA_EMAIL || !JIRA_API_TOKEN || !TEMPORAL_UI_URL
    || (JIRA_CLOUD_ID && !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(JIRA_CLOUD_ID))) {
    throw new Error('Jira intake requires valid Jira fields, credentials, and Temporal UI URL.');
  }
  const ui = URL.parse(TEMPORAL_UI_URL);
  if (!ui || !['https:', 'http:'].includes(ui.protocol) || ui.username || ui.password || ui.search || ui.hash) {
    throw new Error('TEMPORAL_UI_URL must be an HTTP(S) URL without credentials, query or fragment.');
  }
  return createJiraActivities({
    runField: JIRA_RUN_FIELD, stepField: JIRA_STEP_FIELD, temporalUi: ui.href.replace(/\/$/, ''),
    authorization: 'Basic ' + Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64'), cloudId: JIRA_CLOUD_ID,
  }, jiraRunStore(pool), async () => JSON.parse(await readFile(path, 'utf8')));
}

function slackActivities({ N8N_DECISION_URL, N8N_DECISION_TOKEN }: NodeJS.ProcessEnv) {
  if (!N8N_DECISION_URL && !N8N_DECISION_TOKEN) return {};
  const url = N8N_DECISION_URL && URL.parse(N8N_DECISION_URL);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || url.search || url.hash || !N8N_DECISION_TOKEN) {
    throw new Error('Set an n8n delivery URL and token together to enable human decision notifications.');
  }
  return createSlackActivities({ url: url.href, token: N8N_DECISION_TOKEN });
}

function plannerConfig(env: NodeJS.ProcessEnv): PlannerActivityConfig {
  const command = env.CLAUDE_CODE_ACP_COMMAND;
  if (!command) return {};
  if (!env.CLAUDE_CODE_ACP_WORKSPACE) {
    throw new Error('CLAUDE_CODE_ACP_WORKSPACE is required when CLAUDE_CODE_ACP_COMMAND is configured.');
  }
  let args: string[] = [];
  if (env.CLAUDE_CODE_ACP_ARGS) {
    const parsed = JSON.parse(env.CLAUDE_CODE_ACP_ARGS) as unknown;
    if (!Array.isArray(parsed) || parsed.some((arg) => typeof arg !== 'string')) {
      throw new Error('CLAUDE_CODE_ACP_ARGS must be a JSON array of strings.');
    }
    args = parsed;
  }
  const childEnv: NodeJS.ProcessEnv = {
    PATH: env.PATH ?? '',
    HOME: env.HOME ?? '/tmp',
  };
  for (const key of (env.CLAUDE_CODE_ACP_ENV ?? '').split(',').map((item) => item.trim()).filter(Boolean)) {
    if (!/^[A-Z][A-Z0-9_]{0,99}$/.test(key)) throw new Error(`Invalid CLAUDE_CODE_ACP_ENV entry ${key}.`);
    if (env[key] !== undefined) childEnv[key] = env[key];
  }
  return {
    command,
    args,
    cwd: env.CLAUDE_CODE_ACP_WORKSPACE,
    env: childEnv,
  };
}

async function main() {
  const connection = await NativeConnection.connect({ address: process.env.TEMPORAL_ADDRESS });
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  pool.on('error', (error: Error) => console.error('Idle PostgreSQL connection lost', error));
  try {
    const { recordHumanDecision } = decisionStore(pool);
    const worker = await Worker.create({
      connection,
      taskQueue,
      workflowsPath: require.resolve('./workflows'),
      activities: {
        ...createActivities(pool, bundleLoader(process.env), plannerConfig(process.env)),
        ...jiraActivities(pool, process.env), recordHumanDecision,
        ...slackActivities(process.env),
      },
    });
    await worker.run();
  } finally {
    await Promise.all([pool.end(), connection.close()]);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
