import { constants as fsConstants } from 'node:fs';
import { access, lstat, realpath, stat } from 'node:fs/promises';
import { basename, dirname, posix } from 'node:path';
import { providerProfiles, type AgentProvider } from './acp-validation.js';

export type AdapterLaunchPolicyErrorCode =
  | 'provider-command-rejected'
  | 'adapter-args-rejected'
  | 'adapter-workspace-rejected'
  | 'adapter-config-home-rejected';

export class AdapterLaunchPolicyError extends Error {
  readonly statusCode = 400;

  constructor(
    message: string,
    readonly code: AdapterLaunchPolicyErrorCode,
  ) {
    super(message);
    this.name = 'AdapterLaunchPolicyError';
  }
}

export interface AdapterLaunchPolicy {
  providerCommands: Partial<Record<AgentProvider, string>>;
  allowedAdapterDirs: string[];
  allowedWorkspaces: string[];
  allowedConfigHomes: string[];
  allowedArgs: string[];
  allowCiFixtureArgs: boolean;
}

export interface AdapterLaunchInput {
  provider: AgentProvider;
  command?: string;
  args?: string[];
  workspace?: string;
  configHome?: string;
}

export interface ResolvedAdapterLaunch {
  command: string;
  args: string[];
  workspace?: string;
  configHome?: string;
}

export interface ResolveAdapterLaunchOptions {
  requireWorkspace?: boolean;
  verifyBinaryOnDisk?: boolean;
}

const DEFAULT_ADAPTER_DIRS = ['/usr/local/bin', '/usr/bin'];
const SYSTEM_BIN_DIRS = new Set(['/usr/local/bin', '/usr/bin']);
const SYSTEM_NODE_MODULE_PREFIXES = ['/usr/local/lib/node_modules/', '/usr/lib/node_modules/'];

const APPROVED_CI_FIXTURE_PROFILES = new Set([
  'full',
  'limited',
  'auth-required',
  'env-probe',
  'restricted-models',
  'slow-validation',
  'model-access-denied',
  'api-account',
  'prompt-auth-error',
  'exit-immediately',
]);

const SAFE_CI_FIXTURE_PATH = /^\/tmp\/fake-acp-[A-Za-z0-9._-]+$/;

function normalizePosixAbsolutePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) return null;
  if (!posix.isAbsolute(trimmed)) return null;
  if (trimmed.split('/').includes('..')) return null;
  const normalized = posix.normalize(trimmed);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

function parsePathList(raw: string | undefined, allowRoot = false): string[] {
  if (!raw || !raw.trim()) return [];
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(':')) {
    const normalized = normalizePosixAbsolutePath(part);
    if (!normalized) continue;
    if (!allowRoot && normalized === '/') continue;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      entries.push(normalized);
    }
  }
  return entries;
}

function parseArgList(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && !item.includes('\0'));
}

export function adapterLaunchPolicyFromEnv(env: NodeJS.ProcessEnv = process.env): AdapterLaunchPolicy {
  const providerCommands: Partial<Record<AgentProvider, string>> = {};
  const claudeCmd = env.PC_ERWIN_CLAUDE_ACP_COMMAND ? normalizePosixAbsolutePath(env.PC_ERWIN_CLAUDE_ACP_COMMAND) : null;
  if (claudeCmd && claudeCmd !== '/') providerCommands['claude-code'] = claudeCmd;
  const codexCmd = env.PC_ERWIN_CODEX_ACP_COMMAND ? normalizePosixAbsolutePath(env.PC_ERWIN_CODEX_ACP_COMMAND) : null;
  if (codexCmd && codexCmd !== '/') providerCommands.codex = codexCmd;

  const configuredDirs = env.PC_ERWIN_ALLOWED_ADAPTER_DIRS !== undefined && env.PC_ERWIN_ALLOWED_ADAPTER_DIRS.trim() !== ''
    ? parsePathList(env.PC_ERWIN_ALLOWED_ADAPTER_DIRS)
    : [...DEFAULT_ADAPTER_DIRS];

  return {
    providerCommands,
    allowedAdapterDirs: configuredDirs,
    allowedWorkspaces: parsePathList(env.PC_ERWIN_ALLOWED_WORKSPACES),
    allowedConfigHomes: parsePathList(env.PC_ERWIN_ALLOWED_CONFIG_HOMES),
    allowedArgs: parseArgList(env.PC_ERWIN_ALLOWED_ADAPTER_ARGS),
    allowCiFixtureArgs: env.PC_ERWIN_ALLOW_CI_FIXTURE_ARGS?.trim().toLowerCase() === 'true',
  };
}

function isPathWithin(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return candidate.startsWith(prefix);
}

function isStrictSubpath(candidate: string, root: string): boolean {
  if (candidate === root) return false;
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return candidate.startsWith(prefix);
}

function isApprovedCiFixtureArgs(args: string[]): boolean {
  if (args.length === 0 || args.length > 3) return false;
  const [profile, authStatePath, progressPath] = args;
  if (!APPROVED_CI_FIXTURE_PROFILES.has(profile)) return false;
  if (authStatePath !== undefined && authStatePath !== '/dev/null' && !SAFE_CI_FIXTURE_PATH.test(authStatePath)) {
    return false;
  }
  if (progressPath !== undefined && !SAFE_CI_FIXTURE_PATH.test(progressPath)) {
    return false;
  }
  return true;
}

function validateArgs(args: string[] | undefined, policy: AdapterLaunchPolicy): string[] {
  if (!args || args.length === 0) return [];
  if (args.some((arg) => typeof arg !== 'string' || !arg || arg.includes('\0'))) {
    throw new AdapterLaunchPolicyError(
      'Adapter arguments must be nonempty strings without null bytes.',
      'adapter-args-rejected',
    );
  }
  if (policy.allowCiFixtureArgs && isApprovedCiFixtureArgs(args)) {
    return [...args];
  }
  if (policy.allowedArgs.length > 0) {
    const allowed = new Set(policy.allowedArgs);
    if (args.every((arg) => allowed.has(arg))) {
      return [...args];
    }
  }
  throw new AdapterLaunchPolicyError(
    'Adapter arguments are not permitted by server policy; use server-approved adapter configuration instead of arbitrary arguments.',
    'adapter-args-rejected',
  );
}

function validateCommandLexical(
  provider: AgentProvider,
  rawCommand: string | undefined,
  policy: AdapterLaunchPolicy,
): { command: string; isBareCanonical: boolean } {
  const expected = providerProfiles[provider].defaultCommand;
  const configured = policy.providerCommands[provider];

  if (rawCommand === undefined || rawCommand === expected) {
    if (configured) return { command: configured, isBareCanonical: false };
    return { command: expected, isBareCanonical: true };
  }

  const normalized = normalizePosixAbsolutePath(rawCommand);
  if (!normalized || normalized === '/') {
    throw new AdapterLaunchPolicyError(
      `Connection command must be the server-approved provider adapter ${expected} inside an allowed adapter directory.`,
      'provider-command-rejected',
    );
  }

  if (configured && normalized === configured) {
    return { command: normalized, isBareCanonical: false };
  }

  if (basename(normalized) !== expected || !policy.allowedAdapterDirs.includes(dirname(normalized))) {
    throw new AdapterLaunchPolicyError(
      `Connection command must be the server-approved provider adapter ${expected} inside an allowed adapter directory.`,
      'provider-command-rejected',
    );
  }

  return { command: normalized, isBareCanonical: false };
}

function validateWorkspaceLexical(
  rawWorkspace: string | undefined,
  policy: AdapterLaunchPolicy,
): string {
  if (policy.allowedWorkspaces.length === 0) {
    throw new AdapterLaunchPolicyError(
      'No allowed adapter workspaces are configured on the server; set PC_ERWIN_ALLOWED_WORKSPACES.',
      'adapter-workspace-rejected',
    );
  }
  if (rawWorkspace === undefined) {
    return policy.allowedWorkspaces[0];
  }
  const normalized = normalizePosixAbsolutePath(rawWorkspace);
  if (!normalized || normalized === '/' || !policy.allowedWorkspaces.some((root) => isPathWithin(normalized, root))) {
    throw new AdapterLaunchPolicyError(
      'Adapter workspace is outside the server-approved workspace directories.',
      'adapter-workspace-rejected',
    );
  }
  return normalized;
}

function validateConfigHomeLexical(
  rawConfigHome: string | undefined,
  policy: AdapterLaunchPolicy,
): string | undefined {
  if (rawConfigHome === undefined) return undefined;
  const normalized = normalizePosixAbsolutePath(rawConfigHome);
  if (
    !normalized
    || normalized === '/'
    || policy.allowedConfigHomes.length === 0
    || !policy.allowedConfigHomes.some((root) => isStrictSubpath(normalized, root))
  ) {
    throw new AdapterLaunchPolicyError(
      'Adapter credential directory (configHome) must be an isolated subdirectory inside a server-approved credential root.',
      'adapter-config-home-rejected',
    );
  }
  return normalized;
}

export function validateAdapterLaunchInput(
  input: AdapterLaunchInput,
  policy: AdapterLaunchPolicy,
  options: { requireWorkspace?: boolean } = {},
): ResolvedAdapterLaunch {
  const { command } = validateCommandLexical(input.provider, input.command, policy);
  const args = validateArgs(input.args, policy);
  const workspace = options.requireWorkspace === false
    ? undefined
    : validateWorkspaceLexical(input.workspace, policy);
  const configHome = validateConfigHomeLexical(input.configHome, policy);
  return {
    command,
    args,
    ...(workspace !== undefined && { workspace }),
    ...(configHome !== undefined && { configHome }),
  };
}

async function existingRealpaths(dirs: string[]): Promise<string[]> {
  const resolved: string[] = [];
  for (const dir of dirs) {
    try {
      const real = await realpath(dir);
      resolved.push(real);
    } catch {
      // Ignore configured directories that do not exist in this environment.
    }
  }
  return resolved;
}

async function verifyExecutableBinary(
  candidate: string,
  provider: AgentProvider,
  policy: AdapterLaunchPolicy,
): Promise<string> {
  const expected = providerProfiles[provider].defaultCommand;
  const configured = policy.providerCommands[provider];

  let realCandidate: string;
  try {
    await lstat(candidate);
    const targetStat = await stat(candidate);
    if (!targetStat.isFile()) {
      throw new AdapterLaunchPolicyError(
        `Adapter binary ${expected} is not an executable regular file.`,
        'provider-command-rejected',
      );
    }
    await access(candidate, fsConstants.X_OK);
    realCandidate = await realpath(candidate);
  } catch (error) {
    if (error instanceof AdapterLaunchPolicyError) throw error;
    throw new AdapterLaunchPolicyError(
      `Server-approved adapter binary ${expected} could not be resolved or executed.`,
      'provider-command-rejected',
    );
  }

  if (configured) {
    try {
      const realConfigured = await realpath(configured);
      if (realCandidate === realConfigured) return candidate;
    } catch {
      // Fall through to directory check.
    }
  }

  const allowedDirRealpaths = await existingRealpaths(policy.allowedAdapterDirs);
  const candidateDir = dirname(candidate);
  const realDir = dirname(realCandidate);

  if (
    SYSTEM_BIN_DIRS.has(candidateDir)
    && SYSTEM_NODE_MODULE_PREFIXES.some((prefix) => realCandidate.startsWith(prefix))
  ) {
    return candidate;
  }

  if (basename(realCandidate) !== expected || !allowedDirRealpaths.includes(realDir)) {
    throw new AdapterLaunchPolicyError(
      `Adapter binary ${expected} resolves outside server-approved adapter directories.`,
      'provider-command-rejected',
    );
  }

  return candidate;
}

async function resolveWorkspaceOnDisk(
  workspace: string,
  policy: AdapterLaunchPolicy,
): Promise<string> {
  const allowedRoots = await existingRealpaths(policy.allowedWorkspaces);
  if (allowedRoots.length === 0) {
    throw new AdapterLaunchPolicyError(
      'No server-approved adapter workspace directory exists on disk.',
      'adapter-workspace-rejected',
    );
  }
  let realWorkspace: string;
  try {
    const info = await stat(workspace);
    if (!info.isDirectory()) {
      throw new AdapterLaunchPolicyError(
        'Adapter workspace must be an existing directory.',
        'adapter-workspace-rejected',
      );
    }
    realWorkspace = await realpath(workspace);
  } catch (error) {
    if (error instanceof AdapterLaunchPolicyError) throw error;
    throw new AdapterLaunchPolicyError(
      'Adapter workspace does not exist or cannot be read.',
      'adapter-workspace-rejected',
    );
  }
  if (!allowedRoots.some((root) => isPathWithin(realWorkspace, root))) {
    throw new AdapterLaunchPolicyError(
      'Adapter workspace resolves outside server-approved workspace directories.',
      'adapter-workspace-rejected',
    );
  }
  return realWorkspace;
}

async function resolveConfigHomeOnDisk(
  configHome: string,
  policy: AdapterLaunchPolicy,
): Promise<string> {
  const allowedRoots = await existingRealpaths(policy.allowedConfigHomes);
  if (allowedRoots.length === 0) {
    throw new AdapterLaunchPolicyError(
      'No server-approved adapter credential root exists on disk.',
      'adapter-config-home-rejected',
    );
  }

  let current = configHome;
  let existingIsSelf = true;
  while (true) {
    try {
      await lstat(current);
      break;
    } catch {
      existingIsSelf = false;
      const parent = dirname(current);
      if (parent === current) {
        throw new AdapterLaunchPolicyError(
          'Adapter credential directory has no accessible parent inside server-approved roots.',
          'adapter-config-home-rejected',
        );
      }
      current = parent;
    }
  }

  let realExisting: string;
  try {
    const info = await stat(current);
    if (!info.isDirectory()) {
      throw new AdapterLaunchPolicyError(
        'Adapter credential directory must be a directory, not a file.',
        'adapter-config-home-rejected',
      );
    }
    realExisting = await realpath(current);
  } catch (error) {
    if (error instanceof AdapterLaunchPolicyError) throw error;
    throw new AdapterLaunchPolicyError(
      'Adapter credential directory cannot be resolved safely.',
      'adapter-config-home-rejected',
    );
  }

  const allowed = existingIsSelf
    ? allowedRoots.some((root) => isStrictSubpath(realExisting, root))
    : allowedRoots.some((root) => isPathWithin(realExisting, root));

  if (!allowed) {
    throw new AdapterLaunchPolicyError(
      'Adapter credential directory resolves outside server-approved credential roots.',
      'adapter-config-home-rejected',
    );
  }

  // Credential directories are account identity boundaries, not merely containment boundaries.
  // Even aliases inside an approved root are not independently owned credential stores.
  if (realExisting !== current) {
    throw new AdapterLaunchPolicyError('Adapter credential directory and its existing ancestors must be canonical.', 'adapter-config-home-rejected');
  }
  return configHome;
}

/** Metadata only: identify the present canonical target of a legacy path, never open its contents.
 * Unresolved or non-isolated legacy locations require operator inventory, not assumptions about ownership. */
export async function inspectLegacyCredentialHome(raw:string|null,policy:AdapterLaunchPolicy):Promise<string|null>{
  try {
    const lexical=validateConfigHomeLexical(raw??undefined,policy);
    if(!lexical)return null;
    const roots=await existingRealpaths(policy.allowedConfigHomes);
    const canonical=await realpath(lexical);
    if(canonical.length>2000 || normalizePosixAbsolutePath(canonical)!==canonical || !roots.some(root=>isStrictSubpath(canonical,root)) || !(await stat(canonical)).isDirectory())return null;
    return canonical;
  }catch{return null;}
}

export async function resolveAdapterLaunch(
  input: AdapterLaunchInput,
  policy: AdapterLaunchPolicy,
  options: ResolveAdapterLaunchOptions = {},
): Promise<ResolvedAdapterLaunch> {
  const { command, isBareCanonical } = validateCommandLexical(input.provider, input.command, policy);
  const args = validateArgs(input.args, policy);
  const workspaceLexical = options.requireWorkspace === false
    ? undefined
    : validateWorkspaceLexical(input.workspace, policy);
  const configHomeLexical = validateConfigHomeLexical(input.configHome, policy);

  let resolvedCommand = command;
  if (options.verifyBinaryOnDisk !== false) {
    if (isBareCanonical) {
      let found: string | null = null;
      for (const dir of policy.allowedAdapterDirs) {
        try {
          const dirStat = await stat(dir);
          if (!dirStat.isDirectory() || (dirStat.mode & 0o002) !== 0) {
            continue;
          }
          const candidate = posix.join(dir, command);
          found = await verifyExecutableBinary(candidate, input.provider, policy);
          break;
        } catch {
          // Try next allowed directory.
        }
      }
      if (!found) {
        throw new AdapterLaunchPolicyError(
          `Server-approved adapter binary ${command} was not found in allowed adapter directories.`,
          'provider-command-rejected',
        );
      }
      resolvedCommand = found;
    } else {
      resolvedCommand = await verifyExecutableBinary(command, input.provider, policy);
    }
  }

  const workspace = workspaceLexical !== undefined
    ? await resolveWorkspaceOnDisk(workspaceLexical, policy)
    : undefined;
  const configHome = configHomeLexical !== undefined
    ? await resolveConfigHomeOnDisk(configHomeLexical, policy)
    : undefined;

  return {
    command: resolvedCommand,
    args,
    ...(workspace !== undefined && { workspace }),
    ...(configHome !== undefined && { configHome }),
  };
}
