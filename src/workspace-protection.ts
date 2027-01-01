import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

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
