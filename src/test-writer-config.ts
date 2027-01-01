import type { TestWriterActivityConfig } from './test-writer-activities';

function nonempty(value: string | undefined): string | undefined {
  return value?.trim() ? value.trim() : undefined;
}

function jsonStringArray(value: string | undefined, name: string): string[] {
  if (!value) return [];
  const parsed = JSON.parse(value) as unknown;
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new Error(`${name} must be a JSON array of strings.`);
  }
  return parsed;
}

function acpEnvironment(env: NodeJS.ProcessEnv, entries: string | undefined, fallback: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  if (!entries) return fallback ? { ...fallback } : { PATH: env.PATH ?? '', HOME: env.HOME ?? '/tmp' };
  const childEnv: NodeJS.ProcessEnv = { PATH: env.PATH ?? '', HOME: env.HOME ?? '/tmp' };
  for (const key of entries.split(',').map((item) => item.trim()).filter(Boolean)) {
    if (!/^[A-Z][A-Z0-9_]{0,99}$/.test(key)) throw new Error(`Invalid CLAUDE_CODE_TEST_WRITER_ACP_ENV entry ${key}.`);
    if (env[key] !== undefined) childEnv[key] = env[key];
  }
  return childEnv;
}

export function testWriterActivityConfig(
  env: NodeJS.ProcessEnv,
  fallback: TestWriterActivityConfig = {},
): TestWriterActivityConfig {
  const specificKeys = [
    'CLAUDE_CODE_TEST_WRITER_ACCOUNT_ALIAS',
    'CLAUDE_CODE_TEST_WRITER_ACP_COMMAND',
    'CLAUDE_CODE_TEST_WRITER_ACP_ARGS',
    'CLAUDE_CODE_TEST_WRITER_ACP_ENV',
    'TEST_WRITER_REPOSITORY_PATH',
    'TEST_WRITER_WORKSPACE_ROOT',
    'TEST_WRITER_REF',
    'TEST_WRITER_ENVIRONMENT_FILE',
  ];
  if (!specificKeys.some((key) => env[key])) return { ...fallback };

  const accountAlias=nonempty(env.CLAUDE_CODE_TEST_WRITER_ACCOUNT_ALIAS);
  const command = nonempty(env.CLAUDE_CODE_TEST_WRITER_ACP_COMMAND) ?? fallback.command ?? nonempty(env.CLAUDE_CODE_ACP_COMMAND);
  const repositoryPath = nonempty(env.TEST_WRITER_REPOSITORY_PATH) ?? fallback.repositoryPath;
  const workspaceRoot = nonempty(env.TEST_WRITER_WORKSPACE_ROOT) ?? fallback.workspaceRoot;
  const hasProjectDelivery = Boolean(fallback.projectDelivery || nonempty(env.PC_ERWIN_PROJECT_REPOSITORIES));
  if ((!command && !accountAlias) || (!hasProjectDelivery && (!repositoryPath || !workspaceRoot))) {
    throw new Error('Independent Test writer configuration requires CLAUDE_CODE_TEST_WRITER_ACP_COMMAND, TEST_WRITER_REPOSITORY_PATH and TEST_WRITER_WORKSPACE_ROOT.');
  }
  const args = env.CLAUDE_CODE_TEST_WRITER_ACP_ARGS
    ? jsonStringArray(env.CLAUDE_CODE_TEST_WRITER_ACP_ARGS, 'CLAUDE_CODE_TEST_WRITER_ACP_ARGS')
    : fallback.args ?? jsonStringArray(env.CLAUDE_CODE_ACP_ARGS, 'CLAUDE_CODE_ACP_ARGS');
  return {
    ...fallback,
    command,
    ...(accountAlias ? {accountAlias,accountEnvironment:env} : {}),
    args,
    env: acpEnvironment(
      env,
      nonempty(env.CLAUDE_CODE_TEST_WRITER_ACP_ENV) ?? nonempty(env.CLAUDE_CODE_ACP_ENV),
      fallback.env,
    ),
    repositoryPath,
    workspaceRoot,
    ref: nonempty(env.TEST_WRITER_REF) ?? fallback.ref,
    environmentFile: nonempty(env.TEST_WRITER_ENVIRONMENT_FILE) ?? fallback.environmentFile,
    credentialBrokerCommand: nonempty(env.PC_ERWIN_CREDENTIAL_BROKER_COMMAND) ?? fallback.credentialBrokerCommand,
  };
}
