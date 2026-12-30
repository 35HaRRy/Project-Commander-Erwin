import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { Client, Connection, WorkflowNotFoundError } from '@temporalio/client';
import { createBoundedPool } from './db-pool.js';
import { pgCancellationStore } from './cancellation-store.js';
import { splitCommandLine } from './credential-broker.js';
import { createGitHubScaffoldingClient } from './github-scaffolding.js';
import { inspectPilot } from './pilot-readiness.js';
import {
  offboardProject,
  onboardProject,
  parseProjectLifecycleSettings,
  type ActiveRun,
  type OffboardingMode,
  type ProjectLifecycleSettings,
} from './project-lifecycle.js';
import { pgProjectLifecycleStore, reconcileProjectBudget } from './project-store.js';

function usage(): never {
  throw new Error([
    'Usage:',
    '  node dist/project-lifecycle-command.js migrate',
    '  node dist/project-lifecycle-command.js budgets [project-key [keep|registered revision]]',
    '  node dist/project-lifecycle-command.js onboard <settings.json>',
    '  node dist/project-lifecycle-command.js offboard <project-key> <drain|cancel> <actor>',
  ].join('\n'));
}

function databaseUrl(env: NodeJS.ProcessEnv): string {
  const url = env.PROJECT_LIFECYCLE_DATABASE_URL ?? env.DATABASE_URL;
  if (!url) throw new Error('Set PROJECT_LIFECYCLE_DATABASE_URL or DATABASE_URL.');
  return url;
}

async function invokeRevocation(commandLine: string, project: ProjectLifecycleSettings): Promise<void> {
  const [command, ...args] = splitCommandLine(commandLine);
  if (!command) throw new Error('PC_ERWIN_PROJECT_REVOKE_COMMAND is empty.');
  const request = {
    action: 'revoke-project-access',
    projectKey: project.jira.projectKey,
    repository: project.repository,
    credentialNamespace: project.operations.credentialNamespace,
  };
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, [...args, JSON.stringify(request)], { stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('The project access revocation command timed out.'));
    }, 15_000);
    timer.unref();
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`The project access revocation command exited ${code}; stderr is intentionally not recorded.`));
        return;
      }
      if (stdout.trim()) {
        try {
          JSON.parse(stdout);
        } catch {
          reject(new Error('The project access revocation command did not return JSON.'));
          return;
        }
      }
      resolvePromise();
    });
  });
}

async function migrate(env: NodeJS.ProcessEnv): Promise<void> {
  const path = env.PROJECT_LIFECYCLE_MIGRATION_PATH ?? 'db/013-project-lifecycle.sql';
  const sql = await readFile(path, 'utf8');
  const pool = createBoundedPool(
    'migration',
    { connectionString: databaseUrl(env) },
    (error: Error) => console.error('Idle project-lifecycle migration connection lost', error),
    env,
  );
  try {
    await pool.query(sql);
    console.log(JSON.stringify({ migration: path, applied: true }));
  } finally {
    await pool.end();
  }
}

async function onboard(settingsPath: string, env: NodeJS.ProcessEnv): Promise<number> {
  const token = env.GH_TOKEN ?? env.GITHUB_TOKEN;
  if (!token) throw new Error('Set GH_TOKEN or GITHUB_TOKEN.');
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(settingsPath, 'utf8'));
  } catch {
    throw new Error('Could not read the project lifecycle settings as JSON.');
  }
  const project = parseProjectLifecycleSettings(raw);
  const githubApiUrl = env.PROJECT_LIFECYCLE_GITHUB_API_URL ?? env.GITHUB_API_URL;
  const pool = createBoundedPool(
    'cli',
    { connectionString: databaseUrl(env), max: 2 },
    (error: Error) => console.error('Idle project-lifecycle onboard connection lost', error),
    env,
  );
  try {
    const result = await onboardProject(project, {
      store: pgProjectLifecycleStore(pool),
      scaffold: createGitHubScaffoldingClient({
        repository: project.repository,
        token,
        apiUrl: githubApiUrl,
      }),
      inspect: (input) => inspectPilot(input, { ...env, ...(githubApiUrl && { GITHUB_API_URL: githubApiUrl }) }),
    });
    const budget = await reconcileProjectBudget(pool, project.jira.projectKey);
    console.log(JSON.stringify({ action: 'onboard', result, budget }));
    return result.status === 'ready' ? 0 : 1;
  } finally {
    await pool.end();
  }
}

async function offboard(projectKey: string, mode: OffboardingMode, actor: string, env: NodeJS.ProcessEnv): Promise<number> {
  const pool = createBoundedPool(
    'cli',
    { connectionString: databaseUrl(env), max: 3 },
    (error: Error) => console.error('Idle project-lifecycle offboard connection lost', error),
    env,
  );
  let temporal: Client | undefined;
  let connection: Connection | undefined;
  try {
    const cancellationStore = pgCancellationStore(pool);
    const temporalClient = async () => {
      if (!env.TEMPORAL_ADDRESS) throw new Error('Set TEMPORAL_ADDRESS to inspect or cancel active project Runs.');
      if (!temporal) {
        connection = await Connection.connect({ address: env.TEMPORAL_ADDRESS });
        temporal = new Client({ connection });
      }
      return temporal;
    };
    const cancelRun = async (run: ActiveRun, canceller: string) => {
      const client = await temporalClient();
      const handle = client.workflow.getHandle(run.workflowId);
      let description;
      try {
        description = await handle.describe();
      } catch (error) {
        if (error instanceof WorkflowNotFoundError) return;
        throw error;
      }
      if (description.status.name !== 'RUNNING') return;
      const requested = await cancellationStore.requestCancellation({
        jiraKey: run.jiraKey,
        run: run.run,
        workflowId: run.workflowId,
        executionId: description.runId,
        actor: canceller,
        reason: `Project ${projectKey} offboarding`,
        scope: 'run',
      });
      try {
        await handle.cancel();
      } catch (error) {
        if (!(error instanceof WorkflowNotFoundError)) throw error;
        if (!requested.duplicate) await cancellationStore.deleteCancellation(run);
      }
    };
    const revokeAccess = async (project: ProjectLifecycleSettings) => {
      const command = env.PC_ERWIN_PROJECT_REVOKE_COMMAND;
      if (!command) {
        throw new Error('Set PC_ERWIN_PROJECT_REVOKE_COMMAND before access can be revoked safely.');
      }
      await invokeRevocation(command, project);
    };
    const result = await offboardProject(projectKey, mode, actor, {
      store: pgProjectLifecycleStore(pool),
      activeRuns: async (key) => {
        const candidates = new Map<string, ActiveRun>();
        for (const run of await cancellationStore.activeLeadRuns()) {
          if (run.jiraKey.split('-')[0] === key) candidates.set(run.workflowId, run);
        }
        const { rows } = await pool.query<{ jira_key: string; run: number }>(
          `SELECT jira_key, run FROM jira_runs WHERE split_part(jira_key, '-', 1) = $1`,
          [key],
        );
        for (const row of rows) {
          const workflowId = `jira-lead/${row.jira_key}/${row.run}`;
          candidates.set(workflowId, { jiraKey: row.jira_key, run: row.run, workflowId });
        }
        if (!candidates.size) return [];
        const client = await temporalClient();
        const active: ActiveRun[] = [];
        for (const run of candidates.values()) {
          try {
            const description = await client.workflow.getHandle(run.workflowId).describe();
            if (description.status.name === 'RUNNING') active.push(run);
          } catch (error) {
            if (!(error instanceof WorkflowNotFoundError)) throw error;
          }
        }
        return active;
      },
      cancelRun,
      revokeAccess,
    });
    console.log(JSON.stringify({ action: 'offboard', result }));
    return result.status === 'retired' ? 0 : 1;
  } finally {
    await Promise.all([pool.end(), connection?.close()].filter(Boolean));
  }
}

async function main(): Promise<number> {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'budgets') {
    const [key, choice, revision] = args;
    if (args.length > 1 && (args.length !== 3 || !revision || (choice !== 'keep' && choice !== 'registered'))) usage();
    const pool = createBoundedPool(
      'cli',
      { connectionString: databaseUrl(process.env), max: 1 },
      (error: Error) => console.error('Idle project-lifecycle budgets connection lost', error),
    );
    try {
      const keys: string[] = key ? [key] : (await pool.query<{ project_key: string }>(
        'SELECT project_key FROM project_lifecycle ORDER BY project_key',
      )).rows.map(row => row.project_key);
      for (const projectKey of keys) {
        const report = await reconcileProjectBudget(pool, projectKey,
          choice === 'keep' || choice === 'registered' ? { choice, revision } : undefined);
        console.log(JSON.stringify(report));
      }
      return 0;
    } finally {
      await pool.end();
    }
  }
  if (command === 'migrate' && args.length === 0) {
    await migrate(process.env);
    return 0;
  }
  if (command === 'onboard' && args.length === 1) return onboard(args[0], process.env);
  if (command === 'offboard' && args.length === 3) {
    return offboard(args[0], args[1] as OffboardingMode, args[2], process.env);
  }
  usage();
}

main().then((exitCode) => {
  process.exitCode = exitCode;
}).catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 2;
});
