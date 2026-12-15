import { spawn } from 'node:child_process';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  isolatedBuildRoles, runIsolatedBuild, type CredentialMaterial, type CredentialRequest, type IsolatedBuildInput,
} from './isolated-build.js';
import { pgCancellationStore } from './cancellation-store.js';

function splitCommandLine(value: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: 'single' | 'double' | null = null;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quote === 'double' && char === '\\') {
      current += value[i + 1] ?? '';
      i++;
    } else if (quote === 'double' && char === '"') {
      quote = null;
    } else if (quote === 'single' && char === "'") {
      quote = null;
    } else if (!quote && char === '"') {
      quote = 'double';
    } else if (!quote && char === "'") {
      quote = 'single';
    } else if (!quote && /\s/.test(char)) {
      if (current) {
        parts.push(current);
        current = '';
      }
    } else {
      current += char;
    }
  }
  if (quote) throw new Error('PC_ERWIN_CREDENTIAL_BROKER_COMMAND has an unterminated quote.');
  if (current) parts.push(current);
  return parts;
}

async function invokeBroker(commandLine: string, request: CredentialRequest): Promise<CredentialMaterial> {
  const [command, ...args] = splitCommandLine(commandLine);
  if (!command) throw new Error('PC_ERWIN_CREDENTIAL_BROKER_COMMAND is empty.');
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, [...args, JSON.stringify(request)], { stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('The credential broker timed out.'));
    }, 15_000);
    timer.unref();
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`The credential broker exited ${code}; broker stderr is intentionally not recorded.`));
        return;
      }
      try {
        resolvePromise(JSON.parse(stdout) as CredentialMaterial);
      } catch {
        reject(new Error('The credential broker did not return a JSON object.'));
      }
    });
  });
}

async function pathsAlias(left: string, right: string): Promise<boolean> {
  if (resolve(left) === resolve(right)) return true;
  try {
    const [leftInfo, rightInfo] = await Promise.all([stat(left), stat(right)]);
    if (leftInfo.dev === rightInfo.dev && leftInfo.ino === rightInfo.ino) return true;
  } catch {
    // One path may not exist yet; canonical parent resolution below still applies.
  }
  try {
    const leftReal = await realpath(left);
    const rightReal = await realpath(right).catch(async () => join(await realpath(dirname(right)), basename(right)));
    return leftReal === rightReal;
  } catch {
    return false;
  }
}

function parseInput(value: unknown): IsolatedBuildInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('The isolated build request must be a JSON object.');
  }
  const input = value as Record<string, unknown>;
  const allowed = new Set(['repositoryPath', 'ref', 'jiraKey', 'run', 'role', 'workspaceRoot', 'environmentFile', 'cleanup']);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new Error(`The isolated build request contains unsupported field ${key}.`);
  }
  if (typeof input.repositoryPath !== 'string' || typeof input.workspaceRoot !== 'string'
    || typeof input.jiraKey !== 'string' || typeof input.run !== 'number') {
    throw new Error('repositoryPath, workspaceRoot, jiraKey and run are required.');
  }
  if (input.role !== undefined && !isolatedBuildRoles.includes(input.role as never)) {
    throw new Error(`role must be one of: ${isolatedBuildRoles.join(', ')}.`);
  }
  for (const key of ['ref', 'environmentFile'] as const) {
    if (input[key] !== undefined && typeof input[key] !== 'string') throw new Error(`${key} must be a string.`);
  }
  if (input.cleanup !== undefined && typeof input.cleanup !== 'boolean') throw new Error('cleanup must be boolean.');
  return input as unknown as IsolatedBuildInput;
}

async function main() {
  const [requestPath, recordPath, ...rest] = process.argv.slice(2);
  if (!requestPath || !recordPath || rest.length || await pathsAlias(requestPath, recordPath)) {
    throw new Error('Usage: node dist/run-isolated-build.js <build-request.json> <build-record.json> (use different files).');
  }
  let input: unknown;
  try {
    input = JSON.parse(await readFile(requestPath, 'utf8'));
  } catch {
    throw new Error('Could not read the isolated build request as JSON.');
  }
  const brokerCommand = process.env.PC_ERWIN_CREDENTIAL_BROKER_COMMAND;
  const artifactPool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL }) : null;
  let record;
  try {
    const cancellationStore = artifactPool ? pgCancellationStore(artifactPool) : null;
    record = await runIsolatedBuild(parseInput(input), {
      credentialBroker: brokerCommand ? (request) => invokeBroker(brokerCommand, request) : undefined,
      artifactRegistrar: cancellationStore
        ? (artifact) => cancellationStore.registerRunArtifact(
          artifact.run, artifact.artifactType, artifact.artifactKey, artifact.detail,
        )
        : undefined,
    });
  } finally {
    await artifactPool?.end();
  }
  const temporary = join(dirname(recordPath), `.isolated-build-${randomUUID()}.json`);
  try {
    await writeFile(temporary, JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, recordPath);
  } catch {
    throw new Error('Could not save the isolated build record; check the output path and permissions.');
  } finally {
    await rm(temporary, { force: true });
  }
  console.log(JSON.stringify({ build: 'completed', record }));
  return record.status === 'succeeded' ? 0 : 1;
}

main().then((exitCode) => {
  process.exitCode = exitCode;
}).catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 2;
});
