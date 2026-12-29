import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import type { Pool } from 'pg';
import type { RunIdentity } from './contracts';
import { invokeCredentialBroker } from './credential-broker';
import type { ImplementationGitHubConfig } from './implementation';
import type { CredentialMaterial, CredentialRequest } from './isolated-build';
import {
  parseProjectLifecycleSettings,
  type ProjectLifecycleRecord,
  type ProjectLifecycleStatus,
} from './project-lifecycle';

export type ProjectIsolationErrorCode =
  | 'ProjectKeyInvalid'
  | 'ProjectNotRegistered'
  | 'ProjectNotDeliverable'
  | 'ProjectRepositoryOwnershipAmbiguous'
  | 'ProjectWorkspaceOverlap'
  | 'ProjectCredentialNamespaceConflict'
  | 'ProjectRepositoryMismatch'
  | 'ProjectPullRequestRepositoryMismatch'
  | 'ProjectGitRemoteMismatch'
  | 'ProjectRepositoryPathMissing'
  | 'ProjectCredentialScopeMissing'
  | 'ProjectCredentialScopeMismatch';

export class ProjectIsolationError extends Error {
  constructor(message: string, readonly code: ProjectIsolationErrorCode) {
    super(message);
    this.name = 'ProjectIsolationError';
  }
}

export interface ProjectDeliveryScope {
  projectKey: string;
  repository: string;
  workspaceRoot: string;
  credentialNamespace: string;
}

export interface ProjectDeliveryRepositoryConfig {
  repositoryPath?: string;
  baseBranch?: string;
  apiUrl?: string;
  pushRemote?: string;
  ref?: string;
  environmentFile?: string;
  protectedBranches?: string[];
  token?: string;
}

export interface ProjectDeliveryFallbackConfig {
  repositoryPath?: string;
  workspaceRoot?: string;
  ref?: string;
  environmentFile?: string;
  protectedBranches?: string[];
  github?: ImplementationGitHubConfig;
  credentialBrokerCommand?: string;
}

export interface ProjectOwnershipTarget {
  repository?: string;
  pullRequestUrl?: string;
  repositoryPath?: string;
  remote?: string;
}

export interface ResolvedProjectDelivery {
  managed: boolean;
  scope: ProjectDeliveryScope | null;
  repositoryPath?: string;
  workspaceRoot?: string;
  ref?: string;
  environmentFile?: string;
  protectedBranches?: string[];
  github?: ImplementationGitHubConfig;
  assertOwnership(target?: ProjectOwnershipTarget): Promise<void>;
  issueGitHubToken(operation: 'read' | 'write'): Promise<string>;
}

export interface ProjectDeliveryResolveOptions {
  operation: 'read' | 'write';
  expectedRepository?: string;
  pullRequestUrl?: string;
  repositoryPath?: string;
  workspaceRoot?: string;
  ref?: string;
  baseBranch?: string;
  apiUrl?: string;
  pushRemote?: string;
  environmentFile?: string;
  protectedBranches?: string[];
  credentialBrokerCommand?: string;
  allowOffboardingCancel?: boolean;
  requireRepositoryPath?: boolean;
}

export interface ManagedProjectDelivery {
  scope: ProjectDeliveryScope;
  repositoryPath: string;
  workspaceRoot: string;
  ref?: string;
  environmentFile?: string;
  protectedBranches?: string[];
  github: ImplementationGitHubConfig;
}

export interface ProjectDeliveryResolver {
  resolve(run: RunIdentity, fallback?: ProjectDeliveryFallbackConfig): Promise<ResolvedProjectDelivery>;
  resolveDelivery(run: RunIdentity, options: ProjectDeliveryResolveOptions): Promise<ManagedProjectDelivery | null>;
  assertGitHubWriteAllowed(run: RunIdentity, target: ProjectOwnershipTarget): Promise<void>;
}

export type ProjectDeliveryRecord = ProjectLifecycleRecord;

interface ProjectLifecycleRow {
  project_key: string;
  repository: string;
  lifecycle_status: ProjectLifecycleStatus;
  intake_enabled: boolean;
  settings: unknown;
  workspace_root: string;
  credential_namespace: string;
  onboarding_pr: unknown;
  readiness: unknown;
  offboarding: unknown;
}

const projectKeyPattern = /^[A-Z][A-Z0-9_]+$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function normalizeRepo(value: string): string {
  return value.trim().toLowerCase();
}

function cleanPath(value: string): string {
  return resolve(value).replace(/\/+$/, '') || '/';
}

function pathsOverlap(left: string, right: string): boolean {
  const a = cleanPath(left);
  const b = cleanPath(right);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function projectKeyFromRun(jiraKey: string): string {
  const dash = jiraKey.indexOf('-');
  if (dash <= 0 || dash === jiraKey.length - 1) {
    throw new ProjectIsolationError(`Run Jira key "${jiraKey}" does not contain a valid Project prefix.`, 'ProjectKeyInvalid');
  }
  const prefix = jiraKey.slice(0, dash);
  if (!projectKeyPattern.test(prefix)) {
    throw new ProjectIsolationError(`Run Jira key "${jiraKey}" has an invalid Project key "${prefix}".`, 'ProjectKeyInvalid');
  }
  return prefix;
}

function validRepository(candidate: string): string | null {
  const cleaned = candidate.trim().replace(/\.git$/i, '');
  if (!repositoryPattern.test(cleaned)) return null;
  const [owner, name] = cleaned.split('/');
  if (!owner || !name || owner === '.' || owner === '..' || name === '.' || name === '..') return null;
  return `${owner}/${name}`;
}

export function parseGitHubRepositoryFromUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // SCP-style SSH URL: git@github.com:owner/repo.git
  const scp = /^[^@\s/]+@[^:\s/]+:(.+)$/.exec(trimmed);
  if (scp && !trimmed.includes('://')) {
    const parts = scp[1].replace(/^\/+/, '').split('/').filter(Boolean);
    if (parts.length >= 2) return validRepository(`${parts[0]}/${parts[1]}`);
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!['http:', 'https:', 'ssh:', 'git:'].includes(parsed.protocol)) return null;
  const segments = parsed.pathname.split('/').filter(Boolean).map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
  if (segments.length >= 3 && segments[0] === 'repos') {
    return validRepository(`${segments[1]}/${segments[2]}`);
  }
  if (segments.length >= 4 && segments[0] === 'proxy' && segments[1].includes('.')) {
    return validRepository(`${segments[2]}/${segments[3]}`);
  }
  if (segments.length >= 2) {
    return validRepository(`${segments[0]}/${segments[1]}`);
  }
  return null;
}

export function assertExclusiveProjectOwnership(
  records: readonly ProjectDeliveryRecord[],
  projectKey: string,
  expectedRepository?: string,
  options?: { allowOffboardingCancel?: boolean },
): ProjectDeliveryRecord {
  if (!projectKeyPattern.test(projectKey)) {
    throw new ProjectIsolationError(`Invalid Project key "${projectKey}".`, 'ProjectKeyInvalid');
  }

  const seenKeys = new Set<string>();
  const seenRepos = new Map<string, string>();
  const seenNamespaces = new Map<string, string>();
  const seenRepoPaths = new Map<string, string>();

  for (const record of records) {
    if (seenKeys.has(record.projectKey)) {
      throw new ProjectIsolationError(
        `Ambiguous Project ownership: duplicate lifecycle rows for Project ${record.projectKey}.`,
        'ProjectRepositoryOwnershipAmbiguous',
      );
    }
    seenKeys.add(record.projectKey);

    const settingsRepo = record.settings?.repository;
    const settingsKey = record.settings?.jira?.projectKey;
    const settingsWorkspace = record.settings?.operations?.workspaceRoot;
    const settingsNamespace = record.settings?.operations?.credentialNamespace;
    if (
      !settingsRepo
      || normalizeRepo(settingsRepo) !== normalizeRepo(record.repository)
      || settingsKey !== record.projectKey
      || settingsWorkspace !== record.workspaceRoot
      || settingsNamespace !== record.credentialNamespace
    ) {
      throw new ProjectIsolationError(
        `Project ${record.projectKey} has inconsistent lifecycle ownership metadata; failing closed.`,
        'ProjectRepositoryOwnershipAmbiguous',
      );
    }

    const repoKey = normalizeRepo(record.repository);
    const existingRepoOwner = seenRepos.get(repoKey);
    if (existingRepoOwner && existingRepoOwner !== record.projectKey) {
      throw new ProjectIsolationError(
        `Repository ${record.repository} is shared by Projects ${existingRepoOwner} and ${record.projectKey}; exclusive ownership is required.`,
        'ProjectRepositoryOwnershipAmbiguous',
      );
    }
    seenRepos.set(repoKey, record.projectKey);

    const existingNsOwner = seenNamespaces.get(record.credentialNamespace);
    if (existingNsOwner && existingNsOwner !== record.projectKey) {
      throw new ProjectIsolationError(
        `Credential namespace ${record.credentialNamespace} is shared by Projects ${existingNsOwner} and ${record.projectKey}.`,
        'ProjectCredentialNamespaceConflict',
      );
    }
    seenNamespaces.set(record.credentialNamespace, record.projectKey);

    const repoPath = record.settings?.operations?.repositoryPath;
    if (repoPath) {
      const normalizedPath = cleanPath(repoPath);
      const existingPathOwner = seenRepoPaths.get(normalizedPath);
      if (existingPathOwner && existingPathOwner !== record.projectKey) {
        throw new ProjectIsolationError(
          `Repository path ${normalizedPath} is shared by Projects ${existingPathOwner} and ${record.projectKey}.`,
          'ProjectRepositoryOwnershipAmbiguous',
        );
      }
      seenRepoPaths.set(normalizedPath, record.projectKey);
    }
  }

  for (let i = 0; i < records.length; i += 1) {
    for (let j = i + 1; j < records.length; j += 1) {
      if (pathsOverlap(records[i].workspaceRoot, records[j].workspaceRoot)) {
        throw new ProjectIsolationError(
          `Workspace roots for Projects ${records[i].projectKey} and ${records[j].projectKey} overlap.`,
          'ProjectWorkspaceOverlap',
        );
      }
    }
  }

  const target = records.find((record) => record.projectKey === projectKey);
  if (!target) {
    throw new ProjectIsolationError(
      `Project ${projectKey} is not registered in project_lifecycle; refusing shared fallback.`,
      'ProjectNotRegistered',
    );
  }

  const deliverable = (target.status === 'ready' && target.intakeEnabled)
    || (target.status === 'offboarding' && (target.offboarding?.mode === 'drain' || options?.allowOffboardingCancel === true));
  if (!deliverable) {
    throw new ProjectIsolationError(
      `Project ${projectKey} is in lifecycle status "${target.status}" and is not deliverable.`,
      'ProjectNotDeliverable',
    );
  }

  if (expectedRepository !== undefined && normalizeRepo(expectedRepository) !== normalizeRepo(target.repository)) {
    throw new ProjectIsolationError(
      `Repository mismatch for Project ${projectKey}: expected ${target.repository}, got ${expectedRepository}.`,
      'ProjectRepositoryMismatch',
    );
  }

  return target;
}

export function assertPullRequestRepositoryMatch(expectedRepository: string, pullRequestUrl: string): void {
  const actual = parseGitHubRepositoryFromUrl(pullRequestUrl);
  if (!actual || normalizeRepo(actual) !== normalizeRepo(expectedRepository)) {
    throw new ProjectIsolationError(
      `Pull request URL "${pullRequestUrl}" targets ${actual ?? 'an unknown repository'}, not ${expectedRepository}.`,
      'ProjectPullRequestRepositoryMismatch',
    );
  }
}

function runGit(cwd: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const directory = resolve(cwd);
    const child = spawn('git', ['-c', `safe.directory=${directory}`, '-C', directory, ...args], {
      cwd: directory,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', () => resolvePromise({ code: null, stdout, stderr }));
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
  });
}

function trailingRepositorySlug(localPath: string): string | null {
  const segments = localPath.replace(/\\/g, '/').split('/').filter(Boolean);
  if (segments.length < 2) return null;
  return validRepository(`${segments[segments.length - 2]}/${segments[segments.length - 1]}`);
}

export async function assertGitRemoteRepositoryMatch(input: {
  repositoryPath: string;
  remote?: string;
  expectedRepository: string;
  otherProjectRepositories?: readonly string[];
  otherProjectPaths?: readonly string[];
}): Promise<void> {
  const repoDir = resolve(input.repositoryPath);
  const expected = normalizeRepo(input.expectedRepository);

  const explicitConfig = await runGit(repoDir, ['config', '--get', 'pc-erwin.repository']);
  if (explicitConfig.code === 0 && explicitConfig.stdout.trim()) {
    const configured = normalizeRepo(explicitConfig.stdout.trim());
    if (configured !== expected) {
      throw new ProjectIsolationError(
        `Local repository ${repoDir} is bound to ${explicitConfig.stdout.trim()}, not ${input.expectedRepository}.`,
        'ProjectGitRemoteMismatch',
      );
    }
  }

  const remote = input.remote?.trim() || 'origin';
  const remoteUrls: string[] = [];
  if (remote.includes('://') || /^[^@\s/]+@[^:\s/]+:/.test(remote) || remote.includes('/')) {
    remoteUrls.push(remote);
  } else {
    const [rawFetch, rawPush, fetchUrls, pushUrls] = await Promise.all([
      runGit(repoDir, ['config', '--get-all', `remote.${remote}.url`]),
      runGit(repoDir, ['config', '--get-all', `remote.${remote}.pushurl`]),
      runGit(repoDir, ['remote', 'get-url', '--all', remote]),
      runGit(repoDir, ['remote', 'get-url', '--push', '--all', remote]),
    ]);
    const collect = (res: { code: number | null; stdout: string }) => {
      if (res.code !== 0) return;
      for (const line of res.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed && !remoteUrls.includes(trimmed)) remoteUrls.push(trimmed);
      }
    };
    collect(rawFetch);
    collect(rawPush);
    if (remoteUrls.length === 0) {
      collect(fetchUrls);
      collect(pushUrls);
    }
  }

  if (remoteUrls.length === 0) return;

  for (const remoteUrl of remoteUrls) {
    if (remoteUrl.includes('://') || /^[^@\s/]+@[^:\s/]+:/.test(remoteUrl)) {
      const parsed = parseGitHubRepositoryFromUrl(remoteUrl);
      if (!parsed || normalizeRepo(parsed) !== expected) {
        throw new ProjectIsolationError(
          `Git remote "${remote}" for ${repoDir} points to ${parsed ?? 'an unrecognized repository'}, not ${input.expectedRepository}.`,
          'ProjectGitRemoteMismatch',
        );
      }
      continue;
    }

    const resolvedRemotePath = cleanPath(remoteUrl);
    for (const otherPath of input.otherProjectPaths ?? []) {
      if (cleanPath(otherPath) === resolvedRemotePath) {
        throw new ProjectIsolationError(
          `Git remote "${remote}" for ${repoDir} resolves to another Project's path (${resolvedRemotePath}).`,
          'ProjectGitRemoteMismatch',
        );
      }
    }

    const slug = trailingRepositorySlug(resolvedRemotePath);
    if (slug) {
      const normalizedSlug = normalizeRepo(slug);
      const otherRepos = new Set((input.otherProjectRepositories ?? []).map(normalizeRepo));
      if (otherRepos.has(normalizedSlug) && normalizedSlug !== expected) {
        throw new ProjectIsolationError(
          `Git remote "${remote}" for ${repoDir} targets ${slug}, which belongs to another Project (expected ${input.expectedRepository}).`,
          'ProjectGitRemoteMismatch',
        );
      }
    }
  }
}

export function scopedGitHubTokenEnvKey(credentialNamespace: string): string {
  return `PC_ERWIN_GITHUB_TOKEN_${credentialNamespace.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

export async function resolveScopedGitHubToken(input: {
  scope: ProjectDeliveryScope;
  operation: 'read' | 'write';
  credentialBroker?: (request: CredentialRequest) => Promise<CredentialMaterial>;
  credentialBrokerCommand?: string;
  projectTokens?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
}): Promise<string> {
  const broker = input.credentialBroker
    ?? (input.credentialBrokerCommand
      ? (request: CredentialRequest) => invokeCredentialBroker(input.credentialBrokerCommand!, request)
      : undefined);

  if (broker) {
    const request: CredentialRequest = {
      name: 'github',
      env: 'GH_TOKEN',
      scopes: [
        input.operation === 'write' ? 'github:write' : 'github:read',
        `repository:${input.scope.repository}`,
      ],
      ttlSeconds: 300,
      credentialNamespace: input.scope.credentialNamespace,
      projectKey: input.scope.projectKey,
      repository: input.scope.repository,
    };
    const material = await broker(request);
    const expiresAtMs = Date.parse(material.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
      throw new ProjectIsolationError(
        `Scoped GitHub credential for namespace ${input.scope.credentialNamespace} is expired or missing a valid expiresAt.`,
        'ProjectCredentialScopeMismatch',
      );
    }
    if (material.credentialNamespace !== input.scope.credentialNamespace) {
      throw new ProjectIsolationError(
        `Credential broker returned namespace ${material.credentialNamespace ?? '(missing)'} for Project ${input.scope.projectKey} (expected ${input.scope.credentialNamespace}).`,
        'ProjectCredentialScopeMismatch',
      );
    }
    if (material.projectKey !== input.scope.projectKey) {
      throw new ProjectIsolationError(
        `Credential broker returned project ${material.projectKey ?? '(missing)'} for Project ${input.scope.projectKey}.`,
        'ProjectCredentialScopeMismatch',
      );
    }
    if (!material.repository || normalizeRepo(material.repository) !== normalizeRepo(input.scope.repository)) {
      throw new ProjectIsolationError(
        `Credential broker returned repository ${material.repository ?? '(missing)'} for Project ${input.scope.projectKey} (expected ${input.scope.repository}).`,
        'ProjectCredentialScopeMismatch',
      );
    }
    const token = material.env?.GH_TOKEN?.trim() || material.env?.GITHUB_TOKEN?.trim();
    if (!token) {
      throw new ProjectIsolationError(
        `Credential broker did not return GH_TOKEN or GITHUB_TOKEN for namespace ${input.scope.credentialNamespace}.`,
        'ProjectCredentialScopeMissing',
      );
    }
    return token;
  }

  const direct = input.projectTokens?.[input.scope.credentialNamespace]?.trim();
  if (direct) return direct;

  const envKey = scopedGitHubTokenEnvKey(input.scope.credentialNamespace);
  const envToken = (input.env ?? process.env)[envKey]?.trim();
  if (envToken) return envToken;

  throw new ProjectIsolationError(
    `No scoped GitHub credential is configured for Project ${input.scope.projectKey} (namespace ${input.scope.credentialNamespace}); refusing shared token fallback.`,
    'ProjectCredentialScopeMissing',
  );
}

async function readLifecycleRecordsFromPool(pool: Pick<Pool, 'query'>): Promise<ProjectDeliveryRecord[]> {
  let rows: ProjectLifecycleRow[];
  try {
    ({ rows } = await pool.query<ProjectLifecycleRow>('SELECT * FROM project_lifecycle'));
  } catch (error) {
    if ((error as { code?: string }).code === '42P01') return [];
    throw error;
  }
  return rows.map((row) => ({
    projectKey: row.project_key,
    repository: row.repository,
    status: row.lifecycle_status,
    intakeEnabled: row.intake_enabled,
    settings: parseProjectLifecycleSettings(row.settings),
    workspaceRoot: row.workspace_root,
    credentialNamespace: row.credential_namespace,
    onboardingPr: row.onboarding_pr ?? null,
    readiness: row.readiness ?? null,
    offboarding: row.offboarding && typeof row.offboarding === 'object' && !Array.isArray(row.offboarding)
      ? row.offboarding as ProjectDeliveryRecord['offboarding']
      : null,
  }));
}

export function parseProjectRepositoriesEnv(raw: string | undefined): Record<string, ProjectDeliveryRepositoryConfig> {
  if (!raw?.trim()) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('IMPLEMENTATION_PROJECT_REPOSITORIES must be a JSON object keyed by Project key or repository.');
  }
  return parsed as Record<string, ProjectDeliveryRepositoryConfig>;
}

export function createProjectDeliveryResolver(options: {
  pool?: Pick<Pool, 'query'> | null;
  readRecords?: () => Promise<ProjectDeliveryRecord[]>;
  readLegacyPilot?: () => Promise<unknown>;
  projectRepositories?: Record<string, ProjectDeliveryRepositoryConfig>;
  credentialBroker?: (request: CredentialRequest) => Promise<CredentialMaterial>;
  credentialBrokerCommand?: string;
  projectTokens?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
} = {}): ProjectDeliveryResolver {
  const loadRecords = async (): Promise<ProjectDeliveryRecord[]> => {
    if (options.readRecords) return options.readRecords();
    if (options.pool) return readLifecycleRecordsFromPool(options.pool);
    return [];
  };

  function findOverride(record: ProjectDeliveryRecord): ProjectDeliveryRepositoryConfig | undefined {
    const map = options.projectRepositories;
    if (!map) return undefined;
    return map[record.projectKey] ?? map[record.repository] ?? map[normalizeRepo(record.repository)];
  }

  const resolveFn = async (
    run: RunIdentity,
    fallback: ProjectDeliveryFallbackConfig = {},
    resolveOpts?: { allowOffboardingCancel?: boolean; requireRepositoryPath?: boolean },
  ): Promise<ResolvedProjectDelivery> => {
      const records = await loadRecords();
      if (records.length === 0) {
        return {
          managed: false,
          scope: null,
          repositoryPath: fallback.repositoryPath,
          workspaceRoot: fallback.workspaceRoot,
          ref: fallback.ref,
          environmentFile: fallback.environmentFile,
          protectedBranches: fallback.protectedBranches,
          github: fallback.github,
          async assertOwnership(target) {
            const expectedRepo = fallback.github?.repository;
            if (expectedRepo && target?.repository && normalizeRepo(target.repository) !== normalizeRepo(expectedRepo)) {
              throw new ProjectIsolationError(
                `Repository mismatch: expected ${expectedRepo}, got ${target.repository}.`,
                'ProjectRepositoryMismatch',
              );
            }
            if (expectedRepo && target?.pullRequestUrl) {
              assertPullRequestRepositoryMatch(expectedRepo, target.pullRequestUrl);
            }
            const repoPath = target?.repositoryPath ?? fallback.repositoryPath;
            if (expectedRepo && repoPath) {
              await assertGitRemoteRepositoryMatch({
                repositoryPath: repoPath,
                remote: target?.remote ?? fallback.github?.pushRemote,
                expectedRepository: expectedRepo,
              });
            }
          },
          async issueGitHubToken() {
            if (!fallback.github?.token) {
              throw new ProjectIsolationError('GitHub token is not configured.', 'ProjectCredentialScopeMissing');
            }
            return fallback.github.token;
          },
        };
      }

      const projectKey = projectKeyFromRun(run.jiraKey);
      if (!records.some((candidate) => candidate.projectKey === projectKey) && options.readLegacyPilot) {
        const legacyRaw = await options.readLegacyPilot().catch(() => null);
        const legacy = legacyRaw && typeof legacyRaw === 'object' ? legacyRaw as {
          project?: { repository?: unknown; jira?: { projectKey?: unknown } };
          readiness?: { canAcceptWork?: unknown };
        } : null;
        const legacyKey = typeof legacy?.project?.jira?.projectKey === 'string' ? legacy.project.jira.projectKey : null;
        const legacyRepo = typeof legacy?.project?.repository === 'string' ? legacy.project.repository.trim() : null;
        if (legacyKey === projectKey && legacy?.readiness?.canAcceptWork === true && legacyRepo) {
          const normalizedLegacyRepo = normalizeRepo(legacyRepo);
          const conflict = records.find((candidate) => normalizeRepo(candidate.repository) === normalizedLegacyRepo);
          if (conflict) {
            throw new ProjectIsolationError(
              `Repository ${legacyRepo} is already owned by managed Project ${conflict.projectKey}; refusing legacy pilot fallback for ${projectKey}.`,
              'ProjectRepositoryOwnershipAmbiguous',
            );
          }
          if (fallback.github?.repository && normalizeRepo(fallback.github.repository) !== normalizedLegacyRepo) {
            throw new ProjectIsolationError(
              `Legacy pilot ${projectKey} owns ${legacyRepo}, not ${fallback.github.repository}.`,
              'ProjectRepositoryMismatch',
            );
          }
          return {
            managed: false,
            scope: null,
            repositoryPath: fallback.repositoryPath,
            workspaceRoot: fallback.workspaceRoot,
            ref: fallback.ref,
            environmentFile: fallback.environmentFile,
            protectedBranches: fallback.protectedBranches,
            github: fallback.github,
            async assertOwnership(target) {
              if (target?.repository && normalizeRepo(target.repository) !== normalizedLegacyRepo) {
                throw new ProjectIsolationError(
                  `Repository mismatch for legacy pilot ${projectKey}: expected ${legacyRepo}, got ${target.repository}.`,
                  'ProjectRepositoryMismatch',
                );
              }
              if (target?.pullRequestUrl) {
                assertPullRequestRepositoryMatch(legacyRepo, target.pullRequestUrl);
              }
              const repoPath = target?.repositoryPath ?? fallback.repositoryPath;
              if (repoPath) {
                await assertGitRemoteRepositoryMatch({
                  repositoryPath: repoPath,
                  remote: target?.remote ?? fallback.github?.pushRemote,
                  expectedRepository: legacyRepo,
                });
              }
            },
            async issueGitHubToken() {
              if (!fallback.github?.token) {
                throw new ProjectIsolationError('GitHub token is not configured.', 'ProjectCredentialScopeMissing');
              }
              return fallback.github.token;
            },
          };
        }
      }

      const record = assertExclusiveProjectOwnership(
        records,
        projectKey,
        undefined,
        { allowOffboardingCancel: resolveOpts?.allowOffboardingCancel },
      );
      const override = findOverride(record);
      const operations = record.settings.operations;

      const repositoryPath = override?.repositoryPath
        ?? operations.repositoryPath
        ?? (records.length === 1 ? fallback.repositoryPath : undefined);
      if (!repositoryPath && resolveOpts?.requireRepositoryPath !== false) {
        throw new ProjectIsolationError(
          `Project ${projectKey} (${record.repository}) does not have an isolated repositoryPath configured.`,
          'ProjectRepositoryPathMissing',
        );
      }

      // Ensure no other managed project resolves to the same repositoryPath
      const normalizedSelfPath = repositoryPath ? cleanPath(repositoryPath) : null;
      const otherProjectPaths: string[] = [];
      const otherProjectRepositories: string[] = [];
      for (const other of records) {
        if (other.projectKey === projectKey) continue;
        otherProjectRepositories.push(other.repository);
        const otherOverride = findOverride(other);
        const otherPath = otherOverride?.repositoryPath ?? other.settings.operations.repositoryPath;
        if (otherPath) {
          if (normalizedSelfPath && cleanPath(otherPath) === normalizedSelfPath) {
            throw new ProjectIsolationError(
              `Repository path ${normalizedSelfPath} is shared between Projects ${projectKey} and ${other.projectKey}.`,
              'ProjectRepositoryOwnershipAmbiguous',
            );
          }
          otherProjectPaths.push(otherPath);
        }
        const otherRemote = otherOverride?.pushRemote ?? other.settings.operations.pushRemote;
        if (otherRemote && !otherRemote.includes('://') && !/^[^@\s/]+@[^:\s/]+:/.test(otherRemote) && otherRemote.includes('/')) {
          otherProjectPaths.push(otherRemote);
        }
      }

      const scope: ProjectDeliveryScope = {
        projectKey: record.projectKey,
        repository: record.repository,
        workspaceRoot: record.workspaceRoot,
        credentialNamespace: record.credentialNamespace,
      };

      const brokerCommand = options.credentialBrokerCommand ?? fallback.credentialBrokerCommand;
      const issueGitHubToken = async (operation: 'read' | 'write'): Promise<string> => {
        if (override?.token?.trim()) return override.token.trim();
        return resolveScopedGitHubToken({
          scope,
          operation,
          credentialBroker: options.credentialBroker,
          credentialBrokerCommand: brokerCommand,
          projectTokens: options.projectTokens,
          env: options.env,
        });
      };

      const token = await issueGitHubToken('read');
      const baseBranch = override?.baseBranch ?? operations.baseBranch ?? fallback.github?.baseBranch ?? 'main';
      const apiUrl = override?.apiUrl ?? operations.apiUrl ?? fallback.github?.apiUrl;
      const pushRemote = override?.pushRemote ?? operations.pushRemote ?? fallback.github?.pushRemote;

      const github: ImplementationGitHubConfig = {
        repository: record.repository,
        baseBranch,
        token,
        ...(apiUrl ? { apiUrl } : {}),
        ...(pushRemote ? { pushRemote } : {}),
      };

      const assertOwnership = async (target?: ProjectOwnershipTarget): Promise<void> => {
        const freshRecords = await loadRecords();
        const fresh = assertExclusiveProjectOwnership(
          freshRecords,
          projectKey,
          target?.repository ?? record.repository,
          { allowOffboardingCancel: resolveOpts?.allowOffboardingCancel },
        );
        if (target?.pullRequestUrl) {
          assertPullRequestRepositoryMatch(fresh.repository, target.pullRequestUrl);
        }
        const checkPath = target?.repositoryPath ?? repositoryPath;
        if (checkPath) {
          await assertGitRemoteRepositoryMatch({
            repositoryPath: checkPath,
            remote: target?.remote ?? pushRemote,
            expectedRepository: fresh.repository,
            otherProjectRepositories,
            otherProjectPaths,
          });
        }
      };

      return {
        managed: true,
        scope,
        repositoryPath,
        workspaceRoot: record.workspaceRoot,
        ref: override?.ref ?? fallback.ref,
        environmentFile: override?.environmentFile ?? operations.environmentFile ?? fallback.environmentFile,
        protectedBranches: override?.protectedBranches ?? operations.protectedBranches ?? fallback.protectedBranches ?? [baseBranch],
        github,
        assertOwnership,
        issueGitHubToken,
      };
  };

  return {
    resolve: resolveFn,
    async resolveDelivery(run: RunIdentity, req: ProjectDeliveryResolveOptions): Promise<ManagedProjectDelivery | null> {
      const resolved = await resolveFn(run, {
        repositoryPath: req.repositoryPath,
        workspaceRoot: req.workspaceRoot,
        ref: req.ref,
        environmentFile: req.environmentFile,
        protectedBranches: req.protectedBranches,
        credentialBrokerCommand: req.credentialBrokerCommand,
        github: req.baseBranch
          ? {
              repository: req.expectedRepository ?? '',
              baseBranch: req.baseBranch,
              token: '',
              apiUrl: req.apiUrl,
              pushRemote: req.pushRemote,
            }
          : undefined,
      }, {
        allowOffboardingCancel: req.allowOffboardingCancel,
        requireRepositoryPath: req.requireRepositoryPath,
      });
      if (!resolved.managed || !resolved.scope || !resolved.workspaceRoot || !resolved.github) {
        return null;
      }
      if (!resolved.repositoryPath && req.requireRepositoryPath !== false) {
        return null;
      }
      await resolved.assertOwnership({
        repository: req.expectedRepository ?? resolved.scope.repository,
        pullRequestUrl: req.pullRequestUrl,
        repositoryPath: resolved.repositoryPath,
        remote: resolved.github.pushRemote,
      });
      const token = await resolved.issueGitHubToken(req.operation);
      return {
        scope: resolved.scope,
        repositoryPath: resolved.repositoryPath ?? '',
        workspaceRoot: resolved.workspaceRoot,
        ref: resolved.ref,
        environmentFile: resolved.environmentFile,
        protectedBranches: resolved.protectedBranches,
        github: {
          ...resolved.github,
          token,
        },
      };
    },
    async assertGitHubWriteAllowed(run: RunIdentity, target: ProjectOwnershipTarget): Promise<void> {
      const records = await loadRecords();
      if (records.length === 0) return;
      const projectKey = projectKeyFromRun(run.jiraKey);
      const fresh = assertExclusiveProjectOwnership(records, projectKey, target.repository);
      if (target.pullRequestUrl) {
        assertPullRequestRepositoryMatch(fresh.repository, target.pullRequestUrl);
      }
      if (target.repositoryPath) {
        const otherProjectRepositories = records
          .filter((other) => other.projectKey !== projectKey)
          .map((other) => other.repository);
        const otherProjectPaths = records
          .filter((other) => other.projectKey !== projectKey)
          .flatMap((other) => {
            const otherOverride = findOverride(other);
            const paths: string[] = [];
            const otherPath = otherOverride?.repositoryPath ?? other.settings.operations.repositoryPath;
            if (otherPath) paths.push(otherPath);
            const otherRemote = otherOverride?.pushRemote ?? other.settings.operations.pushRemote;
            if (otherRemote && !otherRemote.includes('://') && !/^[^@\s/]+@[^:\s/]+:/.test(otherRemote) && otherRemote.includes('/')) {
              paths.push(otherRemote);
            }
            return paths;
          });
        await assertGitRemoteRepositoryMatch({
          repositoryPath: target.repositoryPath,
          remote: target.remote,
          expectedRepository: fresh.repository,
          otherProjectRepositories,
          otherProjectPaths,
        });
      }
    },
  };
}
