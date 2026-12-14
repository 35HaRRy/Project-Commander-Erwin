import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { inspectPilot, type PilotProject } from './pilot-readiness.js';

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a JSON object in the pilot settings.');
  }
  return value as Record<string, unknown>;
}

function parseProject(input: unknown): PilotProject {
  const { repository, jira, confidential, permittedProviders, budget, deploy } = object(input);
  const { baseUrl, projectKey } = object(jira);
  const { monthlyUsd, perTaskUsd } = object(budget);
  const { enabled, target } = object(deploy);
  if (typeof repository !== 'string' || !/^[\w-]+\/[\w.-]+$/.test(repository)
      || ['.', '..'].includes(repository.split('/')[1])) {
    throw new Error('repository must be a GitHub owner/name.');
  }
  if (typeof baseUrl !== 'string' || !/^https:\/\/[a-z0-9-]+\.atlassian\.net\/?$/i.test(baseUrl)
      || typeof projectKey !== 'string' || !/^[A-Z][A-Z0-9_]+$/.test(projectKey)) {
    throw new Error('jira must specify an HTTPS Atlassian Cloud site and an uppercase Jira project key.');
  }
  if (typeof confidential !== 'boolean' || !Array.isArray(permittedProviders) || !permittedProviders.length
      || permittedProviders.some((provider) => typeof provider !== 'string' || !provider.trim())) {
    throw new Error('Set confidential and provide a nonempty permittedProviders list.');
  }
  if (typeof monthlyUsd !== 'number' || !Number.isFinite(monthlyUsd) || monthlyUsd <= 0
      || typeof perTaskUsd !== 'number' || !Number.isFinite(perTaskUsd) || perTaskUsd <= 0 || perTaskUsd > monthlyUsd) {
    throw new Error('Set positive monthlyUsd and perTaskUsd budgets, with perTaskUsd no greater than monthlyUsd.');
  }
  if (typeof enabled !== 'boolean' || (enabled ? typeof target !== 'string' || !target.trim() : target !== null)) {
    throw new Error('Configure deploy with a nonempty target alias when enabled or a null target when disabled.');
  }
  return {
    repository, jira: { baseUrl: new URL(baseUrl).origin, projectKey }, confidential,
    permittedProviders, budget: { monthlyUsd, perTaskUsd }, deploy: { enabled, target: target as string | null },
  };
}

async function register() {
  const [configPath, recordPath, ...rest] = process.argv.slice(2);
  if (!configPath || !recordPath || rest.length || resolve(configPath) === resolve(recordPath)) {
    throw new Error('Usage: node dist/register-pilot.js <settings.json> <pilot-record.json> (use different files).');
  }
  let input: unknown;
  try {
    input = JSON.parse(await readFile(configPath, 'utf8'));
  } catch {
    throw new Error('Could not read the pilot settings as JSON.');
  }
  const project = parseProject(input);
  let registration = 'registered';
  try {
    const existing = object(JSON.parse(await readFile(recordPath, 'utf8')));
    if (existing.version !== 1 || !existing.project || !existing.readiness) {
      throw new Error('Not a pilot record.');
    }
    registration = 're-registered';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('The existing output file is not a readable pilot record; it was not replaced.');
    }
  }
  const readiness = await inspectPilot(project, process.env);
  const record = { version: 1, project, readiness };
  const temporary = join(dirname(recordPath), `.pilot-${randomUUID()}.json`);
  try {
    await writeFile(temporary, JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, recordPath);
  } catch {
    throw new Error('Could not save the pilot record; check the output path and permissions.');
  } finally {
    await rm(temporary, { force: true });
  }
  console.log(JSON.stringify({ registration, record }));
  return readiness.canAcceptWork ? 0 : 1;
}

register().then((exitCode) => {
  process.exitCode = exitCode;
}).catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 2;
});
