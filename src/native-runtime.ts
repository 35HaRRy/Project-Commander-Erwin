import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, realpath, readdir, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { protectedWorkspacePath } from './workspace-protection.js';
import { nativeProviderEndpoint, startNativeProviderGateway, type NativeProviderEndpoint, type NativeProviderGateway, type NativeProviderFixtureExchange } from './native-provider-gateway.js';
import { rootlessCgroupLimitsEnforced } from './isolated-build.js';

const exec = promisify(execFile);
const socket = '/run/erwin-rootless/docker.sock';
const dockerBinary = '/usr/local/bin/docker';
const imageId = /^sha256:[a-f0-9]{64}$/;
const containerId = /^[a-f0-9]{64}$/;
const pathPattern = /^\/[A-Za-z0-9._/-]+$/;
export class NativeRuntimeError extends Error {
  constructor() { super('native-runtime-isolation-unavailable'); this.name = 'NativeRuntimeError'; }
}
export interface NativeRuntimeInput {
  command: string; args?: string[]; cwd: string; env: NodeJS.ProcessEnv;
  telemetryProvider?: string; roleGuard?: unknown;
}
export interface NativeRuntimeTransport {
  child: ChildProcessWithoutNullStreams;
  close(): Promise<void>;
  openPrompt?: (model: string | undefined, admittedTokens: number) => () => void;
}
interface RuntimeProfile {
  command: string; args: string[]; image: string; entrypoint: string; workspaceRoots: string[]; providerEndpoint?: NativeProviderEndpoint; providerModel?: string;
}
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function safePath(path: unknown): path is string {
  return typeof path === 'string' && pathPattern.test(path) && path !== '/' && resolve(path) === path;
}
function roots(value: unknown): value is string[] { return Array.isArray(value) && value.length > 0 && value.every(safePath); }
function inside(root: string, path: string): boolean { return path.startsWith(root + sep); }
export function parseNativeRuntimeProfile(raw: string | undefined, input: NativeRuntimeInput): RuntimeProfile {
  try {
    if (!['claude-code', 'codex'].includes(input.telemetryProvider ?? '')) throw new NativeRuntimeError();
    const profiles: unknown = JSON.parse(raw ?? 'null');
    if (!object(profiles)) throw new NativeRuntimeError();
    const profile = profiles[input.telemetryProvider!];
    if (!object(profile) || Object.keys(profile).some(k => !['command', 'args', 'image', 'entrypoint', 'workspaceRoots', 'providerEndpoint', 'providerModel'].includes(k))
      || typeof profile.command !== 'string' || profile.command !== input.command
      || !Array.isArray(profile.args) || profile.args.some(a => typeof a !== 'string' || a.includes('\0'))
      || JSON.stringify(profile.args) !== JSON.stringify(input.args ?? [])
      || typeof profile.image !== 'string' || !imageId.test(profile.image)
      || !safePath(profile.entrypoint) || !roots(profile.workspaceRoots)) throw new NativeRuntimeError();
    if (profile.providerEndpoint !== undefined) {
      nativeProviderEndpoint(profile.providerEndpoint,input.telemetryProvider);
      if (typeof profile.providerModel !== 'string' || !/^[A-Za-z0-9._-]{1,120}$/.test(profile.providerModel)) throw new NativeRuntimeError();
    } else if (profile.providerModel !== undefined) throw new NativeRuntimeError();
    return profile as unknown as RuntimeProfile;
  } catch { throw new NativeRuntimeError(); }
}

/** Production never runs an arbitrary host executable. The synthetic fixture
 * transport is a separate trusted-code dependency installed only by test tooling. */
let fixtureTransport: ((input: NativeRuntimeInput) => Promise<NativeRuntimeTransport>) | undefined;
export function installNativeFixtureTransport(factory: typeof fixtureTransport): void {
  if (process.env.ERWIN_DEPLOYMENT_MODE?.trim().toLowerCase() === 'production' || (!process.env.NODE_TEST_CONTEXT && process.env.ERWIN_NATIVE_FIXTURE_HARNESS !== 'isolated-ci')) throw new NativeRuntimeError();
  fixtureTransport = factory;
}

// No inherited Docker contexts, environment-provided CLI, credential helpers,
// service tokens or adapter environment values reach the daemon client.
function daemonEnvironment(testLocal: boolean): NodeJS.ProcessEnv {
  return { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent',
    DOCKER_HOST: testLocal ? 'unix:///var/run/docker.sock' : `unix://${socket}` };
}
async function inspect(args: string[], env: NodeJS.ProcessEnv, binary = dockerBinary): Promise<string> {
  try { return (await exec(binary, args, { env, timeout: 20_000, maxBuffer: 1024 * 1024 })).stdout.trim(); }
  catch { throw new NativeRuntimeError(); }
}
/** Copy a bounded snapshot without protected paths. Native direct reads cannot
 * see project credentials; all current reads/edits go through ACP mediation. */
async function projectSnapshot(root: string, snapshot: string): Promise<void> {
  const dev = (await lstat(root)).dev;
  let visited = 0, bytes = 0;
  const walk = async (dir: string, output: string): Promise<void> => {
    for (const name of await readdir(dir)) {
      if (++visited > 200_000) throw new NativeRuntimeError();
      if (protectedWorkspacePath(name)) continue;
      const path = join(dir, name), target = join(output, name), entry = await lstat(path);
      if (entry.dev !== dev || (!entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1))) throw new NativeRuntimeError();
      if (entry.isDirectory()) { await mkdir(target, { mode: 0o700 }); await walk(path, target); }
      else {
        bytes += entry.size;
        if (bytes > 256 * 1024 * 1024) throw new NativeRuntimeError();
        await copyFile(path, target);
      }
    }
  };
  await walk(root, snapshot);
}
async function workspacePath(profile: RuntimeProfile, input: NativeRuntimeInput): Promise<string | undefined> {
  if (!input.roleGuard) return undefined;
  if (!safePath(input.cwd) || !isAbsolute(input.cwd) || !profile.workspaceRoots.some(root => inside(root, input.cwd))) throw new NativeRuntimeError();
  if (await realpath(input.cwd) !== input.cwd || !(await lstat(input.cwd)).isDirectory()) throw new NativeRuntimeError();
  return input.cwd;
}
async function verifyProductionDaemon(env: NodeJS.ProcessEnv, cwd: string | undefined): Promise<void> {
  if (process.platform !== 'linux' || process.env.DOCKER_HOST !== `unix://${socket}` || !(await lstat(socket)).isSocket()
    || await lstat('/var/run/docker.sock').then(() => true, () => false)) throw new NativeRuntimeError();
  const info = JSON.parse(await inspect(['info', '--format', '{{json .SecurityOptions}}'], env)) as unknown;
  if (!Array.isArray(info) || !info.some(v => typeof v === 'string' && /(?:^|,)name=rootless(?:,|$)/.test(v))) throw new NativeRuntimeError();
  if (!rootlessCgroupLimitsEnforced(await inspect(['info', '--format', '[{{json .CgroupVersion}},{{json .CgroupDriver}},{{json .MemoryLimit}},{{json .CPUCfsPeriod}},{{json .CPUCfsQuota}},{{json .PidsLimit}}]'], env))) throw new NativeRuntimeError();
  const hostname = process.env.HOSTNAME ?? '';
  if (!/^[a-f0-9]{12}$/.test(hostname) || process.getuid?.() !== 1000 || process.getgid?.() !== 1000) throw new NativeRuntimeError();
  const self = JSON.parse(await inspect(['inspect', hostname], env))[0];
  if (!self?.Id?.startsWith(hostname) || self.Config?.Hostname !== hostname || self.Config?.User !== '1000:1000'
    || self.HostConfig?.Privileged || self.HostConfig?.UsernsMode
    || !Array.isArray(self.Mounts) || !self.Mounts.some((m: Record<string, unknown>) => m.Type === 'bind' && m.Destination === socket && typeof m.Source === 'string' && /^\/run\/user\/[1-9]\d*\/docker\.sock$/.test(m.Source))
    || (cwd && !self.Mounts.some((m: Record<string, unknown>) => m.Type === 'bind' && m.Source === m.Destination && typeof m.Source === 'string' && (m.Source === cwd || inside(m.Source, cwd))))) throw new NativeRuntimeError();
}

/** Offline runtime contract. Live credential/network use stays blocked until a
 * dedicated narrow provider egress and config-persistence contract is verified. */
export async function startIsolatedNativeRuntime(input: NativeRuntimeInput, raw = process.env.PC_ERWIN_NATIVE_RUNTIME_PROFILES, testLocal = false, fixtureExchange?: NativeProviderFixtureExchange): Promise<NativeRuntimeTransport> {
  let id: string | undefined, snapshot: string | undefined, brokerDir: string | undefined;
  let gateway: NativeProviderGateway | undefined;
  const env = daemonEnvironment(testLocal);
  const binary = testLocal ? '/usr/bin/docker' : dockerBinary;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    await gateway?.close().catch(() => undefined);
    if (id) await inspect(['rm', '-f', id], env, binary).catch(() => undefined);
    if (brokerDir) await rm(brokerDir,{recursive:true,force:true}).catch(()=>undefined);
    if (snapshot) await rm(snapshot, { recursive: true, force: true }).catch(() => undefined);
  })();
  try {
    if (testLocal && (!process.env.NODE_TEST_CONTEXT || process.env.ERWIN_DEPLOYMENT_MODE?.trim().toLowerCase() === 'production')) throw new NativeRuntimeError();
    const profile = parseNativeRuntimeProfile(raw, input);
    // No real accounts or ambient provider config in the offline runtime.
    if (Object.entries(input.env).some(([key, value]) => value && /^(?:ANTHROPIC_(?:API_KEY|AUTH_TOKEN|BASE_URL)|OPENAI_(?:API_KEY|BASE_URL)|CODEX_API_KEY|CLAUDE_CONFIG_DIR|CODEX_HOME)$/.test(key))) throw new NativeRuntimeError();
    const cwd = await workspacePath(profile, input);
    if (profile.providerEndpoint && (!cwd || !input.roleGuard || (testLocal ? !fixtureExchange : fixtureExchange !== undefined || process.env.PC_ERWIN_NATIVE_PROVIDER_GATEWAY_ENABLED !== 'true'))) throw new NativeRuntimeError();
    if (fixtureExchange && !testLocal) throw new NativeRuntimeError();
    if (!testLocal) await verifyProductionDaemon(env, cwd);
    if (cwd) {
      snapshot = await mkdtemp(join(dirname(cwd), '.erwin-native-snapshot-'));
      if (!testLocal) await verifyProductionDaemon(env, snapshot);
      await projectSnapshot(cwd, snapshot);
    }
    const version = await inspect(['version', '--format', '{{.Client.Version}} {{.Server.Version}}'], env, binary);
    if (version.split(/\s+/).length !== 2 || version.split(/\s+/).some(v => !/^\d+\./.test(v) || Number(v.split('.')[0]) < 25)) throw new NativeRuntimeError();
    const image = JSON.parse(await inspect(['image', 'inspect', profile.image], env, binary))[0];
    if (image?.Id !== profile.image || Object.keys(image.Config?.Volumes ?? {}).length) throw new NativeRuntimeError();
    let brokerSocket: string | undefined;
    if (profile.providerEndpoint && cwd) {
      brokerDir = await mkdtemp(join(dirname(cwd),'.erwin-native-gateway-'));
      if (!testLocal) await verifyProductionDaemon(env,brokerDir);
      brokerSocket = join(brokerDir,'gateway.sock');
      gateway = await startNativeProviderGateway(brokerSocket,profile.providerEndpoint,input.telemetryProvider!,profile.providerModel!,fixtureExchange);
    }
    const name = `erwin-native-${randomUUID()}`;
    const uid = testLocal ? process.getuid?.() : 1000;
    const gid = testLocal ? process.getgid?.() : 1000;
    if (!uid || !gid) throw new NativeRuntimeError();
    const args = ['create', '--pull', 'never', '--name', name, '--rm', '--init', '-i', '--network', 'none', '--log-driver', 'none',
      '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', `${uid}:${gid}`,
      '--pids-limit', '128', '--memory', '1g', '--cpus', '1', '--ulimit', 'fsize=16777216:16777216',
      '--tmpfs', `/tmp:rw,nosuid,nodev,noexec,size=128m,uid=${uid},gid=${gid},mode=0700`,
      '--env', 'HOME=/tmp', '--env', 'TMPDIR=/tmp', '--env', 'XDG_CONFIG_HOME=/tmp/config', '--env', 'XDG_CACHE_HOME=/tmp/cache',
      '--env', 'CODEX_HOME=/tmp/codex', '--env', 'CLAUDE_CONFIG_DIR=/tmp/claude', '--workdir', cwd ?? '/tmp',
      ...(cwd ? ['--mount', `type=bind,source=${snapshot},target=${cwd},bind-recursive=disabled,readonly`] : []),
      ...(brokerSocket ? ['--mount', `type=bind,source=${brokerSocket},target=/run/erwin-provider.sock,readonly`] : []),
      '--entrypoint', gateway ? '/usr/local/bin/node' : profile.entrypoint, profile.image,
      ...(gateway ? ['/app/dist/native-provider-shim.js',profile.providerEndpoint!,profile.entrypoint] : []), ...profile.args];
    const created = await inspect(args, env, binary);
    if (!containerId.test(created)) throw new NativeRuntimeError();
    id = created;
    const child = spawn(binary, ['start', '--attach', '--interactive', id], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.once('error', () => { void close(); });
    child.once('close', () => { void close(); });
    return { child, close, ...(gateway ? {openPrompt:(model,admittedTokens)=>gateway!.openPrompt(model,admittedTokens)} : {}) };
  } catch { await close(); throw new NativeRuntimeError(); }
}

export async function startNativeRuntime(input: NativeRuntimeInput): Promise<NativeRuntimeTransport> {
  if (fixtureTransport && process.env.ERWIN_DEPLOYMENT_MODE?.trim().toLowerCase() !== 'production') return fixtureTransport(input);
  return startIsolatedNativeRuntime(input);
}
