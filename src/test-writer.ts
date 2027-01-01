import { protectedWorkspacePath } from './workspace-protection';
import { rolePrompt } from './agent-content-boundary';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { TaskPlan } from './planner';

export interface AcceptanceTestWrite {
  path: string;
  content: string;
}

export interface AcceptanceTestFileRecord {
  path: string;
  sha256: string;
  bytes: number;
}

export interface AcceptanceTestFailure {
  name: string;
  file: string;
  criterion: string;
  detail: string;
}

export interface AcceptanceTestCatalog {
  files: AcceptanceTestFileRecord[];
  failingTests: AcceptanceTestFailure[];
}

const jiraKeyPattern = /^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$/;
const testExtensionPattern = /\.test\.(?:cjs|js|mjs|ts|tsx)$/;

function assertJiraKey(jiraKey: string): void {
  if (!jiraKeyPattern.test(jiraKey)) throw new Error('A valid Jira key is required for the acceptance test write scope.');
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function acceptanceTestWriteScope(jiraKey: string): string {
  assertJiraKey(jiraKey);
  return `test/acceptance/${jiraKey}/`;
}

function normalizeProjectPath(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 500 || value.includes('\0')) {
    throw new Error(`${field} must be a nonempty project-relative path of at most 500 characters.`);
  }
  const path = value.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (path.startsWith('/') || /^[A-Za-z]:\//.test(path) || path.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`${field} must be a project-relative path inside the repository.`);
  }
  return path;
}

export function validateAcceptanceTestPath(jiraKey: string, value: unknown, field = 'Acceptance test write path'): string {
  const path = normalizeProjectPath(value, field);
  if (protectedWorkspacePath(path)) throw new Error('workspace-protection-denied');
  if (!path.startsWith(acceptanceTestWriteScope(jiraKey)) || !testExtensionPattern.test(path)) {
    throw new Error(`${path} is outside the acceptance test write scope or is not an acceptance test file.`);
  }
  return path;
}

export function validateAcceptanceTestWrites(jiraKey: string, writes: unknown): AcceptanceTestWrite[] {
  if (!Array.isArray(writes) || writes.length === 0 || writes.length > 20) {
    throw new Error('The Test writer must produce at least one and at most 20 acceptance test files.');
  }
  const seen = new Set<string>();
  return writes.map((candidate, index) => {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
      throw new Error(`Acceptance test write ${index + 1} must be an object.`);
    }
    const write = candidate as Record<string, unknown>;
    const path = validateAcceptanceTestPath(jiraKey, write.path, `Acceptance test write path ${index + 1}`);
    if (seen.has(path)) throw new Error(`Duplicate acceptance test file ${path}.`);
    seen.add(path);
    if (typeof write.content !== 'string' || !write.content.trim() || write.content.length > 100_000) {
      throw new Error(`${path} must have nonempty text content of at most 100000 characters.`);
    }
    if (!/\b(?:test|it)\s*\(/.test(write.content)) {
      throw new Error(`${path} does not look like an acceptance test file.`);
    }
    return { path, content: write.content };
  });
}

function insidePath(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export async function writeAcceptanceTestFiles(cwd: string, jiraKey: string, candidateWrites: unknown): Promise<AcceptanceTestWrite[]> {
  const writes = validateAcceptanceTestWrites(jiraKey, candidateWrites);
  const root = await realpath(cwd);
  for (const write of writes) {
    const path = resolve(cwd, write.path);
    const parent = dirname(path);
    let componentPath = root;
    for (const component of dirname(write.path).split('/')) {
      componentPath = join(componentPath, component);
      const existingComponent = await lstat(componentPath).catch(() => null);
      if (existingComponent?.isSymbolicLink()) throw new Error('The acceptance test write path must not use linked directories.');
    }
    await mkdir(parent, { recursive: true });
    const realParent = await realpath(parent);
    if (!insidePath(root, realParent)) throw new Error('The acceptance test write parent escapes the project workspace.');
    if (realParent !== resolve(root, dirname(write.path))) throw new Error('The acceptance test write path must not use linked directories.');
    const existing = await lstat(path).catch(() => null);
    if (existing?.isSymbolicLink() || (existing?.nlink ?? 0) > 1) {
      throw new Error('The acceptance test write target must not be a link.');
    }
    if (existing?.isFile() && await readFile(path, 'utf8') !== write.content) {
      throw new Error('The acceptance test write must not overwrite an existing acceptance test with different content.');
    }
    await writeFile(path, write.content, 'utf8');
  }
  return writes;
}

export function validateAcceptanceTestFailures(value: unknown, files: AcceptanceTestFileRecord[]): AcceptanceTestFailure[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100) {
    throw new Error('The Test writer must record at least one failing acceptance test.');
  }
  const paths = new Set(files.map((file) => file.path));
  return value.map((candidate, index) => {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
      throw new Error(`Failing acceptance test ${index + 1} must be an object.`);
    }
    const failure = candidate as Record<string, unknown>;
    for (const field of ['name', 'file', 'criterion', 'detail'] as const) {
      if (typeof failure[field] !== 'string' || !(failure[field] as string).trim() || (failure[field] as string).length > 1000) {
        throw new Error(`Failing acceptance test ${index + 1} must include a nonempty ${field}.`);
      }
    }
    const file = normalizeProjectPath(failure.file, `Failing acceptance test file ${index + 1}`);
    if (!paths.has(file)) throw new Error(`Failing acceptance test ${index + 1} refers to unwritten file ${file}.`);
    return {
      name: (failure.name as string).trim(),
      file,
      criterion: (failure.criterion as string).trim(),
      detail: (failure.detail as string).trim(),
    };
  });
}

export function catalogFromWrites(jiraKey: string, writes: unknown, failures: unknown): AcceptanceTestCatalog {
  const validatedWrites = validateAcceptanceTestWrites(jiraKey, writes);
  const files = validatedWrites.map((write) => ({
    path: write.path,
    sha256: sha256Text(write.content),
    bytes: Buffer.byteLength(write.content, 'utf8'),
  }));
  return { files, failingTests: validateAcceptanceTestFailures(failures, files) };
}

function testName(criterion: string): string {
  const cleaned = criterion.replace(/\s+/g, ' ').trim();
  return `acceptance: ${cleaned}`;
}

function escapeJsString(text: string): string {
  return JSON.stringify(text);
}

export function createSimulatedAcceptanceTestCatalog(jiraKey: string, plan: TaskPlan): AcceptanceTestCatalog {
  const path = `${acceptanceTestWriteScope(jiraKey)}acceptance.test.mjs`;
  const content = [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    '',
    ...plan.acceptanceCriteria.flatMap((criterion) => [
      `test(${escapeJsString(testName(criterion))}, () => {`,
      `  assert.fail(${escapeJsString(`Acceptance test written before implementation; expected to fail: ${criterion}`)});`,
      '});',
      '',
    ]),
  ].join('\n');
  return catalogFromWrites(jiraKey, [{ path, content }], plan.acceptanceCriteria.map((criterion) => ({
    name: testName(criterion),
    file: path,
    criterion,
    detail: 'Expected to fail before implementation because the Implementer has not started.',
  })));
}

export function createTestWriterPrompt(jiraKey: string, plan: TaskPlan): string {
  const scope = acceptanceTestWriteScope(jiraKey);
  return rolePrompt([
    `Write independent acceptance tests for Jira Task ${jiraKey} before any implementation exists.`,
    'Use only the planner specification and acceptance criteria below. Do not inspect or infer implementation state.',
    `You may write only acceptance test files below ${scope}. Each filename must end in .test.mjs, .test.js, .test.cjs, .test.ts or .test.tsx.`,
    'Do not write production code, package/configuration files, specifications, or anything outside that scope. Do not implement the plan.',
    'Write the tests through the host filesystem, then return exactly one JSON object and no Markdown fence or commentary.',
    'The object must contain exactly one key, failingTests, an array of objects with name, file, criterion and detail.',
    'Every failingTests entry must reference a file you wrote. The tests are expected to fail now because implementation has not started.',
  ], { specification: plan.specification, acceptanceCriteria: plan.acceptanceCriteria });
}
