import { captureProtectedWorkspace, workspaceCommandAllowed, WorkspaceProtectionError, parseWorkspaceWriteFiles, prepareWorkspaceWriteFiles, prepareWorkspaceScratch } from './workspace-protection';
import { emitTelemetry } from './telemetry';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, rmdir, stat, statfs, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';

export const isolatedBuildRoles = ['implementer', 'test-writer', 'reviewer'] as const;
export type IsolatedBuildRole = (typeof isolatedBuildRoles)[number];

export interface EnvironmentCommand {
  name: string;
  run: string[];
  timeoutSeconds: number;
  network: 'none' | 'allowlist';
  allowHosts: string[];
  allowLocalNetwork: boolean;
  env: Record<string, string>;
  credentials: CredentialRequest[];
  writeFiles: string[];
}

export interface CredentialRequest {
  name: string;
  env: string;
  scopes: string[];
  ttlSeconds: number;
  credentialNamespace?: string;
  projectKey?: string;
  repository?: string;
}

export interface CredentialScope {
  credentialNamespace: string;
  projectKey: string;
  repository: string;
}

export interface ProjectEnvironment {
  image: string;
  initialize: EnvironmentCommand[];
  maintenance: EnvironmentCommand[];
  build: EnvironmentCommand;
}

export interface IsolatedBuildInput {
  repositoryPath: string;
  ref?: string;
  jiraKey: string;
  run: number;
  role?: IsolatedBuildRole;
  workspaceRoot: string;
  environmentFile?: string;
  cleanup?: boolean;
  credentialScope?: CredentialScope;
}

export interface CredentialMaterial {
  env: Record<string, string>;
  expiresAt: string;
  scopes: string[];
  credentialNamespace?: string;
  projectKey?: string;
  repository?: string;
}

export interface IsolatedRunArtifact {
  run: { jiraKey: string; run: number };
  artifactType: 'worktree' | 'branch' | 'pull-request';
  artifactKey: string;
  detail: Record<string, unknown>;
}

export interface SandboxIdentity {
  uid: number;
  gid: number;
}

export interface SandboxDiskLimits {
  workspaceBytes?: number;
  maxFileBytes?: number;
  tmpfsMb?: number;
}

export interface SandboxResourceLimits {
  cpus?: string;
  memory?: string;
  pidsLimit?: number;
}

export interface CleanupEvidence {
  requested: boolean;
  status: 'not-requested' | 'succeeded' | 'failed';
  error: string | null;
}

export interface IsolatedBuildOptions {
  dockerBinary?: string;
  dockerHost?: string;
  requireRootlessDaemon?: boolean;
  sandboxIdentity?: SandboxIdentity;
  diskLimits?: SandboxDiskLimits;
  resourceLimits?: SandboxResourceLimits;
  artifactRegistrar?: (artifact: IsolatedRunArtifact) => Promise<void> | void;
  credentialBroker?: (request: CredentialRequest) => Promise<CredentialMaterial>;
  now?: () => Date;
}

interface Prerequisite {
  code: string;
  detail: string;
  action: string;
}

interface StepEvidence {
  phase: 'initialize' | 'maintenance' | 'build';
  name: string;
  command: string[];
  status: 'succeeded' | 'failed';
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  network: { mode: 'none' | 'allowlist'; allowHosts: string[] };
  sandbox: { image: string; writeWorkspace: boolean; uid: number; gid: number; projectMount: 'read-only'; writableFilesCount: number; scratch: true };
  stdout: string;
  stderr: string;
}

export interface IsolatedBuildReport {
  version: 1;
  status: 'succeeded' | 'failed' | 'blocked';
  run: { jiraKey: string; run: number; role: IsolatedBuildRole };
  workspace: {
    path: string;
    root: string;
    reused: boolean;
    isolated: true;
    head: string | null;
    removed: boolean;
  };
  cleanup: CleanupEvidence;
  environment: {
    image: string | null;
    initialize: 'run' | 'reused' | 'not-run';
    maintenance: 'run' | 'not-run';
  };
  steps: StepEvidence[];
  evidence: { path: string; sha256: string; summary: { testsPassed: number | null; testsFailed: number | null } };
  prerequisites: Prerequisite[];
  failure: null | { step: string; exitCode: number | null; detail: string };
}

interface ParsedYamlLine {
  indent: number;
  text: string;
  number: number;
}

function failYaml(line: number, message: string): never {
  throw new Error(`environment.yaml line ${line}: ${message}`);
}

function stripComment(text: string): string {
  let quote: 'single' | 'double' | null = null;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote === 'double' && char === '\\') i++;
    else if (quote === 'double' && char === '"') quote = null;
    else if (quote === 'single' && char === "'") {
      if (text[i + 1] === "'") i++;
      else quote = null;
    } else if (!quote && char === '"') quote = 'double';
    else if (!quote && char === "'") quote = 'single';
    else if (!quote && char === '#' && (i === 0 || /\s/.test(text[i - 1]))) return text.slice(0, i).trimEnd();
  }
  return text.trimEnd();
}

function yamlLines(text: string): ParsedYamlLine[] {
  const lines: ParsedYamlLine[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    if (/^\s*$/.test(raw) || /^\s*#/.test(raw)) return;
    if (raw.includes('\t')) failYaml(index + 1, 'tabs are not supported for indentation');
    const indent = raw.match(/^ */)?.[0].length ?? 0;
    const textWithoutComment = stripComment(raw.slice(indent));
    if (!textWithoutComment) return;
    lines.push({ indent, text: textWithoutComment, number: index + 1 });
  });
  return lines;
}

function splitYamlKey(text: string, line: number): [string, string | null] {
  const match = /^([A-Za-z0-9_-]+):(?:\s+(.*))?$/.exec(text);
  if (!match) failYaml(line, 'expected a key followed by a colon');
  return [match[1], match[2] ?? null];
}

function splitInlineArray(text: string, line: number): string[] {
  const inner = text.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let current = '';
  let quote: 'single' | 'double' | null = null;
  for (let i = 0; i < inner.length; i++) {
    const char = inner[i];
    if (quote === 'double' && char === '\\') {
      current += char + (inner[i + 1] ?? '');
      i++;
    } else if (quote === 'double' && char === '"') {
      quote = null;
      current += char;
    } else if (quote === 'single' && char === "'") {
      if (inner[i + 1] === "'") {
        current += "''";
        i++;
      } else {
        quote = null;
        current += char;
      }
    } else if (!quote && char === '"') {
      quote = 'double';
      current += char;
    } else if (!quote && char === "'") {
      quote = 'single';
      current += char;
    } else if (!quote && char === ',') {
      items.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  if (quote) failYaml(line, 'unterminated quoted scalar in inline array');
  items.push(current.trim());
  return items.map((item) => String(parseYamlScalar(item, line)));
}

function parseYamlScalar(text: string, line: number): unknown {
  const value = text.trim();
  if (value.startsWith('[')) {
    if (!value.endsWith(']')) failYaml(line, 'unterminated inline array');
    return splitInlineArray(value, line);
  }
  if (value.startsWith('"')) {
    if (!value.endsWith('"')) failYaml(line, 'unterminated double-quoted scalar');
    try {
      return JSON.parse(value) as unknown;
    } catch {
      failYaml(line, 'invalid double-quoted scalar');
    }
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'")) failYaml(line, 'unterminated single-quoted scalar');
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  return value;
}

function parseYamlBlock(lines: ParsedYamlLine[], start: number, indent: number): [unknown, number] {
  if (start >= lines.length) return [null, start];
  if (lines[start].indent !== indent) failYaml(lines[start].number, `expected indentation of ${indent} spaces`);
  if (lines[start].text === '-' || lines[start].text.startsWith('- ')) return parseYamlSequence(lines, start, indent);
  return parseYamlMap(lines, start, indent);
}

function parseYamlMap(lines: ParsedYamlLine[], start: number, indent: number): [Record<string, unknown>, number] {
  const result: Record<string, unknown> = {};
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    if (line.indent < indent) break;
    if (line.indent > indent) failYaml(line.number, `unexpected indentation; expected ${indent} spaces`);
    if (line.text === '-' || line.text.startsWith('- ')) break;
    const [key, rawValue] = splitYamlKey(line.text, line.number);
    if (Object.hasOwn(result, key)) failYaml(line.number, `duplicate key ${key}`);
    index++;
    if (rawValue !== null && rawValue !== '') {
      result[key] = parseYamlScalar(rawValue, line.number);
    } else if (index < lines.length && lines[index].indent > indent) {
      const parsed = parseYamlBlock(lines, index, lines[index].indent);
      result[key] = parsed[0];
      index = parsed[1];
    } else {
      result[key] = null;
    }
  }
  return [result, index];
}

function parseYamlSequence(lines: ParsedYamlLine[], start: number, indent: number): [unknown[], number] {
  const result: unknown[] = [];
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    if (line.indent < indent) break;
    if (line.indent !== indent || !(line.text === '-' || line.text.startsWith('- '))) break;
    const rest = line.text === '-' ? '' : line.text.slice(2).trim();
    index++;
    if (!rest) {
      if (index < lines.length && lines[index].indent > indent) {
        const parsed = parseYamlBlock(lines, index, lines[index].indent);
        result.push(parsed[0]);
        index = parsed[1];
      } else {
        result.push(null);
      }
      continue;
    }
    if (/^[A-Za-z0-9_-]+:(?:\s|$)/.test(rest)) {
      const item: Record<string, unknown> = {};
      const [firstKey, firstRaw] = splitYamlKey(rest, line.number);
      if (firstRaw !== null && firstRaw !== '') {
        item[firstKey] = parseYamlScalar(firstRaw, line.number);
      } else if (index < lines.length && lines[index].indent > indent) {
        const parsed = parseYamlBlock(lines, index, lines[index].indent);
        item[firstKey] = parsed[0];
        index = parsed[1];
      } else {
        item[firstKey] = null;
      }
      if (index < lines.length && lines[index].indent > indent) {
        const nestedIndent = lines[index].indent;
        const parsed = parseYamlMap(lines, index, nestedIndent);
        Object.assign(item, parsed[0]);
        index = parsed[1];
      }
      result.push(item);
    } else {
      result.push(parseYamlScalar(rest, line.number));
      if (index < lines.length && lines[index].indent > indent) {
        failYaml(lines[index].number, 'a scalar list item cannot have nested values');
      }
    }
  }
  return [result, index];
}

export function parseEnvironmentYaml(text: string): unknown {
  const lines = yamlLines(text);
  if (!lines.length) throw new Error('environment.yaml is empty.');
  const [value, index] = parseYamlBlock(lines, 0, lines[0].indent);
  if (index !== lines.length) failYaml(lines[index].number, 'could not parse the remaining document');
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, name: string, maximum = 500): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || value.includes('\0')) {
    throw new Error(`${name} must be a nonempty string of at most ${maximum} characters.`);
  }
  return value.trim();
}

function stringList(value: unknown, name: string, maximumItems = 50): string[] {
  if (!Array.isArray(value) || value.length > maximumItems
    || value.some((item) => typeof item !== 'string' || !item.trim() || item.length > 500 || item.includes('\0'))) {
    throw new Error(`${name} must be a list of at most ${maximumItems} nonempty strings.`);
  }
  return value.map((item) => (item as string).trim());
}

function validHost(host: string): boolean {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return net.isIP(host) === 4;
  if (net.isIP(host) === 6) return true;
  return /^(?:\*\.)?[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(host);
}

function parseCredential(value: unknown, context: string): CredentialRequest {
  if (!isObject(value)) throw new Error(`${context} must be an object.`);
  const allowed = new Set(['name', 'env', 'scopes', 'ttlSeconds']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`${context} contains unsupported field ${key}.`);
  }
  const name = requireString(value.name, `${context}.name`, 100);
  const env = requireString(value.env, `${context}.env`, 100);
  if (!/^[A-Z_][A-Z0-9_]*$/.test(env)) throw new Error(`${context}.env must be an environment variable name.`);
  if (['HOME', 'PATH', 'PC_ERWIN_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_GLOBAL', 'PC_ERWIN_BUILD_SCRATCH'].includes(env)) {
    throw new Error(`${context}.env must not replace sandbox runtime or proxy controls.`);
  }
  const scopes = stringList(value.scopes, `${context}.scopes`, 20);
  const ttlSeconds = typeof value.ttlSeconds === 'number' && Number.isInteger(value.ttlSeconds) ? value.ttlSeconds : 0;
  if (ttlSeconds < 30 || ttlSeconds > 3600) {
    throw new Error(`${context}.ttlSeconds must be an integer between 30 and 3600.`);
  }
  return { name, env, scopes, ttlSeconds };
}

function parseCommand(value: unknown, context: string): EnvironmentCommand {
  if (!isObject(value)) throw new Error(`${context} must be an object.`);
  const allowed = new Set([
    'name', 'run', 'timeoutSeconds', 'network', 'allowHosts', 'allowLocalNetwork', 'env', 'credentials', 'writeFiles',
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`${context} contains unsupported field ${key}.`);
  }
  const run = stringList(value.run, `${context}.run`, 50);
  if (!run.length) throw new Error(`${context}.run must not be empty.`);
  const timeoutSeconds = value.timeoutSeconds === undefined ? 600 : value.timeoutSeconds;
  if (typeof timeoutSeconds !== 'number' || !Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 7200) {
    throw new Error(`${context}.timeoutSeconds must be an integer between 1 and 7200.`);
  }
  const network = value.network === undefined ? 'none' : requireString(value.network, `${context}.network`, 20);
  if (!['none', 'allowlist'].includes(network)) throw new Error(`${context}.network must be none or allowlist.`);
  const allowHosts = value.allowHosts === undefined ? [] : stringList(value.allowHosts, `${context}.allowHosts`, 100)
    .map((host) => host.toLowerCase().replace(/^\[(.*)\]$/, '$1'));
  for (const host of allowHosts) {
    if (!validHost(host)) throw new Error(`${context}.allowHosts contains invalid host ${host}.`);
  }
  if (value.allowLocalNetwork !== undefined && typeof value.allowLocalNetwork !== 'boolean') {
    throw new Error(`${context}.allowLocalNetwork must be boolean.`);
  }
  const env: Record<string, string> = {};
  if (value.env !== undefined) {
    if (!isObject(value.env)) throw new Error(`${context}.env must be an object.`);
    for (const [key, envValue] of Object.entries(value.env)) {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new Error(`${context}.env contains invalid variable ${key}.`);
      if (typeof envValue !== 'string' || envValue.length > 2000 || /[\0\r\n]/.test(envValue)) {
        throw new Error(`${context}.env.${key} must be a single-line string of at most 2000 characters.`);
      }
      env[key] = envValue;
    }
  }
  const credentials = value.credentials === undefined ? [] : value.credentials;
  if (!Array.isArray(credentials) || credentials.length > 10) {
    throw new Error(`${context}.credentials must contain at most 10 credential requests.`);
  }
  return {
    name: value.name === undefined ? context.split('.').pop() ?? 'command' : requireString(value.name, `${context}.name`, 200),
    run,
    timeoutSeconds,
    network: network as 'none' | 'allowlist',
    allowHosts,
    allowLocalNetwork: value.allowLocalNetwork === true,
    env,
    credentials: credentials.map((credential, index) => parseCredential(credential, `${context}.credentials[${index}]`)),
    writeFiles: parseWorkspaceWriteFiles(value.writeFiles),
  };
}

function commandList(value: unknown, context: string): EnvironmentCommand[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 20) throw new Error(`${context} must be a list of at most 20 commands.`);
  return value.map((command, index) => parseCommand(command, `${context}[${index}]`));
}

export function validateProjectEnvironment(value: unknown): ProjectEnvironment {
  if (!isObject(value)) throw new Error('environment.yaml must contain an object.');
  const allowed = new Set(['image', 'initialize', 'maintenance', 'knowledge']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`environment.yaml contains unsupported field ${key}.`);
  }
  const image = value.image === undefined ? 'node:24-bookworm-slim' : requireString(value.image, 'image', 300);
  if (!/^[A-Za-z0-9][A-Za-z0-9./_@:-]{0,299}$/.test(image) || image.includes('..')) {
    throw new Error('image must be a Docker image reference without spaces or credential material.');
  }
  if (!isObject(value.knowledge) || value.knowledge.build === undefined) {
    throw new Error('environment.yaml must define knowledge.build.');
  }
  return {
    image,
    initialize: commandList(value.initialize, 'initialize'),
    maintenance: commandList(value.maintenance, 'maintenance'),
    build: parseCommand(value.knowledge.build, 'knowledge.build'),
  };
}

const rolePolicies: Record<IsolatedBuildRole, { writeWorkspace: boolean; executables: ReadonlySet<string> }> = {
  implementer: {
    writeWorkspace: true,
    executables: new Set(['node', 'npm', 'npx', 'corepack', 'git', 'python', 'python3', 'pip', 'pip3', 'make']),
  },
  'test-writer': {
    writeWorkspace: true,
    executables: new Set(['node', 'npm', 'npx', 'corepack', 'python', 'python3']),
  },
  reviewer: {
    writeWorkspace: false,
    executables: new Set(['node', 'npm', 'npx', 'git', 'python', 'python3']),
  },
};

interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: Error;
}

function runProcess(
  file: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; maxOutput?: number; passThroughFd?: number } = {},
): Promise<ProcessResult> {
  const maxOutput = options.maxOutput ?? 512_000;
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(file, args, {
        env: options.env ?? process.env,
        stdio: options.passThroughFd === undefined ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe', options.passThroughFd],
      });
    } catch (error) {
      resolvePromise({ code: null, stdout: '', stderr: '', timedOut: false, error: error as Error });
      return;
    }
    if (!child.stdout || !child.stderr) {
      resolvePromise({ code: null, stdout: '', stderr: '', timedOut: false, error: new Error('The child process output pipes could not be opened.') });
      return;
    }
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    const append = (current: string, chunk: Buffer, truncated: boolean) => {
      if (truncated) return current;
      const next = current + chunk.toString('utf8');
      return next.length > maxOutput ? next.slice(0, maxOutput) : next;
    };
    child.stdout.on('data', (chunk: Buffer) => {
      const next = append(stdout, chunk, stdoutTruncated);
      stdoutTruncated = stdoutTruncated || next.length >= maxOutput;
      stdout = next;
    });
    child.stderr.on('data', (chunk: Buffer) => {
      const next = append(stderr, chunk, stderrTruncated);
      stderrTruncated = stderrTruncated || next.length >= maxOutput;
      stderr = next;
    });
    const timer = options.timeoutMs ? setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeoutMs) : undefined;
    timer?.unref();
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      resolvePromise({ code: null, stdout, stderr, timedOut, error });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolvePromise({
        code,
        stdout: stdout + (stdoutTruncated ? '\n[output truncated]' : ''),
        stderr: stderr + (stderrTruncated ? '\n[output truncated]' : ''),
        timedOut,
      });
    });
  });
}

function prerequisite(code: string, detail: string, action: string): Prerequisite {
  return { code, detail, action };
}

function redact(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length > 0) result = result.split(secret).join('[redacted]');
  }
  return result
    .replace(/\b((?:api[-_]?key|access[-_]?token|auth[-_]?token|secret|password|credential)\s*[:=]\s*)[^\s,;"']{4,}/gi, '$1[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]');
}

function hostMatches(host: string, allowHosts: readonly string[]): boolean {
  const normalized = host.toLowerCase();
  return allowHosts.some((entry) => {
    const allowed = entry.toLowerCase();
    if (allowed.startsWith('*.')) return normalized.endsWith('.' + allowed.slice(2));
    return normalized === allowed;
  });
}

const nonPublicAddresses = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) {
  nonPublicAddresses.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['100::', 64], ['2001:db8::', 32],
  ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) {
  nonPublicAddresses.addSubnet(address, prefix, 'ipv6');
}

function isNonPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (!family) return true;
  return nonPublicAddresses.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

async function allowedTargetAddresses(
  host: string,
  port: number,
  allowHosts: readonly string[],
  allowLocalNetwork: boolean,
): Promise<string[] | null> {
  if (!hostMatches(host, allowHosts)) return null;
  if (!allowLocalNetwork && ![80, 443].includes(port)) return null;
  const literal = net.isIP(host) ? host : null;
  if (literal) {
    return allowLocalNetwork || !isNonPublicAddress(literal) ? [literal] : null;
  }
  if (!allowLocalNetwork && /(?:^|\.)(localhost|internal|lan|home|corp)$/i.test(host)) return null;
  try {
    const addresses = await dns.lookup(host, { all: true, verbatim: true });
    if (!addresses.length) return null;
    if (!allowLocalNetwork && addresses.some(({ address }) => isNonPublicAddress(address))) return null;
    return addresses.map(({ address }) => address).slice(0, 10);
  } catch {
    return null;
  }
}

async function connectUpstream(addresses: readonly string[], port: number): Promise<net.Socket | null> {
  for (const address of addresses) {
    const connected = await new Promise<net.Socket | null>((resolvePromise) => {
      const upstream = net.connect({ host: address, port });
      const timer = setTimeout(() => {
        upstream.destroy();
        resolvePromise(null);
      }, 5_000);
      timer.unref();
      upstream.once('connect', () => {
        clearTimeout(timer);
        resolvePromise(upstream);
      });
      upstream.once('error', () => {
        clearTimeout(timer);
        upstream.destroy();
        resolvePromise(null);
      });
    });
    if (connected) return connected;
  }
  return null;
}

function splitConnectTarget(target: string): { host: string; port: number } | null {
  const match = /^(?:\[([0-9a-f:]+)\]|([^:]+)):(\d+)$/i.exec(target);
  if (!match) return null;
  const port = Number(match[3]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: (match[1] ?? match[2]).toLowerCase(), port };
}

function proxyHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  // Never forward hop-by-hop headers or headers named by Connection. The HTTP
  // parser re-frames each message, rather than tunnelling unvalidated bytes.
  const excluded = new Set([
    'connection', 'proxy-connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade',
    ...String(headers.connection ?? '').split(',').map((name) => name.trim().toLowerCase()),
  ]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !excluded.has(name)));
}

async function handleProxyRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  allowHosts: readonly string[],
  allowLocalNetwork: boolean,
) {
  const reject = (status: number) => {
    request.resume();
    if (response.destroyed || response.writableEnded) return;
    if (response.headersSent) response.destroy();
    else response.writeHead(status, { 'Content-Length': 0 }).end();
  };
  request.on('error', () => response.destroy());
  let url: URL;
  try {
    url = new URL(request.url ?? '');
  } catch {
    reject(400);
    return;
  }
  if (url.protocol !== 'http:') {
    reject(403);
    return;
  }
  const host = url.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  const port = url.port ? Number(url.port) : 80;
  try {
    const addresses = await allowedTargetAddresses(host, port, allowHosts, allowLocalNetwork);
    if (!addresses) { reject(403); return; }
    const upstream = await connectUpstream(addresses, port);
    if (!upstream) { reject(502); return; }
    if (response.destroyed || (request.destroyed && !request.complete)) { upstream.destroy(); return; }
    response.once('close', () => upstream.destroy());
    // Pin the validated upstream address. Do not trust a client-supplied Host
    // which could route a request to a different virtual host on that address.
    const headers: http.OutgoingHttpHeaders = { ...proxyHeaders(request.headers), host: url.host };
    // Node has already decoded the incoming chunk framing. Re-establish the
    // parser-validated framing explicitly, including for GET and other methods
    // whose outgoing ClientRequest does not default to chunked encoding.
    const transferEncoding = request.headers['transfer-encoding'];
    const contentLength = request.headers['content-length'];
    if (transferEncoding !== undefined) {
      delete headers['content-length'];
      headers['transfer-encoding'] = transferEncoding;
    } else if (contentLength !== undefined) {
      headers['content-length'] = contentLength;
    }
    const forwarded = http.request({
      hostname: host, port, method: request.method, path: `${url.pathname || '/'}${url.search}`,
      headers, createConnection: () => upstream,
    }, (reply) => {
      reply.on('error', () => response.destroy());
      const status = reply.statusCode;
      if (status === undefined || !Number.isInteger(status) || status < 200 || status > 599) {
        reply.destroy();
        reject(502);
        return;
      }
      try {
        response.writeHead(status, proxyHeaders(reply.headers));
        reply.pipe(response);
      } catch {
        reply.destroy();
        reject(502);
      }
    });
    forwarded.on('error', () => reject(502));
    forwarded.on('upgrade', (_reply, socket) => { socket.destroy(); reject(502); });
    response.once('close', () => forwarded.destroy());
    request.once('error', () => forwarded.destroy());
    request.pipe(forwarded);
  } catch {
    reject(502);
  }
}

async function handleProxyConnect(
  request: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  allowHosts: readonly string[],
  allowLocalNetwork: boolean,
) {
  const reject = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  const target = splitConnectTarget(request.url ?? '');
  if (!target) { reject('400 Bad Request'); return; }
  try {
    const addresses = await allowedTargetAddresses(target.host, target.port, allowHosts, allowLocalNetwork);
    if (!addresses) { reject('403 Forbidden'); return; }
    const upstream = await connectUpstream(addresses, target.port);
    if (!upstream) { reject('502 Bad Gateway'); return; }
    if (socket.destroyed) { upstream.destroy(); return; }
    upstream.on('error', () => socket.destroy());
    socket.once('error', () => upstream.destroy());
    socket.once('close', () => upstream.destroy());
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  } catch {
    reject('502 Bad Gateway');
  }
}

interface EgressProxy {
  host: string;
  port: number;
  close: () => Promise<void>;
}

export async function startEgressProxy(
  bindHost: string,
  allowHosts: readonly string[],
  allowLocalNetwork: boolean,
): Promise<EgressProxy> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer({ maxHeaderSize: 16_384, headersTimeout: 10_000 }, (request, response) => {
    void handleProxyRequest(request, response, allowHosts, allowLocalNetwork);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('connect', (request, socket, head) => {
    void handleProxyConnect(request, socket, head, allowHosts, allowLocalNetwork);
  });
  server.on('upgrade', (_request, socket) => socket.destroy());
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, bindHost, () => resolvePromise());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('The egress proxy did not receive a TCP port.');
  }
  return {
    host: bindHost,
    port: address.port,
    close: () => new Promise((resolvePromise) => {
      for (const socket of sockets) socket.destroy();
      const timer = setTimeout(() => resolvePromise(), 1_000);
      timer.unref();
      server.close(() => {
        clearTimeout(timer);
        resolvePromise();
      });
    }),
  };
}

interface NetworkContext {
  dockerArgs: string[];
  env: Record<string, string>;
  close: () => Promise<void>;
}

const processUid = typeof process.getuid === 'function' ? process.getuid() : 0;
const processGid = typeof process.getgid === 'function' ? process.getgid() : 0;
const defaultSandboxUid = processUid > 0 ? processUid : 1000;
const defaultSandboxGid = processGid > 0 ? processGid : 1000;
const defaultWorkspaceDiskLimitBytes = 512 * 1024 * 1024;
const defaultMaxFileBytes = 128 * 1024 * 1024;
const defaultTmpfsMb = 128;

function envBoolean(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === 'true' || normalized === '1';
}

function parseOptionalInt(value: string | undefined, fallback: number): number {
  if (!value || !value.trim()) return fallback;
  return Number(value.trim());
}

function isHostDockerSocket(dockerHost: string | undefined): boolean {
  const normalized = dockerHost?.trim().toLowerCase() ?? '';
  if (!normalized) return true;
  return /^(?:unix:\/\/)?\/(?:var\/)?run\/docker\.sock$/.test(normalized);
}

function daemonIsRootless(infoOutput: string): boolean {
  const lines = infoOutput.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const jsonLine = lines.slice(1).join('\n');
  if (!jsonLine) return false;
  try {
    const securityOptions = JSON.parse(jsonLine) as unknown;
    if (!Array.isArray(securityOptions)) return false;
    return securityOptions.some((entry) =>
      typeof entry === 'string' && (entry === 'rootless' || /(?:^|,)name=rootless(?:,|$)/.test(entry)));
  } catch {
    return false;
  }
}

// Rootless Docker ignores cgroup-related run flags without a v2 systemd
// cgroup driver. Require daemon-reported memory, CPU quota/period and PID
// controller support as well; delegation can omit individual controllers.
export function rootlessCgroupLimitsEnforced(infoOutput: string): boolean {
  try {
    const capabilities: unknown = JSON.parse(infoOutput);
    return Array.isArray(capabilities)
      && capabilities.length === 6
      && capabilities[0] === '2'
      && capabilities[1] === 'systemd'
      && capabilities.slice(2).every((supported) => supported === true);
  } catch {
    return false;
  }
}

function resolveSandboxIdentity(input?: SandboxIdentity): SandboxIdentity {
  const uid = input?.uid ?? parseOptionalInt(process.env.PC_ERWIN_SANDBOX_UID, defaultSandboxUid);
  const gid = input?.gid ?? parseOptionalInt(process.env.PC_ERWIN_SANDBOX_GID, defaultSandboxGid);
  if (!Number.isInteger(uid) || uid < 1 || uid > 2_147_483_647 || !Number.isInteger(gid) || gid < 1 || gid > 2_147_483_647) {
    throw new Error('Sandbox identity must use a fixed non-root UID and GID (integers >= 1).');
  }
  return { uid, gid };
}

function resolveDiskLimits(input?: SandboxDiskLimits): Required<SandboxDiskLimits> {
  const workspaceBytes = input?.workspaceBytes
    ?? parseOptionalInt(process.env.PC_ERWIN_SANDBOX_DISK_LIMIT_BYTES, defaultWorkspaceDiskLimitBytes);
  const maxFileBytes = input?.maxFileBytes
    ?? parseOptionalInt(process.env.PC_ERWIN_SANDBOX_MAX_FILE_BYTES, Math.min(defaultMaxFileBytes, workspaceBytes));
  const tmpfsMb = input?.tmpfsMb ?? defaultTmpfsMb;
  if (!Number.isInteger(workspaceBytes) || workspaceBytes < 1024) {
    throw new Error('workspaceBytes must be an integer of at least 1024 bytes.');
  }
  if (!Number.isInteger(maxFileBytes) || maxFileBytes < 1024 || maxFileBytes > workspaceBytes) {
    throw new Error('maxFileBytes must be an integer between 1024 and workspaceBytes.');
  }
  if (!Number.isInteger(tmpfsMb) || tmpfsMb < 1 || tmpfsMb > 1024) {
    throw new Error('tmpfsMb must be an integer between 1 and 1024.');
  }
  return { workspaceBytes, maxFileBytes, tmpfsMb };
}

function resolveResourceLimits(input?: SandboxResourceLimits): Required<SandboxResourceLimits> {
  const cpus = input?.cpus ?? '1';
  const memory = input?.memory ?? '1g';
  const pidsLimit = input?.pidsLimit ?? 256;
  if (!Number.isInteger(pidsLimit) || pidsLimit < 1) {
    throw new Error('pidsLimit must be a positive integer.');
  }
  return { cpus, memory, pidsLimit };
}

function dockerProcessEnv(dockerHost: string | undefined): NodeJS.ProcessEnv | undefined {
  if (dockerHost === undefined) return undefined;
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (dockerHost.trim()) env.DOCKER_HOST = dockerHost.trim();
  else delete env.DOCKER_HOST;
  return env;
}

function quotaScanErrorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && /^E[A-Z0-9]+$/.test(code) ? code : 'UNKNOWN';
}

function quotaScanFailure(error: unknown): Error {
  return new Error(`Workspace disk quota scan failed (${quotaScanErrorCode(error)}).`);
}

export async function directoryBytes(rootPath: string): Promise<number> {
  let total = 0;
  const stack = [rootPath];
  while (stack.length) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (error) {
      // A child can disappear while a build is writing. An unreadable child,
      // inaccessible workspace root, or other I/O failure is not zero usage.
      if (current !== rootPath && quotaScanErrorCode(error) === 'ENOENT') continue;
      throw quotaScanFailure(error);
    }
    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else {
        try {
          const info = await lstat(fullPath);
          if (info.isFile()) total += info.size;
        } catch (error) {
          // Only ignore files concurrently deleted by the build process.
          if (quotaScanErrorCode(error) !== 'ENOENT') throw quotaScanFailure(error);
        }
      }
    }
  }
  return total;
}

const localRootlessSocket = '/run/erwin-rootless/docker.sock';
const hardWorkspaceInodeLimit = 100_000;

function mountPath(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

/** A complete, fixed-size ext4 filesystem, not a directory within a shared disk.
 * ext4 block/inode allocation accounts for open-unlinked files in the kernel.
 * The administrator must provision one dedicated, non-thin-backed volume per
 * workspace before the worker starts; the worker never mounts or resizes it.
 */
export async function verifyBoundedWorkspaceFilesystem(base: string, maxBytes: number): Promise<void> {
  const reject = () => new Error('A dedicated ext4 filesystem with a hard block and inode limit is required for this workspace.');
  if (process.platform !== 'linux') throw reject();
  try {
    if (await realpath(base) !== base || await realpath(dirname(base)) !== dirname(base)) throw reject();
    const [self, parent, fs, mountInfo] = await Promise.all([
      stat(base), stat(dirname(base)), statfs(base, { bigint: true }), readFile('/proc/self/mountinfo', 'utf8'),
    ]);
    if (self.dev === parent.dev || fs.blocks <= 0n || fs.bsize <= 0n
      || fs.blocks * fs.bsize > BigInt(maxBytes) || fs.files <= 0n || fs.files > BigInt(hardWorkspaceInodeLimit)) throw reject();
    const mounts = mountInfo.trim().split('\n').map((line) => {
      const [before, after] = line.split(' - ');
      const fields = before.split(' ');
      return { device: fields[2], root: mountPath(fields[3]), path: mountPath(fields[4]),
        options: fields[5].split(','), type: after?.split(' ')[0], source: after?.split(' ')[1] };
    });
    const exact = mounts.filter((mount) => mount.path === base);
    if (exact.length !== 1) throw reject();
    const mount = exact[0];
    if (mount.root !== '/' || mount.type !== 'ext4' || !mount.source?.startsWith('/dev/')
      || !['rw', 'nosuid', 'nodev'].every((option) => mount.options.includes(option))
      || mounts.some((other) => other !== mount && (other.device === mount.device || other.path.startsWith(base + sep)))) throw reject();
  } catch {
    throw reject();
  }
}

interface LocalWorkerMount { Type?: string; Source?: string; Destination?: string; RW?: boolean }

async function verifyLocalRootlessWorker(
  dockerBinary: string, host: string | undefined, identity: SandboxIdentity,
  repository: string, workspaceRoot: string, dockerEnv?: NodeJS.ProcessEnv,
): Promise<void> {
  const reject = () => new Error('Run the worker and daemon together on the dedicated rootless VM with their identical bind paths and fixed UID/GID.');
  if (process.platform !== 'linux' || host !== `unix://${localRootlessSocket}`
    || process.getuid?.() !== identity.uid || process.getgid?.() !== identity.gid
    || !(await pathExists('/.dockerenv')) || !(await lstat(localRootlessSocket).catch(() => null))?.isSocket()) throw reject();
  const name = process.env.HOSTNAME ?? '';
  if (!/^[a-f0-9]{12}$/.test(name)) throw reject();
  const inspected = await docker(dockerBinary, ['inspect', name], 15_000, dockerEnv);
  if (inspected.code !== 0 || inspected.error) throw reject();
  const [self] = JSON.parse(inspected.stdout) as {
    Id?: string; Config?: { User?: string; Hostname?: string }; HostConfig?: { UsernsMode?: string; Privileged?: boolean };
    Mounts?: LocalWorkerMount[];
  }[];
  if (!self?.Id?.startsWith(name) || self.Config?.Hostname !== name || self.Config.User !== `${identity.uid}:${identity.gid}`
    || self.HostConfig?.UsernsMode || self.HostConfig?.Privileged || !self.Mounts) throw reject();
  const localBind = (path: string) => self.Mounts!.some((mount) => mount.Type === 'bind' && mount.RW
    && mount.Source === mount.Destination && mount.Destination
    && (path === mount.Destination || path.startsWith(mount.Destination + sep)));
  if (!self.Mounts.some((mount) => mount.Type === 'bind' && mount.Destination === localRootlessSocket
    && /^\/run\/user\/[1-9]\d*\/docker\.sock$/.test(mount.Source ?? ''))
    || !localBind(await realpath(repository)) || !localBind(await realpath(workspaceRoot))) throw reject();
}

function isDiskLimitError(result: ProcessResult): boolean {
  if (result.code === 153) return true;
  return /\b(?:EFBIG|ENOSPC|File too large|No space left on device)\b/i.test(`${result.stdout}\n${result.stderr}`);
}

async function docker(
  dockerBinary: string,
  args: string[],
  timeoutMs = 15_000,
  env?: NodeJS.ProcessEnv,
): Promise<ProcessResult> {
  return runProcess(dockerBinary, args, { timeoutMs, maxOutput: 100_000, env });
}

interface ProxyNetworkBinding {
  host: string;
  disconnect: () => Promise<void>;
}

async function proxyNetworkBinding(
  dockerBinary: string,
  networkName: string,
  gateway: string,
  dockerEnv?: NodeJS.ProcessEnv,
): Promise<ProxyNetworkBinding> {
  const strict = (dockerEnv?.DOCKER_HOST ?? process.env.DOCKER_HOST) === `unix://${localRootlessSocket}`;
  const hostBinding = () => {
    if (strict) throw new Error('Verified co-located worker is not reachable on the rootless daemon network.');
    return { host: gateway, disconnect: async () => undefined };
  };
  if (!(await pathExists('/.dockerenv'))) return hostBinding();
  const containerName = process.env.HOSTNAME;
  if (!containerName) return hostBinding();
  const self = await docker(dockerBinary, ['inspect', containerName], 15_000, dockerEnv);
  if (self.code !== 0) return hostBinding();
  let containerId: string | undefined;
  try {
    containerId = (JSON.parse(self.stdout) as { Id?: string }[])[0]?.Id;
  } catch {
    return hostBinding();
  }
  if (!containerId) return hostBinding();
  const connected = await docker(dockerBinary, ['network', 'connect', networkName, containerId], 15_000, dockerEnv);
  if (connected.code !== 0) {
    throw new Error(`Docker could not connect the worker to the sandbox network: ${connected.stderr.trim() || connected.stdout.trim()}`);
  }
  const disconnect = async () => {
    await docker(dockerBinary, ['network', 'disconnect', '-f', networkName, containerId], 15_000, dockerEnv).catch(() => undefined);
  };
  try {
    const inspected = await docker(dockerBinary, ['network', 'inspect', networkName], 15_000, dockerEnv);
    if (inspected.code !== 0) throw new Error(inspected.stderr.trim() || 'Docker network inspection failed.');
    const information = JSON.parse(inspected.stdout) as {
      Containers?: Record<string, { IPv4Address?: string }>;
    }[];
    const address = information[0]?.Containers?.[containerId]?.IPv4Address?.split('/')[0];
    if (!address) throw new Error('Docker did not assign the worker an address on the sandbox network.');
    return { host: address, disconnect };
  } catch (error) {
    await disconnect();
    throw error;
  }
}

async function prepareNetwork(
  dockerBinary: string,
  command: EnvironmentCommand,
  workspaceKey: string,
  dockerEnv?: NodeJS.ProcessEnv,
): Promise<NetworkContext> {
  if (command.network === 'none') {
    return { dockerArgs: ['--network', 'none'], env: {}, close: async () => undefined };
  }
  const suffix = createHash('sha256').update(`${workspaceKey}:${randomUUID()}`).digest('hex').slice(0, 16);
  const networkName = `erwin-build-${suffix}`;
  const created = await docker(dockerBinary, ['network', 'create', '--internal', networkName], 15_000, dockerEnv);
  if (created.code !== 0) {
    throw new Error(`Docker could not create an internal sandbox network: ${created.stderr.trim() || created.stdout.trim()}`);
  }
  let proxy: EgressProxy | undefined;
  let binding: ProxyNetworkBinding | undefined;
  try {
    const inspected = await docker(dockerBinary, ['network', 'inspect', networkName], 15_000, dockerEnv);
    if (inspected.code !== 0) throw new Error(inspected.stderr.trim() || 'Docker network inspection failed.');
    const information = JSON.parse(inspected.stdout) as { IPAM?: { Config?: { Gateway?: string }[] } }[];
    const gateway = information[0]?.IPAM?.Config?.[0]?.Gateway;
    if (!gateway) throw new Error('Docker did not provide a sandbox network gateway.');
    binding = await proxyNetworkBinding(dockerBinary, networkName, gateway, dockerEnv);
    proxy = await startEgressProxy(binding.host, command.allowHosts, command.allowLocalNetwork);
    const proxyUrl = `http://${binding.host}:${proxy.port}`;
    return {
      dockerArgs: ['--network', networkName],
      env: {
        PC_ERWIN_PROXY: proxyUrl,
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        https_proxy: proxyUrl,
        npm_config_proxy: proxyUrl,
        npm_config_https_proxy: proxyUrl,
      },
      close: async () => {
        await proxy?.close();
        await binding?.disconnect();
        await docker(dockerBinary, ['network', 'rm', networkName], 15_000, dockerEnv).catch(() => undefined);
      },
    };
  } catch (error) {
    await proxy?.close();
    await binding?.disconnect();
    await docker(dockerBinary, ['network', 'rm', networkName], 15_000, dockerEnv).catch(() => undefined);
    throw error;
  }
}

function executableAllowed(command: EnvironmentCommand, role: IsolatedBuildRole): boolean {
  const executable = command.run[0];
  if (!/^[A-Za-z0-9._+-]+$/.test(executable)) return false;
  return rolePolicies[role].executables.has(executable.toLowerCase());
}

function validateIdentity(input: IsolatedBuildInput) {
  if (!/^[A-Z][A-Z0-9]{1,19}-[1-9][0-9]{0,9}$/.test(input.jiraKey)) {
    throw new Error('jiraKey must be a valid Jira key.');
  }
  if (!Number.isInteger(input.run) || input.run < 1 || input.run > 2_147_483_647) {
    throw new Error('run must be a positive integer.');
  }
  const role = input.role ?? 'implementer';
  if (!isolatedBuildRoles.includes(role)) throw new Error(`role must be one of: ${isolatedBuildRoles.join(', ')}.`);
  if (!input.repositoryPath.trim() || !input.workspaceRoot.trim()) {
    throw new Error('repositoryPath and workspaceRoot are required.');
  }
  return { role };
}

function workspacePaths(input: IsolatedBuildInput, role: IsolatedBuildRole) {
  const root = resolve(input.workspaceRoot);
  const base = join(root, input.jiraKey, String(input.run), role);
  return {
    root,
    base,
    worktree: join(base, 'worktree'),
    evidenceDirectory: join(base, 'evidence'),
    lock: join(base, '.lock'),
    state: join(base, 'environment-state.json'),
    protectionState: join(base, 'workspace-protection.json'),
    scratch: join(base, 'scratch'),
    gitMetadata: join(base, 'git-metadata'),
  };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function git(repositoryPath: string, args: string[]): Promise<ProcessResult> {
  return runProcess('git', ['-c', `safe.directory=${resolve(repositoryPath)}`, '-C', repositoryPath, ...args], { timeoutMs: 20_000, maxOutput: 100_000 });
}

class WorkspaceRefMismatchError extends Error {}

interface WorktreeGitMetadata {
  directory: string;
  containerGitDir: string;
}

async function prepareGitMetadata(repositoryPath: string, worktree: string, head: string, metadataDirectory: string): Promise<WorktreeGitMetadata> {
  const objectFormatResult = await git(repositoryPath, ['rev-parse', '--show-object-format']);
  const objectFormat = objectFormatResult.stdout.trim();
  if (objectFormatResult.code !== 0 || !['sha1', 'sha256'].includes(objectFormat)) {
    throw new Error('The repository object format is not readable.');
  }
  const commonDirResult = await git(repositoryPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (commonDirResult.code !== 0 || !commonDirResult.stdout.trim()) {
    throw new Error('The repository git directory is not readable.');
  }
  const sourceRepository = commonDirResult.stdout.trim();
  const temporary = `${metadataDirectory}.${process.pid}.${randomUUID()}.tmp`;
  const safeGitConfig = `${temporary}.gitconfig`;
  await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
  await rm(safeGitConfig, { force: true }).catch(() => undefined);
  try {
    for (const directory of new Set([resolve(repositoryPath), sourceRepository])) {
      const configured = await runProcess('git', ['config', '--file', safeGitConfig, '--add', 'safe.directory', directory], { timeoutMs: 20_000, maxOutput: 20_000 });
      if (configured.code !== 0) throw new Error(`git safe-directory preparation failed: ${configured.stderr.trim() || configured.stdout.trim()}`);
    }
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: safeGitConfig };
    const init = await runProcess('git', ['-c', 'init.defaultRefFormat=files', 'init', '-q', '--bare', `--object-format=${objectFormat}`, temporary], { env: gitEnv, timeoutMs: 20_000, maxOutput: 20_000 });
    if (init.code !== 0) throw new Error(`git metadata initialization failed: ${init.stderr.trim() || init.stdout.trim()}`);
    const fetch = await runProcess('git', ['--git-dir', temporary, 'fetch', '-q', '--depth=1', '--no-tags', sourceRepository, head], { env: gitEnv, timeoutMs: 60_000, maxOutput: 50_000 });
    if (fetch.code !== 0) throw new Error(`git metadata fetch failed: ${fetch.stderr.trim() || fetch.stdout.trim()}`);
    const updateRef = await runProcess('git', ['--git-dir', temporary, 'update-ref', 'refs/heads/pc-erwin-build', 'FETCH_HEAD'], { timeoutMs: 20_000, maxOutput: 20_000 });
    const symbolicRef = updateRef.code === 0
      ? await runProcess('git', ['--git-dir', temporary, 'symbolic-ref', 'HEAD', 'refs/heads/pc-erwin-build'], { timeoutMs: 20_000, maxOutput: 20_000 })
      : updateRef;
    if (symbolicRef.code !== 0) throw new Error(`git metadata ref preparation failed: ${symbolicRef.stderr.trim() || symbolicRef.stdout.trim()}`);
    const readTree = await runProcess('git', ['--git-dir', temporary, '--work-tree', worktree, 'read-tree', 'HEAD'], { timeoutMs: 20_000, maxOutput: 20_000 });
    if (readTree.code !== 0) throw new Error(`git metadata index preparation failed: ${readTree.stderr.trim() || readTree.stdout.trim()}`);
    const copiedHead = await runProcess('git', ['--git-dir', temporary, 'rev-parse', 'HEAD'], { timeoutMs: 20_000, maxOutput: 20_000 });
    if (copiedHead.code !== 0 || copiedHead.stdout.trim() !== head) throw new Error('The copied git metadata does not match the requested revision.');
    const configPath = join(temporary, 'config');
    const generatedConfig = await readFile(configPath, 'utf8');
    const config = generatedConfig.replace(/^(\s*bare\s*=\s*)true\s*$/m, '$1false');
    if (config === generatedConfig) throw new Error('The copied git metadata config is not readable.');
    await writeFile(configPath, config, { encoding: 'utf8', mode: 0o644 });
    await rm(metadataDirectory, { recursive: true, force: true }).catch(() => undefined);
    await rename(temporary, metadataDirectory);
    return { directory: metadataDirectory, containerGitDir: '/pc-erwin-git' };
  } catch (error) {
    await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
    await rm(safeGitConfig, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    await rm(safeGitConfig, { force: true }).catch(() => undefined);
  }
}

async function ensureWorktree(repositoryPath: string, worktree: string, ref: string, metadataDirectory: string): Promise<{ reused: boolean; head: string; git: WorktreeGitMetadata }> {
  let reused = false;
  let head: string;
  if (await pathExists(worktree)) {
    const top = await git(worktree, ['rev-parse', '--show-toplevel']);
    const common = await git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const repositoryCommon = await git(repositoryPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (top.code !== 0 || common.code !== 0 || repositoryCommon.code !== 0
      || resolve(top.stdout.trim()) !== resolve(worktree)
      || resolve(common.stdout.trim()) !== resolve(repositoryCommon.stdout.trim())) {
      throw new Error('The existing workspace is not a matching git worktree; move it aside or request cleanup before retrying.');
    }
    const currentHead = await git(worktree, ['rev-parse', 'HEAD']);
    if (currentHead.code !== 0) throw new Error('The existing worktree does not have a readable HEAD.');
    const expected = await git(repositoryPath, ['rev-parse', `${ref}^{commit}`]);
    if (expected.code !== 0) throw new Error(`The requested ref ${ref} does not resolve to a commit.`);
    if (currentHead.stdout.trim() !== expected.stdout.trim()) {
      throw new WorkspaceRefMismatchError(`The existing worktree is at ${currentHead.stdout.trim()}, but ${ref} resolves to ${expected.stdout.trim()}.`);
    }
    reused = true;
    head = currentHead.stdout.trim();
  } else {
    const added = await git(repositoryPath, ['worktree', 'add', '--force', '--detach', worktree, ref]);
    if (added.code !== 0) {
      throw new Error(`git worktree add failed: ${redact(added.stderr.trim() || added.stdout.trim(), [])}`);
    }
    const currentHead = await git(worktree, ['rev-parse', 'HEAD']);
    if (currentHead.code !== 0) throw new Error('The new worktree does not have a readable HEAD.');
    head = currentHead.stdout.trim();
  }
  return { reused, head, git: await prepareGitMetadata(repositoryPath, worktree, head, metadataDirectory) };
}

async function writeJsonAtomic(path: string, value: unknown): Promise<string> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const content = JSON.stringify(value, null, 2) + '\n';
  try {
    await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return createHash('sha256').update(content).digest('hex');
}

function parseBuildPrerequisites(output: string): Prerequisite[] {
  const results: Prerequisite[] = [];
  const pattern = /^PREREQUISITE:\s*(.+?)(?:\s*\|\s*action:\s*(.+))?$/gim;
  for (const match of output.matchAll(pattern)) {
    results.push(prerequisite(
      'build-prerequisite',
      match[1].trim(),
      match[2]?.trim() || 'Fix the reported prerequisite in environment.yaml or the project setup, then retry the build.',
    ));
  }
  return results;
}

function expirationValid(material: CredentialMaterial, request: CredentialRequest, now: Date): boolean {
  const expires = Date.parse(material.expiresAt);
  if (!Number.isFinite(expires)) return false;
  const minimum = now.getTime() + 5_000;
  const maximum = now.getTime() + request.ttlSeconds * 1000 + 5_000;
  return expires > minimum && expires <= maximum;
}

function sameScopes(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && [...actual].sort().join('\0') === [...expected].sort().join('\0');
}

async function refreshCredentials(
  command: EnvironmentCommand,
  options: IsolatedBuildOptions,
  now: Date,
  credentialScope?: CredentialScope,
): Promise<{ credentials: Map<string, Record<string, string>>; secrets: string[]; problem: Prerequisite | null }> {
  const credentials = new Map<string, Record<string, string>>();
  const secrets: string[] = [];
  const unique = new Map<string, CredentialRequest>();
  for (const request of command.credentials) {
    unique.set(credentialKey(request), request);
  }
  if (!unique.size) return { credentials, secrets, problem: null };
  if (!options.credentialBroker) {
    return {
      credentials, secrets,
      problem: prerequisite(
        'credential-refresh-failed',
        'The environment requires short-lived credentials but no credential broker is configured.',
        'Configure PC_ERWIN_CREDENTIAL_BROKER_COMMAND or provide a credential broker before retrying.',
      ),
    };
  }
  for (const request of unique.values()) {
    const scopedRequest: CredentialRequest = credentialScope
      ? {
          ...request,
          credentialNamespace: credentialScope.credentialNamespace,
          projectKey: credentialScope.projectKey,
          repository: credentialScope.repository,
        }
      : request;
    let material: CredentialMaterial;
    try {
      material = await options.credentialBroker(scopedRequest);
    } catch (error) {
      return {
        credentials, secrets,
        problem: prerequisite(
          'credential-refresh-failed',
          `Credential ${request.name} could not be refreshed: ${error instanceof Error ? error.message : String(error)}`,
          'Repair the credential broker or refresh the underlying operator access, then retry.',
        ),
      };
    }
    if (credentialScope && (
      material.credentialNamespace !== credentialScope.credentialNamespace
      || material.projectKey !== credentialScope.projectKey
      || !material.repository
      || material.repository.trim().toLowerCase() !== credentialScope.repository.trim().toLowerCase()
    )) {
      return {
        credentials, secrets,
        problem: prerequisite(
          'credential-scope-denied',
          `Credential ${request.name} was issued for a different Project scope than ${credentialScope.projectKey} (${credentialScope.credentialNamespace}).`,
          'Issue a credential scoped exclusively to the owning Project namespace and repository.',
        ),
      };
    }
    if (!sameScopes(material.scopes ?? [], request.scopes)) {
      return {
        credentials, secrets,
        problem: prerequisite(
          'credential-scope-denied',
          `Credential ${request.name} did not match its approved scopes exactly.`,
          'Issue a credential limited to the approved scopes; do not broaden the build role permissions.',
        ),
      };
    }
    if (!expirationValid(material, request, now)) {
      return {
        credentials, secrets,
        problem: prerequisite(
          'credential-refresh-failed',
          `Credential ${request.name} is expired or exceeds its ${request.ttlSeconds} second lifetime.`,
          'Refresh the credential with a short expiry inside the approved lifetime, then retry.',
        ),
      };
    }
    if (!isObject(material.env) || typeof material.env[request.env] !== 'string' || !material.env[request.env]) {
      return {
        credentials, secrets,
        problem: prerequisite(
          'credential-refresh-failed',
          `Credential ${request.name} did not provide ${request.env}.`,
          'Repair the credential broker response and retry.',
        ),
      };
    }
    const keys = Object.keys(material.env);
    if (keys.length !== 1 || keys[0] !== request.env) {
      return {
        credentials, secrets,
        problem: prerequisite(
          'credential-scope-denied',
          `Credential ${request.name} returned environment outside its approved variable.`,
          'Return only the requested environment variable from the credential broker.',
        ),
      };
    }
    const key = credentialKey(request);
    credentials.set(key, { [request.env]: material.env[request.env] });
    secrets.push(material.env[request.env]);
  }
  return { credentials, secrets, problem: null };
}

function credentialKey(request: CredentialRequest): string {
  return `${request.name}\0${request.env}\0${[...request.scopes].sort().join('\0')}\0${request.ttlSeconds}`;
}

function sandboxImageIdentity(inspectOutput: string): string {
  try {
    const rows = JSON.parse(inspectOutput) as unknown;
    if (!Array.isArray(rows) || rows.length !== 1 || !isObject(rows[0])) throw new WorkspaceProtectionError();
    const image = rows[0];
    if (typeof image.Id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(image.Id) || !isObject(image.Config)) throw new WorkspaceProtectionError();
    // Image-declared VOLUME inserts an uncontrolled writable mount even
    // under an otherwise readonly container. No implicit volumes allowed.
    const volumes = image.Config.Volumes;
    if (volumes != null && (!isObject(volumes) || Object.keys(volumes).length > 0)) throw new WorkspaceProtectionError();
    return image.Id;
  } catch { throw new WorkspaceProtectionError(); }
}

function initializeHash(environment: ProjectEnvironment, imageIdentity: string): string {
  return createHash('sha256').update(JSON.stringify({
    image: environment.image,
    imageIdentity,
    initialize: environment.initialize,
  })).digest('hex');
}

async function environmentFilePath(worktree: string, environmentFile: string): Promise<string> {
  const nominal = resolve(worktree, environmentFile);
  const canonicalWorktree = await realpath(worktree);
  const canonicalFile = await realpath(nominal);
  if (canonicalFile !== canonicalWorktree && !canonicalFile.startsWith(canonicalWorktree + sep)) {
    throw new Error('environmentFile must stay inside the project worktree.');
  }
  return canonicalFile;
}

interface SandboxedStepResult {
  step: StepEvidence;
  diskLimitExceeded: boolean;
  workspaceBytes: number;
  diskScanFailure?: string;
}

async function runSandboxedCommand(
  dockerBinary: string,
  image: string,
  imageIdentity: string,
  worktree: string,
  role: IsolatedBuildRole,
  phase: StepEvidence['phase'],
  command: EnvironmentCommand,
  credentialEnv: Record<string, string>,
  secrets: readonly string[],
  workspaceKey: string,
  gitMetadata: WorktreeGitMetadata,
  writableFiles: readonly string[],
  scratch: string,
  identity: SandboxIdentity,
  diskLimits: Required<SandboxDiskLimits>,
  resourceLimits: Required<SandboxResourceLimits>,
  dockerEnv?: NodeJS.ProcessEnv,
): Promise<SandboxedStepResult> {
  const started = Date.now();
  let network: NetworkContext | undefined;
  const containerName = `erwin-cmd-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const write = writableFiles.length > 0;
  const workspaceUsage = async () => await directoryBytes(worktree) + await directoryBytes(scratch);
  {
    const initialBytes = await workspaceUsage();
    if (initialBytes > diskLimits.workspaceBytes) {
      return {
        step: {
          phase,
          name: command.name,
          command: command.run.map((part) => redact(part, secrets)),
          status: 'failed',
          exitCode: null,
          timedOut: false,
          durationMs: Date.now() - started,
          network: { mode: command.network, allowHosts: command.allowHosts },
          sandbox: { image, writeWorkspace: write, uid: identity.uid, gid: identity.gid, projectMount: 'read-only', writableFilesCount: writableFiles.length, scratch: true },
          stdout: '',
          stderr: `Workspace disk usage (${initialBytes} bytes) already exceeds limit (${diskLimits.workspaceBytes} bytes).`,
        },
        diskLimitExceeded: true,
        workspaceBytes: initialBytes,
      };
    }
  }
  try {
    network = await prepareNetwork(dockerBinary, command, workspaceKey, dockerEnv);
    const env: Record<string, string> = {
      HOME: '/tmp',
      PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      ...command.env,
      ...network.env,
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_OPTIONAL_LOCKS: '0',
      ...credentialEnv,
      PC_ERWIN_BUILD_SCRATCH: '/pc-erwin-scratch',
    };
    const envDirectory = await mkdtemp(join(tmpdir(), 'erwin-build-env-'));
    const envFile = join(envDirectory, 'sandbox.env');
    try {
      const envContent = Object.entries(env).map(([key, value]) => {
        if (/[\0\r\n]/.test(value)) throw new Error(`Environment value ${key} must be single-line for the sandbox env file.`);
        return `${key}=${value}`;
      }).join('\n') + '\n';
      await writeFile(envFile, envContent, { encoding: 'utf8', mode: 0o600 });
      const envHandle = await open(envFile, 'r');
      await rm(envFile, { force: true });
      let result: ProcessResult;
      let diskLimitExceeded = false;
      let monitoredBytes = 0;
      const gitDirFile = join(dirname(worktree), `.sandbox-gitdir-${randomUUID()}`);
      let diskMonitor: ReturnType<typeof setInterval> | undefined;
      let diskScan: Promise<void> | undefined;
      let diskScanFailure: Error | undefined;
      try {
        await writeFile(gitDirFile, `gitdir: ${gitMetadata.containerGitDir}\n`, { encoding: 'utf8', mode: 0o600 });
        const dockerArgs = [
          'run', '--rm', '--init', '--pull', 'never', '--name', containerName,
          ...network.dockerArgs,
          '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
          '--pids-limit', String(resourceLimits.pidsLimit),
          '--memory', resourceLimits.memory,
          '--cpus', resourceLimits.cpus,
          '--ulimit', `fsize=${diskLimits.maxFileBytes}:${diskLimits.maxFileBytes}`,
          '--tmpfs', `/tmp:rw,nosuid,nodev,size=${diskLimits.tmpfsMb}m`,
          '--workdir', '/workspace',
          '--mount', `type=bind,source=${worktree},target=/workspace,bind-recursive=disabled,readonly`,
          '--mount', `type=bind,source=${gitDirFile},target=/workspace/.git,readonly`,
          '--mount', `type=bind,source=${gitMetadata.directory},target=/pc-erwin-git,bind-recursive=disabled,readonly`,
          '--mount', `type=bind,source=${scratch},target=/pc-erwin-scratch,bind-recursive=disabled`,
          // The only writable project mounts are exact host-validated files.
          ...writableFiles.flatMap(rel => ['--mount', `type=bind,source=${join(worktree, rel)},target=/workspace/${rel}`]),
          '--user', `${identity.uid}:${identity.gid}`,
          '--env-file', process.platform === 'linux' ? '/proc/self/fd/3' : '/dev/fd/3',
          '--entrypoint', command.run[0],
          imageIdentity, // pin the exact inspected local image; a tag can move
          ...command.run.slice(1),
        ];
        {
          const stopContainer = async () => {
            await runProcess(dockerBinary, ['rm', '-f', containerName], {
              env: dockerEnv,
              timeoutMs: 10_000,
              maxOutput: 10_000,
            });
          };
          diskMonitor = setInterval(() => {
            if (diskScan || diskLimitExceeded || diskScanFailure) return;
            diskScan = workspaceUsage().then(async (bytes) => {
              monitoredBytes = bytes;
              if (bytes > diskLimits.workspaceBytes) {
                diskLimitExceeded = true;
                await stopContainer();
              }
            }, async (error: Error) => {
              // Preserve the first scan failure even if permissions are restored
              // before the final scan; a command with unknown usage is unsafe.
              diskScanFailure = error;
              await stopContainer();
            }).finally(() => {
              diskScan = undefined;
            });
          }, 200);
          diskMonitor.unref();
        }
        result = await runProcess(dockerBinary, dockerArgs, {
          env: dockerEnv,
          timeoutMs: command.timeoutSeconds * 1000 + 10_000,
          maxOutput: 256_000,
          passThroughFd: envHandle.fd,
        });
      } finally {
        if (diskMonitor) clearInterval(diskMonitor);
        await diskScan;
        await envHandle.close().catch(() => undefined);
        await rm(gitDirFile, { force: true }).catch(() => undefined);
      }
      if (!diskScanFailure) {
        try {
          monitoredBytes = await workspaceUsage();
          if (monitoredBytes > diskLimits.workspaceBytes || isDiskLimitError(result)) {
            diskLimitExceeded = true;
          }
        } catch (error) {
          diskScanFailure = error instanceof Error ? error : quotaScanFailure(error);
        }
      }
      const stdout = redact(result.stdout, secrets).slice(-8_000);
      const stderr = redact(result.stderr, secrets).slice(-8_000);
      if (result.code === 125 && !diskLimitExceeded && !diskScanFailure) {
        throw new Error(`Docker could not start the isolated command container: ${stderr || stdout}`);
      }
      return {
        step: {
          phase,
          name: command.name,
          command: command.run.map((part) => redact(part, secrets)),
          status: result.code === 0 && !result.timedOut && !diskLimitExceeded && !diskScanFailure ? 'succeeded' : 'failed',
          exitCode: result.code,
          timedOut: result.timedOut,
          durationMs: Date.now() - started,
          network: { mode: command.network, allowHosts: command.allowHosts },
          sandbox: { image, writeWorkspace: write, uid: identity.uid, gid: identity.gid, projectMount: 'read-only', writableFilesCount: writableFiles.length, scratch: true },
          stdout,
          stderr: result.error ? redact(`${stderr}${stderr ? '\n' : ''}${result.error.message}`, secrets) : stderr,
        },
        diskLimitExceeded,
        workspaceBytes: monitoredBytes,
        diskScanFailure: diskScanFailure?.message,
      };
    } finally {
      await rm(envDirectory, { recursive: true, force: true }).catch(() => undefined);
    }
  } finally {
    await runProcess(dockerBinary, ['rm', '-f', containerName], { env: dockerEnv, timeoutMs: 10_000, maxOutput: 10_000 }).catch(() => undefined);
    await network?.close().catch(() => undefined);
  }
}

function emptyReport(input: IsolatedBuildInput, role: IsolatedBuildRole, paths: ReturnType<typeof workspacePaths>): IsolatedBuildReport {
  return {
    version: 1,
    status: 'blocked',
    run: { jiraKey: input.jiraKey, run: input.run, role },
    workspace: {
      path: paths.worktree,
      root: paths.base,
      reused: false,
      isolated: true,
      head: null,
      removed: false,
    },
    cleanup: {
      requested: input.cleanup === true,
      status: 'not-requested',
      error: null,
    },
    environment: { image: null, initialize: 'not-run', maintenance: 'not-run' },
    steps: [],
    evidence: { path: '', sha256: '', summary: { testsPassed: null, testsFailed: null } },
    prerequisites: [],
    failure: null,
  };
}

async function finalizeEvidence(
  report: IsolatedBuildReport,
  evidenceDirectory: string,
  environment: ProjectEnvironment | null,
  replacePath?: string,
): Promise<void> {
  await mkdir(evidenceDirectory, { recursive: true });
  const path = replacePath ?? join(evidenceDirectory, `build-evidence-${Date.now()}-${randomUUID()}.json`);
  const body = {
    version: 1,
    status: report.status,
    run: report.run,
    workspace: report.workspace,
    cleanup: report.cleanup,
    environment,
    steps: report.steps,
    prerequisites: report.prerequisites,
    failure: report.failure,
  };
  const sha256 = await writeJsonAtomic(path, body);
  report.evidence = {
    path,
    sha256,
    summary: {
      testsPassed: (() => {
        const build = report.steps.findLast((step) => step.phase === 'build');
        const match = /(?:tests:\s*)?(\d+)\s+(?:tests\s+)?passed/i.exec(build?.stdout ?? '');
        return match ? Number(match[1]) : null;
      })(),
      testsFailed: (() => {
        const build = report.steps.findLast((step) => step.phase === 'build');
        const output = `${build?.stdout ?? ''}\n${build?.stderr ?? ''}`;
        const tapFailures = [...output.matchAll(/(?:^|\n)\s*(?:(?:ℹ|#)\s*)?fail\s+(\d+)\s*(?=\n|$)/g)]
          .map((match) => Number(match[1]));
        if (tapFailures.length) return Math.max(...tapFailures);
        const match = /(\d+)\s+(?:tests?\s+)?(?:failed|failing|failures?)\b/i.exec(output)
          ?? /(?:failures?|failed)\s*[:=]\s*(\d+)\b/i.exec(output);
        return match ? Number(match[1]) : null;
      })(),
    },
  };
}

function lockProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function workspaceClaimActive(path: string): Promise<boolean> {
  try {
    const metadata = JSON.parse(await readFile(path, 'utf8')) as { pid?: unknown };
    if (typeof metadata.pid === 'number') return lockProcessAlive(metadata.pid);
  } catch {
    // Claims are published atomically. Treat an unreadable young claim as active;
    // after a short grace period it belongs to an interrupted acquisition.
  }
  try {
    const information = await stat(path);
    return Date.now() - information.mtimeMs <= 2_000;
  } catch {
    return false;
  }
}

async function acquireWorkspaceLock(path: string): Promise<string | false> {
  await mkdir(path, { recursive: true });
  const claimName = `claim-${process.pid}-${randomUUID()}.claim`;
  const claim = join(path, claimName);
  const temporary = `${claim}.tmp`;
  const content = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }) + '\n';
  await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 });
  await rename(temporary, claim);
  try {
    let activeOther = false;
    for (const entry of await readdir(path)) {
      if (entry === claimName || entry.endsWith('.tmp')) continue;
      const other = join(path, entry);
      if (await workspaceClaimActive(other)) {
        activeOther = true;
      } else {
        await rm(other, { force: true }).catch(() => undefined);
      }
    }
    if (activeOther) {
      await rm(claim, { force: true }).catch(() => undefined);
      return false;
    }
    return claim;
  } catch (error) {
    await rm(claim, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function releaseWorkspaceLock(path: string, claim: string): Promise<void> {
  await rm(claim, { force: true }).catch(() => undefined);
  await rmdir(path).catch(() => undefined);
}

async function removeEmptyParents(workspaceRoot: string, base: string) {
  let current = dirname(base);
  const root = resolve(workspaceRoot);
  while (resolve(current).startsWith(root) && resolve(current) !== root) {
    try {
      await rmdir(current);
    } catch {
      break;
    }
    current = join(current, '..');
  }
}

export async function runIsolatedBuild(
  input: IsolatedBuildInput,
  options: IsolatedBuildOptions = {},
): Promise<IsolatedBuildReport> {
  const { role } = validateIdentity(input);
  const paths = workspacePaths(input, role);
  const report = emptyReport(input, role, paths);
  const now = options.now?.() ?? new Date();
  const dockerBinary = options.dockerBinary ?? 'docker';
  const requireRootless = options.requireRootlessDaemon ?? envBoolean(process.env.PC_ERWIN_SANDBOX_REQUIRE_ROOTLESS);
  const effectiveDockerHost = options.dockerHost !== undefined ? options.dockerHost : process.env.DOCKER_HOST;
  const dockerEnv = dockerProcessEnv(options.dockerHost);
  let lockClaim: string | false = false;
  let environment: ProjectEnvironment | null = null;
  const cleanupRequested = input.cleanup === true;
  // Evidence must remain writable even when a sandbox fills its own filesystem.
  if (requireRootless) {
    paths.evidenceDirectory = join(paths.root, '.build-evidence', input.jiraKey, String(input.run), role);
    paths.lock = join(paths.root, '.build-locks', input.jiraKey, String(input.run), role);
  }
  const credentialSecrets: string[] = [];

  try {
    await mkdir(paths.base, { recursive: true });
    if (requireRootless) await mkdir(dirname(paths.lock), { recursive: true });
    lockClaim = await acquireWorkspaceLock(paths.lock);
    if (!lockClaim) {
      report.prerequisites.push(prerequisite(
        'workspace-busy',
        'Another build is already using this exact workspace.',
        'Wait for the active build to finish; concurrent work must use a different Run or role workspace.',
      ));
      await finalizeEvidence(report, paths.evidenceDirectory, null);
      return report;
    }

    let identity: SandboxIdentity;
    try {
      identity = resolveSandboxIdentity(options.sandboxIdentity);
    } catch (error) {
      report.prerequisites.push(prerequisite(
        'sandbox-identity-invalid',
        error instanceof Error ? error.message : String(error),
        'Configure a fixed non-root sandbox UID and GID (for example 1000:1000) before retrying.',
      ));
      await finalizeEvidence(report, paths.evidenceDirectory, null);
      return report;
    }

    let diskLimits: Required<SandboxDiskLimits>;
    let resourceLimits: Required<SandboxResourceLimits>;
    try {
      diskLimits = resolveDiskLimits(options.diskLimits);
      resourceLimits = resolveResourceLimits(options.resourceLimits);
    } catch (error) {
      report.prerequisites.push(prerequisite(
        'sandbox-limits-invalid',
        error instanceof Error ? error.message : String(error),
        'Configure valid sandbox disk and resource limits before retrying.',
      ));
      await finalizeEvidence(report, paths.evidenceDirectory, null);
      return report;
    }

    if (paths.base.includes(',') || paths.worktree.includes(',')) {
      report.prerequisites.push(prerequisite(
        'workspace-path-unsupported',
        'The workspace path must not contain a comma because Docker bind mounts use comma-separated options.',
        'Choose a workspace root without comma characters.',
      ));
      await finalizeEvidence(report, paths.evidenceDirectory, null);
      return report;
    }

    if (requireRootless) {
      const containerHasHostSocket = (await pathExists('/.dockerenv')) && (await pathExists('/var/run/docker.sock'));
      if (isHostDockerSocket(effectiveDockerHost) || containerHasHostSocket) {
        report.prerequisites.push(prerequisite(
          'host-docker-socket-forbidden',
          'Privileged host Docker socket access is forbidden when rootless build isolation is required.',
          'Remove /var/run/docker.sock from the worker and use the dedicated rootless VM local Unix socket.',
        ));
        await finalizeEvidence(report, paths.evidenceDirectory, null);
        return report;
      }
      if (effectiveDockerHost !== `unix://${localRootlessSocket}`) {
        report.prerequisites.push(prerequisite(
          'rootless-local-topology-required',
          'Remote or noncanonical Docker endpoints are not supported by the rootless native worker.',
          'Use the dedicated VM local socket at /run/erwin-rootless/docker.sock.',
        ));
        await finalizeEvidence(report, paths.evidenceDirectory, null);
        return report;
      }
    }

    const dockerCheck = await docker(
      dockerBinary,
      ['info', '--format', '{{.ServerVersion}}\n{{json .SecurityOptions}}'],
      15_000,
      dockerEnv,
    );
    if (dockerCheck.code !== 0 || dockerCheck.error) {
      report.prerequisites.push(prerequisite(
        'docker-unavailable',
        'Docker is unavailable, so the isolated sandbox cannot be verified.',
        'Install or start Docker and verify `docker info` before retrying; the build step remains blocked.',
      ));
      await finalizeEvidence(report, paths.evidenceDirectory, null);
      return report;
    }
    if (requireRootless && !daemonIsRootless(dockerCheck.stdout)) {
      report.prerequisites.push(prerequisite(
        'rootless-sandbox-required',
        'The configured Docker daemon is not running in rootless mode.',
        'Point DOCKER_HOST at a separate rootless build VM daemon (without host /var/run/docker.sock access) and retry.',
      ));
      await finalizeEvidence(report, paths.evidenceDirectory, null);
      return report;
    }

    if (requireRootless) {
      const cgroups = await docker(
        dockerBinary,
        ['info', '--format', '[{{json .CgroupVersion}},{{json .CgroupDriver}},{{json .MemoryLimit}},{{json .CPUCfsPeriod}},{{json .CPUCfsQuota}},{{json .PidsLimit}}]'],
        15_000,
        dockerEnv,
      );
      if (cgroups.code !== 0 || cgroups.error || !rootlessCgroupLimitsEnforced(cgroups.stdout)) {
        report.prerequisites.push(prerequisite(
          'rootless-resource-limits-unavailable',
          'The rootless Docker daemon cannot verify enforcement of the CPU, memory and process-count resource limits.',
          'Use cgroup v2 with the systemd cgroup driver and delegate the cpu, memory and pids controllers to the rootless daemon; verify Docker reports CPU quota/period, memory and PID limit support before retrying.',
        ));
        await finalizeEvidence(report, paths.evidenceDirectory, null);
        return report;
      }
    }

    if (requireRootless) {
      try {
        await verifyLocalRootlessWorker(dockerBinary, effectiveDockerHost, identity, resolve(input.repositoryPath), paths.root, dockerEnv);
      } catch {
        report.prerequisites.push(prerequisite(
          'rootless-local-topology-required',
          'The worker cannot verify its co-located rootless daemon, matching UID/GID and same-path mounts.',
          'Run the native Compose worker on the dedicated rootless VM using its local rootless Unix socket and matching bind paths.',
        ));
        await finalizeEvidence(report, paths.evidenceDirectory, null);
        return report;
      }
      try {
        await verifyBoundedWorkspaceFilesystem(paths.base, diskLimits.workspaceBytes);
      } catch (error) {
        report.prerequisites.push(prerequisite(
          'rootless-hard-workspace-quota-unavailable',
          error instanceof Error ? error.message : String(error),
          'Provision the exclusive bounded ext4 workspace filesystem before running this build; see docs/isolated-build.md.',
        ));
        await finalizeEvidence(report, paths.evidenceDirectory, null);
        return report;
      }
    }
    let worktree: { reused: boolean; head: string; git: WorktreeGitMetadata };
    try {
      if (requireRootless && await pathExists(paths.worktree)
        && (await realpath(paths.worktree) !== paths.worktree || (await stat(paths.worktree)).dev !== (await stat(paths.base)).dev)) {
        throw new Error('The existing worktree does not reside on its dedicated workspace filesystem.');
      }
      worktree = await ensureWorktree(resolve(input.repositoryPath), paths.worktree, input.ref ?? 'HEAD', paths.gitMetadata);
      if (requireRootless && (await realpath(paths.worktree) !== paths.worktree || (await stat(paths.worktree)).dev !== (await stat(paths.base)).dev)) {
        throw new Error('The prepared worktree does not reside on its dedicated workspace filesystem.');
      }
    } catch (error) {
      const mismatch = error instanceof WorkspaceRefMismatchError;
      report.prerequisites.push(prerequisite(
        mismatch ? 'workspace-ref-mismatch' : 'worktree-preparation-failed',
        error instanceof Error ? error.message : String(error),
        mismatch
          ? 'Use a new Run or explicitly clean the workspace before building a different revision; existing work is never overwritten implicitly.'
          : 'Repair or remove the damaged workspace, then retry; existing work is never overwritten implicitly.',
      ));
      await finalizeEvidence(report, paths.evidenceDirectory, null);
      return report;
    }
    try {
      await options.artifactRegistrar?.({
        run: { jiraKey: input.jiraKey, run: input.run },
        artifactType: 'worktree',
        artifactKey: paths.worktree,
        detail: { role, head: worktree.head, reused: worktree.reused },
      });
    } catch (error) {
      report.prerequisites.push(prerequisite(
        'artifact-registration-failed',
        error instanceof Error ? error.message : String(error),
        'Restore the artifact registry and retry; the workspace will be reused without being overwritten.',
      ));
      await finalizeEvidence(report, paths.evidenceDirectory, null);
      return report;
    }
    report.workspace.reused = worktree.reused;
    report.workspace.head = worktree.head;

    let environmentPath: string;
    try {
      environmentPath = await environmentFilePath(paths.worktree, input.environmentFile ?? 'environment.yaml');
      environment = validateProjectEnvironment(parseEnvironmentYaml(await readFile(environmentPath, 'utf8')));
    } catch (error) {
      report.prerequisites.push(prerequisite(
        'environment-config-invalid',
        error instanceof Error ? error.message : String(error),
        'Add or repair environment.yaml with initialize, maintenance and knowledge.build instructions, then retry.',
      ));
      await finalizeEvidence(report, paths.evidenceDirectory, null);
      return report;
    }
    report.environment.image = environment.image;

    const imageCheck = await docker(dockerBinary, ['image', 'inspect', environment.image], 15_000, dockerEnv);
    if (imageCheck.code !== 0) {
      report.prerequisites.push(prerequisite(
        'sandbox-image-unavailable',
        `The sandbox image ${environment.image} is not present locally.`,
        `Pull or build ${environment.image} on the host before retrying; PC Erwin does not bypass the network policy to fetch it implicitly.`,
      ));
      await finalizeEvidence(report, paths.evidenceDirectory, environment);
      return report;
    }

    let imageIdentity: string;
    try { imageIdentity = sandboxImageIdentity(imageCheck.stdout); }
    catch {
      report.prerequisites.push(prerequisite('workspace-protection-denied',
        'The sandbox image metadata could not establish the readonly mount boundary.',
        'Use a locally installed, identifiable image without implicit writable volumes.'));
      emitTelemetry('lead.role.rejected', { role, roleReason: 'tool-denied', outcome: 'rejected' });
      await finalizeEvidence(report, paths.evidenceDirectory, null);
      return report;
    }
    let initialized = false;
    try {
      const state = JSON.parse(await readFile(paths.state, 'utf8')) as { initialized?: boolean; initializeHash?: string };
      initialized = worktree.reused && state.initialized === true && state.initializeHash === initializeHash(environment, imageIdentity);
    } catch {
      initialized = false;
    }
    const commands: { phase: StepEvidence['phase']; command: EnvironmentCommand }[] = [
      ...(initialized ? [] : environment.initialize.map((command) => ({ phase: 'initialize' as const, command }))),
      ...environment.maintenance.map((command) => ({ phase: 'maintenance' as const, command })),
      { phase: 'build' as const, command: environment.build },
    ];
    report.environment.initialize = environment.initialize.length === 0 ? 'not-run' : initialized ? 'reused' : 'run';
    report.environment.maintenance = environment.maintenance.length ? 'run' : 'not-run';

    const protectionDenied = async (phase: StepEvidence['phase'] | null) => {
      report.status = 'blocked';
      report.prerequisites.push(prerequisite(
        'workspace-protection-denied',
        'The workspace protection policy denied an operation.',
        'Inspect the isolated workspace and approved command policy. Do not retry a changed protected workspace implicitly.',
      ));
      if (phase) report.failure = { step: phase, exitCode: null, detail: 'Workspace protection policy denied the operation.' };
      emitTelemetry('lead.role.rejected', { role, roleReason: 'tool-denied', outcome: 'rejected' });
      // Never persist the rejected arguments, paths, or process output as
      // denial evidence. In particular do not serialize environment.yaml.
      await finalizeEvidence(report, paths.evidenceDirectory, null);
    };
    for (const { command } of commands) {
      if (!workspaceCommandAllowed(command.run, [...Object.keys(command.env), ...command.credentials.map(request => request.env)])) {
        await protectionDenied(null);
        return report;
      }
      if (!executableAllowed(command, role)) {
        report.prerequisites.push(prerequisite(
          'command-denied',
          `The ${role} role may not execute ${command.run[0]} for ${command.name}.`,
          'Remove the command, use an approved executable, or update the role permission policy through human review.',
        ));
        await finalizeEvidence(report, paths.evidenceDirectory, environment);
        return report;
      }
    }

    try {
      await prepareWorkspaceScratch(paths.base, paths.scratch);
      const configPath = relative(await realpath(paths.worktree), environmentPath).split(sep).join('/');
      for (const { command } of commands) {
        if (command.writeFiles.includes(configPath)) throw new WorkspaceProtectionError();
        if (rolePolicies[role].writeWorkspace) await prepareWorkspaceWriteFiles(paths.worktree, command.writeFiles, false);
      }
    } catch {
      await protectionDenied(null);
      return report;
    }

    // Host-owned sibling state is outside the container's writable mount.
    // A rejected durable modification cannot become the baseline on retry.
    let protectedSeal: Awaited<ReturnType<typeof captureProtectedWorkspace>>;
    try {
      protectedSeal = await captureProtectedWorkspace(paths.worktree);
      const protectionFile = await lstat(paths.protectionState).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (worktree.reused && protectionFile) {
        if (!protectionFile.isFile() || protectionFile.nlink !== 1) throw new WorkspaceProtectionError();
        const prior = JSON.parse(await readFile(paths.protectionState, 'utf8')) as { version?: number; digest?: string };
        // A trusted red->green checkpoint can advance HEAD without changing
        // protected state. Only the protected state digest is authoritative.
        if (prior.version !== 1 || prior.digest !== protectedSeal.digest) throw new WorkspaceProtectionError();
      } else {
        await writeJsonAtomic(paths.protectionState, { version: 1, digest: protectedSeal.digest });
      }
    } catch {
      await protectionDenied(null);
      return report;
    }

    for (const [commandIndex, { phase, command }] of commands.entries()) {
      const credentialResult = await refreshCredentials(command, options, options.now?.() ?? new Date(), input.credentialScope);
      if (credentialResult.problem) {
        report.prerequisites.push(credentialResult.problem);
        await finalizeEvidence(report, paths.evidenceDirectory, environment);
        return report;
      }
      credentialSecrets.push(...credentialResult.secrets);
      const mergedCredentials: Record<string, string> = {};
      for (const request of command.credentials) {
        Object.assign(mergedCredentials, credentialResult.credentials.get(credentialKey(request)) ?? {});
      }
      let writableFiles: string[];
      try {
        writableFiles = rolePolicies[role].writeWorkspace
          ? await prepareWorkspaceWriteFiles(paths.worktree, command.writeFiles, true) : [];
      } catch {
        await protectionDenied(phase);
        return report;
      }
      let stepResult: SandboxedStepResult;
      try {
        stepResult = await runSandboxedCommand(
          dockerBinary, environment.image, imageIdentity, paths.worktree, role, phase, command,
          mergedCredentials, credentialSecrets, `${input.jiraKey}/${input.run}/${role}`, worktree.git, writableFiles, paths.scratch,
          identity, diskLimits, resourceLimits, dockerEnv,
        );
      } catch (error) {
        report.status = 'blocked';
        report.prerequisites.push(prerequisite(
          'sandbox-isolation-failed',
          error instanceof Error ? error.message : String(error),
          'Repair Docker sandbox networking and retry; the build was blocked rather than run outside isolation.',
        ));
        report.failure = { step: phase, exitCode: null, detail: 'Sandbox isolation could not be established.' };
        await finalizeEvidence(report, paths.evidenceDirectory, environment);
        return report;
      }
      const { step, diskLimitExceeded, workspaceBytes, diskScanFailure } = stepResult;
      let protectedStateChanged = false;
      try {
        const after = await captureProtectedWorkspace(paths.worktree);
        protectedStateChanged = after.digest !== protectedSeal.digest;
      } catch {
        // Quota scan failure already blocks further execution. Otherwise an
        // unreadable protection scan is itself fail-closed.
        protectedStateChanged = !diskScanFailure;
      }
      const output = step.stdout + '\n' + step.stderr;
      const reportedReadonlyFailure = step.status === 'failed' && (/EROFS|read-only file system/i.test(output)
        || (/EACCES|EPERM|permission denied/i.test(output)
          && [...protectedSeal.mounts, '/pc-erwin-git', '/workspace/.git'].some(path => output.includes(path))));
      if (protectedStateChanged || reportedReadonlyFailure) {
        // Quarantine changed state with the original host seal. Keep only
        // a redacted record of the executed command's failure.
        report.steps.push({ ...step, command: [], name: 'protected-operation', stdout: '', stderr: '', status: 'failed' });
        await protectionDenied(phase);
        return report;
      }
      report.steps.push(step);
      if (diskScanFailure) {
        // The command already ran. Keep its redacted output and exit status
        // but fail closed before any further workspace mutations.
        report.status = 'blocked';
        report.prerequisites.push(prerequisite(
          'sandbox-isolation-failed',
          diskScanFailure,
          'Repair workspace quota scan access or storage errors before retrying; the build was blocked.',
        ));
        report.failure = { step: phase, exitCode: step.exitCode, detail: diskScanFailure };
        await finalizeEvidence(report, paths.evidenceDirectory, environment);
        return report;
      }
      if (step.status !== 'succeeded') {
        const output = `${step.stdout}\n${step.stderr}`;
        if (diskLimitExceeded) {
          report.prerequisites.push(prerequisite(
            'disk-limit-exceeded',
            `${command.name} exceeded the sandbox disk limit (workspace ${workspaceBytes} bytes, limit ${diskLimits.workspaceBytes} bytes, max file ${diskLimits.maxFileBytes} bytes).`,
            'Reduce build output size or adjust the operator sandbox disk limits, then retry.',
          ));
        } else {
          const found = parseBuildPrerequisites(output);
          report.prerequisites.push(...(found.length ? found : [prerequisite(
            `${phase}-failed`,
            `${command.name} exited ${step.exitCode ?? 'without an exit code'}${step.timedOut ? ' after timing out' : ''}.`,
            'Inspect the recorded build evidence, fix the project prerequisite or build failure, then retry in the same workspace.',
          )]));
        }
        report.status = 'failed';
        report.failure = {
          step: phase,
          exitCode: step.exitCode,
          detail: diskLimitExceeded
            ? `Sandbox disk limit exceeded (${workspaceBytes} / ${diskLimits.workspaceBytes} bytes).`
            : redact(`${step.stdout}\n${step.stderr}`.split('\n').filter(Boolean).slice(-3).join('\n'), credentialSecrets),
        };
        await finalizeEvidence(report, paths.evidenceDirectory, environment);
        return report;
      }
      if (phase === 'initialize' && !commands.slice(commandIndex + 1).some((later) => later.phase === 'initialize')) {
        try {
          await writeJsonAtomic(paths.state, {
            version: 1,
            initialized: true,
            initializedAt: now.toISOString(),
            image: environment.image,
            initializeHash: initializeHash(environment, imageIdentity),
            repositoryPath: resolve(input.repositoryPath),
          });
        } catch (error) {
          report.status = 'blocked';
          report.prerequisites.push(prerequisite(
            'workspace-state-write-failed',
            error instanceof Error ? error.message : String(error),
            'Repair workspace storage permissions, then retry; initialization state is required for safe reuse.',
          ));
          await finalizeEvidence(report, paths.evidenceDirectory, environment);
          return report;
        }
      }
    }

    report.status = 'succeeded';
    await finalizeEvidence(report, paths.evidenceDirectory, environment);
  } finally {
    if (cleanupRequested && report.status !== 'blocked') {
      const cleanupErrors: string[] = [];
      let worktreeExitCode: number | null = null;
      const removed = await git(resolve(input.repositoryPath), ['worktree', 'remove', '--force', paths.worktree]);
      if (removed.code !== 0) {
        worktreeExitCode = removed.code;
        cleanupErrors.push(removed.stderr.trim() || removed.stdout.trim() || 'git worktree remove failed.');
      }
      for (const target of [paths.gitMetadata, paths.state, paths.protectionState, paths.scratch]) {
        try {
          await rm(target, { recursive: true, force: true });
        } catch (error) {
          cleanupErrors.push(error instanceof Error ? error.message : String(error));
        }
      }
      if (cleanupErrors.length === 0) {
        if (lockClaim && !requireRootless) {
          await releaseWorkspaceLock(paths.lock, lockClaim);
          lockClaim = false;
        }
        try {
          if (requireRootless) {
            // The dedicated filesystem is operator-owned and remains mounted.
            // Never remove its mountpoint or unmount/reallocate it ourselves.
            const remaining = (await readdir(paths.base)).filter((entry) => entry !== 'lost+found');
            if (remaining.length) throw new Error('The bounded workspace filesystem still contains unexpected entries.');
            await rm(paths.evidenceDirectory, { recursive: true, force: true });
          } else {
            await rm(paths.base, { recursive: true, force: true });
            await removeEmptyParents(paths.root, paths.base);
          }
        } catch (error) {
          cleanupErrors.push(error instanceof Error ? error.message : String(error));
        }
      }
      if (cleanupErrors.length === 0) {
        report.workspace.removed = true;
        report.cleanup = { requested: true, status: 'succeeded', error: null };
      } else {
        const errorDetail = redact(cleanupErrors.join('; '), credentialSecrets);
        report.workspace.removed = false;
        report.cleanup = { requested: true, status: 'failed', error: errorDetail };
        report.status = 'failed';
        report.prerequisites.push(prerequisite(
          'cleanup-failed',
          errorDetail,
          'Inspect the retained build evidence and remove any remaining workspace files manually before retrying.',
        ));
        report.failure = report.failure
          ? { step: 'cleanup', exitCode: worktreeExitCode, detail: `${report.failure.detail}\ncleanup: ${errorDetail}` }
          : { step: 'cleanup', exitCode: worktreeExitCode, detail: errorDetail };
        await finalizeEvidence(report, paths.evidenceDirectory, environment, report.evidence.path || undefined).catch(() => undefined);
      }
    }
    if (lockClaim) await releaseWorkspaceLock(paths.lock, lockClaim);
  }
  return report;
}
