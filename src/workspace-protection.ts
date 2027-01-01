import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

/** A global ceiling, shared by role entry points and the isolated build.
 * Never include a requested name, command, content or credential in errors. */
export class WorkspaceProtectionError extends Error {
  constructor() {
    super('workspace-protection-denied');
    this.name = 'WorkspaceProtectionError';
  }
}

export function protectedWorkspacePath(target: string): boolean {
  return target.replace(/\\/g, '/').split('/').some(part =>
    /^\.(?:git|env(?:\..*)?|ssh|aws|claude|codex|gnupg)$/i.test(part)
    || /^(?:id_(?:rsa|ed25519|ecdsa)(?:\.pub)?|credentials(?:\.json)?|.*\.(?:pem|key|p12|pfx))$/i.test(part));
}

/** Check every existing parent before a recursive mkdir can follow a link.
 * Callers pass a validated project-relative file path and canonical root. */
export async function assertUnlinkedWorkspaceParent(root: string, rel: string): Promise<void> {
  let componentPath = root;
  for (const component of dirname(rel).split('/').filter(part => part !== '.')) {
    componentPath = join(componentPath, component);
    const info = await lstat(componentPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (info && !info.isDirectory()) throw new Error('The workspace write path must not use linked directories.');
  }
}

/** File grants are exact, bounded relative names, never directories, globs
 * or reserved configuration/credential targets. A manifest cannot widen
 * the global floor regardless of approved role or Project rules. */
export function parseWorkspaceWriteFiles(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 50) throw new WorkspaceProtectionError();
  const result: string[] = [];
  for (const candidate of value) {
    if (typeof candidate !== 'string' || candidate.length < 1 || candidate.length > 500
      || !candidate.split('/').every(part => /^[A-Za-z0-9._-]+$/.test(part) && part !== '.' && part !== '..')
      || protectedWorkspacePath(candidate) || /(?:^|\/)environment\.ya?ml$/i.test(candidate)
      || result.includes(candidate)) throw new WorkspaceProtectionError();
    result.push(candidate);
  }
  return result;
}

/** Host validates existing ancestors and exact regular-file identity before
 * any mount. In the creation pass only named ordinary placeholders may be
 * created, never by the child. Parent directories must already exist: no
 * automatic arbitrary directory, symlink, hardlink or special-file grants. */
export async function prepareWorkspaceWriteFiles(root: string, files: readonly string[], create: boolean): Promise<string[]> {
  try {
    const canonicalRoot = await realpath(root);
    if (canonicalRoot !== resolve(root)) throw new WorkspaceProtectionError();
    const rootInfo = await lstat(canonicalRoot);
    const checked = parseWorkspaceWriteFiles(files);
    for (const file of checked) {
      await assertUnlinkedWorkspaceParent(canonicalRoot, file);
      const target = join(canonicalRoot, file);
      const parent = dirname(target);
      const parentInfo = await lstat(parent);
      if (!parentInfo.isDirectory() || parentInfo.dev !== rootInfo.dev || await realpath(parent) !== parent) throw new WorkspaceProtectionError();
      const current = await lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (current) {
        if (!current.isFile() || current.nlink !== 1 || current.dev !== rootInfo.dev || await realpath(target) !== target) throw new WorkspaceProtectionError();
      } else if (create) {
        // Never truncate an existing file in host preflight.
        const handle = await open(target, 'wx', 0o600);
        await handle.close();
      }
    }
    return checked;
  } catch { throw new WorkspaceProtectionError(); }
}

/** Scratch is a separate role-owned mount, not a project directory or
 * promotion source. Its kernel quota shares the dedicated #120 volume. */
export async function prepareWorkspaceScratch(base: string, scratch: string): Promise<void> {
  try {
    if (await realpath(base) !== resolve(base) || dirname(scratch) !== resolve(base)) throw new WorkspaceProtectionError();
    await mkdir(scratch, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const info = await lstat(scratch);
    const baseInfo = await lstat(base);
    if (!info.isDirectory() || info.dev !== baseInfo.dev || await realpath(scratch) !== scratch) throw new WorkspaceProtectionError();
  } catch { throw new WorkspaceProtectionError(); }
}

// Git execution in a sandbox is evidence-only. No global options (which can
// redirect metadata, supply aliases or select another working tree) or command
// aliases are accepted. Underlying Git mount is readonly independently.
const readOnlyGitCommands = new Set(['status', 'diff', 'show', 'log', 'rev-parse',
  'ls-files', 'ls-tree', 'cat-file', 'describe', 'merge-base', 'rev-list']);

export function workspaceCommandAllowed(argv: readonly string[], envKeys: readonly string[] = []): boolean {
  if (argv[0]?.toLowerCase() !== 'git') return true;
  if (envKeys.some(key => /^(?:GIT_|LD_|DYLD_|PATH$|HOME$)/i.test(key))) return false;
  if (!readOnlyGitCommands.has(argv[1] ?? '')) return false;
  // Positive option list: Git accepts abbreviated long flags, so trying to
  // deny only the spelling of an option such as --output is not sufficient.
  let pathspec = false;
  const evidenceFlags = /^(?:-(?:[0-9]+|z|q|s|p|n|r|t|v|l|a|u)|--(?:short|porcelain(?:=v[12])?|branch|show-stash|stat|shortstat|numstat|name-only|name-status|summary|quiet|exit-code|cached|staged|no-renames|no-ext-diff|no-textconv|oneline|no-decorate|decorate(?:=.*)?|max-count=[0-9]+|format=.*|pretty(?:=.*)?|abbrev(?:=[0-9]+)?|abbrev-commit|verify|show-toplevel|is-inside-work-tree|full-name|full-tree|objects|count|is-ancestor|show-object-format|no-patch|untracked-files(?:=(?:all|normal|no))?))$/;
  for (const arg of argv.slice(2)) {
    if (pathspec) continue;
    if (arg === '--') { pathspec = true; continue; }
    if (arg.startsWith('-') && !evidenceFlags.test(arg)) return false;
  }
  return true;
}

export interface ProtectedWorkspaceSeal {
  mounts: string[];
  digest: string;
}

/** Identify topmost protected paths for immutable bind mounts. Detect any
 * protected linked/special node instead of mounting a potentially aliased
 * source. A local-only digest of names, modes and streamed contents catches
 * durable changes after execution without storing or exporting contents. The top-level .git marker is
 * already backed by a separate readonly metadata mount. */
export async function captureProtectedWorkspace(root: string): Promise<ProtectedWorkspaceSeal> {
  const entries: string[] = [];
  const mounts: string[] = [];
  let visited = 0;
  const rootDevice = (await lstat(root, { bigint: true })).dev;
  async function walk(directory: string, prefix = '', protectedAncestor = false): Promise<void> {
    const names = (await readdir(directory)).sort();
    for (const name of names) {
      if (++visited > 200_000) throw new WorkspaceProtectionError();
      const rel = prefix ? prefix + '/' + name : name;
      if (rel === '.git') continue;
      const path = join(directory, name);
      const info = await lstat(path, { bigint: true });
      if (info.dev !== rootDevice) throw new WorkspaceProtectionError();
      const protectedNode = protectedAncestor || protectedWorkspacePath(rel);
      if (protectedNode) {
        if (/[\r\n,"]/.test(rel) || (!info.isDirectory() && (!info.isFile() || info.nlink !== BigInt(1)))) {
          throw new WorkspaceProtectionError();
        }
        if (!protectedAncestor) mounts.push(rel);
        let content: string | null = null;
        if (info.isFile()) {
          const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const current = await handle.stat({ bigint: true });
            if (current.ino !== info.ino || current.dev !== info.dev || current.nlink !== BigInt(1) || !current.isFile()) {
              throw new WorkspaceProtectionError();
            }
            const hash = createHash('sha256');
            for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
            const final = await handle.stat({ bigint: true });
            if (final.ctimeNs !== current.ctimeNs || final.size !== current.size || final.nlink !== BigInt(1)) throw new WorkspaceProtectionError();
            content = hash.digest('hex');
          } finally { await handle.close(); }
        }
        entries.push(JSON.stringify([rel, info.mode.toString(), content]));
      }
      if (info.isDirectory()) await walk(path, rel, protectedNode);
    }
  }
  try { await walk(root); }
  catch { throw new WorkspaceProtectionError(); }
  return { mounts, digest: createHash('sha256').update(entries.join('\n')).digest('hex') };
}
