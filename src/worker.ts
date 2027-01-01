import { readFile } from 'node:fs/promises';
import { NativeConnection, Worker } from '@temporalio/worker';
import type { Pool } from 'pg';
import { createBoundedPool } from './db-pool';
import { createActivities, type ImplementationActivityConfig, type PlannerActivityConfig } from './activities';
import { taskQueue } from './contracts';
import { decisionStore } from './decision-store';
import { createJiraActivities } from './jira-activities';
import { testWriterActivityConfig } from './test-writer-config';
import { createProjectAdmissionReader, createProjectRoutingReader } from './project-intake.js';
import { jiraRunStore } from './jira-runs';
import { jiraFieldPattern } from './jira-webhook';
import { createSlackActivities } from './slack-decision';
import { defaultStage1Bundle, type Stage1Bundle } from './triage-rules';
import type { RequiredVerificationCheck } from './verification';
import { postMergeActivityConfig } from './post-merge-config';
import { deploymentActivityConfig } from './deployment-config';
import { assertProductionRuntimeConfig, isProductionMode, resolveDatabaseConnectionString } from './deployment-security';
import { configuredPublicOrigin } from './public-origin';
import { createProjectDeliveryResolver, type ProjectDeliveryRepositoryConfig } from './project-delivery';
import { createEmergencyControlActivities } from './emergency-controls-activities';
import { workerDeploymentOptionsFromEnv } from './workflow-versioning';
import { telemetryFromEnv } from './telemetry.js';
import { withModelCallAccounting } from './model-call-accounting';
import { withWorkerTelemetry } from './worker-telemetry.js';
import { ClaudeTelemetryBridge, configureClaudeTelemetryBridge } from './claude-telemetry.js';

function bundleLoader(env: NodeJS.ProcessEnv): () => Stage1Bundle | Promise<Stage1Bundle> {
  const path = env.STAGE1_BUNDLE_PATH;
  if (!path) return () => defaultStage1Bundle();
  return async () => JSON.parse(await readFile(path, 'utf8')) as Stage1Bundle;
}

function legacyPilotReader(env: NodeJS.ProcessEnv): () => Promise<unknown> {
  const path = env.JIRA_PILOT_RECORD;
  return async () => {
    if (!path) return null;
    return JSON.parse(await readFile(path, 'utf8'));
  };
}

function jiraActivities(pool: Pool, env: NodeJS.ProcessEnv, readLegacyPilot: () => Promise<unknown>): Partial<ReturnType<typeof createJiraActivities>> {
  if (!env.JIRA_PILOT_RECORD && !env.JIRA_STEP_FIELD) return {};
  const { JIRA_RUN_FIELD, JIRA_STEP_FIELD, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_CLOUD_ID, TEMPORAL_UI_URL } = env;
  const publicOrigin = isProductionMode(env) ? configuredPublicOrigin(env.PC_ERWIN_PUBLIC_API_URL, true) : undefined;
  if (!JIRA_RUN_FIELD || !jiraFieldPattern.test(JIRA_RUN_FIELD) || !JIRA_STEP_FIELD
    || !jiraFieldPattern.test(JIRA_STEP_FIELD) || JIRA_STEP_FIELD === JIRA_RUN_FIELD
    || !JIRA_EMAIL || !JIRA_API_TOKEN || (!publicOrigin && !TEMPORAL_UI_URL)
    || (JIRA_CLOUD_ID && !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(JIRA_CLOUD_ID))) {
    throw new Error('Jira intake requires valid Jira fields, credentials, and Temporal UI URL.');
  }
  const ui = TEMPORAL_UI_URL ? URL.parse(TEMPORAL_UI_URL) : null;
  if (!publicOrigin && (!ui || !['https:', 'http:'].includes(ui.protocol) || ui.username || ui.password || ui.search || ui.hash)) {
    throw new Error('TEMPORAL_UI_URL must be an HTTP(S) URL without credentials, query or fragment.');
  }
  return createJiraActivities({
    runField: JIRA_RUN_FIELD, stepField: JIRA_STEP_FIELD, temporalUi: publicOrigin ? '' : ui!.href.replace(/\/$/, ''), publicOrigin,
    authorization: 'Basic ' + Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64'), cloudId: JIRA_CLOUD_ID,
  }, jiraRunStore(pool), createProjectAdmissionReader(pool, readLegacyPilot), fetch, createProjectRoutingReader(pool, readLegacyPilot));
}

function slackActivities(env: NodeJS.ProcessEnv) {
  const { N8N_DECISION_URL, N8N_DECISION_TOKEN } = env;
  if (!N8N_DECISION_URL && !N8N_DECISION_TOKEN) return {};
  const url = N8N_DECISION_URL && URL.parse(N8N_DECISION_URL);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || url.search || url.hash || !N8N_DECISION_TOKEN) {
    throw new Error('Set an n8n delivery URL and token together to enable human decision notifications.');
  }
  return createSlackActivities({ url: url.href, token: N8N_DECISION_TOKEN,
    publicOrigin: isProductionMode(env) ? configuredPublicOrigin(env.PC_ERWIN_PUBLIC_API_URL, true) : undefined });
}


function agentTaskProposalConfig(env: NodeJS.ProcessEnv) {
  if (env.AGENT_TASK_PROPOSALS_ENABLED !== 'true') return {};
  const { JIRA_BASE_URL, JIRA_PROPOSAL_PROJECT_KEY, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_CLOUD_ID, JIRA_RUN_FIELD, N8N_DECISION_URL, N8N_DECISION_TOKEN } = env;
  if (!JIRA_BASE_URL || !JIRA_PROPOSAL_PROJECT_KEY || !JIRA_EMAIL || !JIRA_API_TOKEN || !JIRA_RUN_FIELD || !N8N_DECISION_URL || !N8N_DECISION_TOKEN) {
    throw new Error('Agent Task proposals require JIRA_BASE_URL, JIRA_PROPOSAL_PROJECT_KEY, Jira credentials, JIRA_RUN_FIELD, N8N_DECISION_URL and N8N_DECISION_TOKEN.');
  }
  return {
    jira: {
      baseUrl: JIRA_BASE_URL,
      projectKey: JIRA_PROPOSAL_PROJECT_KEY,
      authorization: 'Basic ' + Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64'),
      runField: JIRA_RUN_FIELD,
      ...(JIRA_CLOUD_ID ? { cloudId: JIRA_CLOUD_ID } : {}),
    },
    slack: { url: N8N_DECISION_URL, token: N8N_DECISION_TOKEN },
  };
}

function nonempty(value: string | undefined): string | undefined {
  return value?.trim() ? value : undefined;
}

function jsonStringArray(value: string | undefined, name: string): string[] {
  if (!value) return [];
  const parsed = JSON.parse(value) as unknown;
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new Error(`${name} must be a JSON array of strings.`);
  }
  return parsed;
}


function verificationChecks(value: string | undefined): RequiredVerificationCheck[] | undefined {
  if (!value?.trim()) return undefined;
  const parsed = JSON.parse(value) as unknown;
  if (!Array.isArray(parsed) || !parsed.length) throw new Error('VERIFICATION_REQUIRED_CHECKS must be a nonempty JSON array.');
  const kinds = new Set(['tests', 'lint', 'security']);
  return parsed.map((item) => {
    if (typeof item === 'string') {
      if (!item.trim()) throw new Error('VERIFICATION_REQUIRED_CHECKS entries must be nonempty.');
      return { name: item.trim(), kind: 'tests' as const };
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || typeof (item as { name?: unknown }).name !== 'string'
      || !kinds.has(String((item as { kind?: unknown }).kind))) {
      throw new Error('VERIFICATION_REQUIRED_CHECKS entries must be names or {name, kind} objects.');
    }
    const check = item as { name: string; kind: 'tests' | 'lint' | 'security' };
    return { name: check.name.trim(), kind: check.kind };
  });
}

function implementationConfig(env: NodeJS.ProcessEnv): ImplementationActivityConfig {
  const keys = [
    'CLAUDE_CODE_IMPLEMENTER_ACP_COMMAND', 'IMPLEMENTATION_REPOSITORY_PATH', 'IMPLEMENTATION_WORKSPACE_ROOT',
    'IMPLEMENTATION_GITHUB_REPOSITORY', 'IMPLEMENTATION_GITHUB_BASE_BRANCH', 'PC_ERWIN_PROJECT_REPOSITORIES',
  ];
  if (!keys.some((key) => env[key])) return {};
  const command = nonempty(env.CLAUDE_CODE_IMPLEMENTER_ACP_COMMAND) ?? nonempty(env.CLAUDE_CODE_ACP_COMMAND);
  const repositoryPath = nonempty(env.IMPLEMENTATION_REPOSITORY_PATH);
  const workspaceRoot = nonempty(env.IMPLEMENTATION_WORKSPACE_ROOT);
  const repository = nonempty(env.IMPLEMENTATION_GITHUB_REPOSITORY);
  const baseBranch = nonempty(env.IMPLEMENTATION_GITHUB_BASE_BRANCH);
  const token = nonempty(env.GH_TOKEN) ?? nonempty(env.GITHUB_TOKEN);
  const hasProjectScopedConfig = Boolean(
    nonempty(env.PC_ERWIN_PROJECT_REPOSITORIES)
    || nonempty(env.PC_ERWIN_CREDENTIAL_BROKER_COMMAND)
    || Object.keys(env).some((key) => key.startsWith('PC_ERWIN_GITHUB_TOKEN_') && nonempty(env[key])),
  );
  const hasSharedConfig = Boolean(
    repositoryPath && workspaceRoot && repository && baseBranch && token
    && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository),
  );
  if (!command || (!hasSharedConfig && !hasProjectScopedConfig)) {
    throw new Error('Native implementation requires CLAUDE_CODE_IMPLEMENTER_ACP_COMMAND and either shared IMPLEMENTATION_* + GH_TOKEN/GITHUB_TOKEN or Project-scoped PC_ERWIN_PROJECT_REPOSITORIES / credential broker configuration.');
  }
  if (repository && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error(`Invalid IMPLEMENTATION_GITHUB_REPOSITORY: ${repository}.`);
  }
  const args = jsonStringArray(
    nonempty(env.CLAUDE_CODE_IMPLEMENTER_ACP_ARGS) ?? nonempty(env.CLAUDE_CODE_ACP_ARGS),
    'CLAUDE_CODE_IMPLEMENTER_ACP_ARGS',
  );
  const childEnv: NodeJS.ProcessEnv = {
    PATH: env.PATH ?? '',
    HOME: env.HOME ?? '/tmp',
  };
  const envNames = nonempty(env.CLAUDE_CODE_IMPLEMENTER_ACP_ENV) ?? nonempty(env.CLAUDE_CODE_ACP_ENV) ?? '';
  for (const key of envNames.split(',').map((item) => item.trim()).filter(Boolean)) {
    if (!/^[A-Z][A-Z0-9_]{0,99}$/.test(key)) throw new Error(`Invalid implementation ACP environment entry ${key}.`);
    if (env[key] !== undefined) childEnv[key] = env[key];
  }
  const protectedBranches = env.IMPLEMENTATION_PROTECTED_BRANCHES
    ? jsonStringArray(env.IMPLEMENTATION_PROTECTED_BRANCHES, 'IMPLEMENTATION_PROTECTED_BRANCHES')
    : (baseBranch ? [baseBranch] : undefined);
  const reviewerArgs = ['--sandbox=read-only', ...jsonStringArray(
    nonempty(env.CODEX_REVIEWER_ACP_ARGS),
    'CODEX_REVIEWER_ACP_ARGS',
  )];
  const reviewerEnv: NodeJS.ProcessEnv = {
    PATH: env.PATH ?? '',
    HOME: env.HOME ?? '/tmp',
  };
  for (const key of (env.CODEX_REVIEWER_ACP_ENV ?? '').split(',').map((item) => item.trim()).filter(Boolean)) {
    if (!/^[A-Z][A-Z0-9_]{0,99}$/.test(key)) throw new Error(`Invalid CODEX_REVIEWER_ACP_ENV entry ${key}.`);
    if (env[key] !== undefined) reviewerEnv[key] = env[key];
  }
  return {
    command,
    args,
    env: childEnv,
    reviewerCommand: nonempty(env.CODEX_REVIEWER_ACP_COMMAND) ?? 'codex-acp',
    reviewerArgs,
    reviewerEnv,
    repositoryPath,
    workspaceRoot,
    ref: nonempty(env.IMPLEMENTATION_REF),
    environmentFile: nonempty(env.IMPLEMENTATION_ENVIRONMENT_FILE),
    protectedBranches,
    github: (repository || baseBranch || nonempty(env.IMPLEMENTATION_GITHUB_API_URL) || nonempty(env.IMPLEMENTATION_GITHUB_PUSH_REMOTE))
      ? {
          repository: repository ?? '',
          baseBranch: baseBranch ?? 'main',
          token: token ?? '',
          apiUrl: nonempty(env.IMPLEMENTATION_GITHUB_API_URL),
          pushRemote: nonempty(env.IMPLEMENTATION_GITHUB_PUSH_REMOTE),
        }
      : undefined,
    evidenceBaseUrl: nonempty(env.PC_ERWIN_PUBLIC_API_URL),
    credentialBrokerCommand: nonempty(env.PC_ERWIN_CREDENTIAL_BROKER_COMMAND),
    requiredVerificationChecks: verificationChecks(env.VERIFICATION_REQUIRED_CHECKS),
  };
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

function projectRepositoriesFromEnv(env: NodeJS.ProcessEnv): Record<string, ProjectDeliveryRepositoryConfig> | undefined {
  const raw = nonempty(env.PC_ERWIN_PROJECT_REPOSITORIES);
  if (!raw) return undefined;
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('PC_ERWIN_PROJECT_REPOSITORIES must be a JSON object keyed by Project key.');
  }
  return parsed as Record<string, ProjectDeliveryRepositoryConfig>;
}

async function main() {
  assertProductionRuntimeConfig('worker', process.env);
  const telemetry = telemetryFromEnv(process.env);
  const connection = await NativeConnection.connect({ address: process.env.TEMPORAL_ADDRESS });
  const databaseUrl = resolveDatabaseConnectionString(process.env.DATABASE_URL, process.env.DATABASE_PASSWORD);
  const pool = createBoundedPool(
    'worker',
    { connectionString: databaseUrl },
    (error: Error) => console.error('Idle PostgreSQL connection lost', error),
  );
  const postMergeFencePool = createBoundedPool(
    'worker-fence',
    { connectionString: databaseUrl, max: 2 },
    (error: Error) => console.error('Idle PostgreSQL post-merge fence connection lost', error),
  );
  const nativeTelemetry = telemetry.enabled && process.env.PC_ERWIN_NATIVE_CLAUDE_TELEMETRY === 'true'
    ? new ClaudeTelemetryBridge() : undefined;
  try {
    if (nativeTelemetry) {
      await nativeTelemetry.start();
      configureClaudeTelemetryBridge(nativeTelemetry);
    }
    const { recordHumanDecision } = decisionStore(pool);
    const readLegacyPilot = legacyPilotReader(process.env);
    const implementationBase = implementationConfig(process.env);
    const projectDelivery = createProjectDeliveryResolver({
      pool,
      readLegacyPilot,
      projectRepositories: projectRepositoriesFromEnv(process.env),
      credentialBrokerCommand: implementationBase.credentialBrokerCommand ?? nonempty(process.env.PC_ERWIN_CREDENTIAL_BROKER_COMMAND),
      env: process.env,
    });
    const implementation: ImplementationActivityConfig = {
      ...implementationBase,
      projectDelivery,
    };
    const readProjectRouting = createProjectRoutingReader(pool, readLegacyPilot);
    const jira = jiraActivities(pool, process.env, readLegacyPilot);
    const recheck = jira.recheckTaskDescription;
    if (recheck) {
      implementation.descriptionChanged = async (run, description) => (await recheck(run, description)).status === 'changed';
    }
    const postMerge = {
      ...postMergeActivityConfig(process.env, implementation, { readPilot: readProjectRouting }),
      projectDelivery,
      fencePool: postMergeFencePool,
    };
    const deployment = deploymentActivityConfig(process.env, {
      evidenceBaseUrl: implementation.evidenceBaseUrl,
      readPilot: readProjectRouting,
    });
    const workerDeploymentOptions = workerDeploymentOptionsFromEnv(process.env);
    const worker = await Worker.create({
      connection,
      taskQueue,
      workflowsPath: require.resolve('./workflows'),
      ...(workerDeploymentOptions ? { workerDeploymentOptions } : {}),
      activities: withWorkerTelemetry(withModelCallAccounting({
        ...createActivities(pool, bundleLoader(process.env), plannerConfig(process.env), implementation, testWriterActivityConfig(process.env, implementation), agentTaskProposalConfig(process.env), postMerge, deployment),
        ...createEmergencyControlActivities(pool),
        ...jira, recordHumanDecision,
        ...slackActivities(process.env),
      }, pool, undefined, process.env), telemetry),
    });
    await worker.run();
  } finally {
    configureClaudeTelemetryBridge(undefined);
    await nativeTelemetry?.close();
    await telemetry.flush();
    await Promise.all([pool.end(), postMergeFencePool.end(), connection.close()]);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
