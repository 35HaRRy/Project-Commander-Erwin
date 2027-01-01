import type { CapacityAccountBinding } from './provider-capacity-runtime.js';
import { rejectNativePermission, type ToolPermissionPolicy } from './tool-permissions';
import { getRoleContract, validateRoleLaunch, validateRoleInput, roleClientCapabilities, roleSessionMetadata, RoleSessionGuard, type RoleContractVersion } from './role-contract.js';
import { emitTelemetry } from './telemetry.js';
import { assertUnlinkedWorkspaceParent, protectedWorkspacePath } from './workspace-protection';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { AcpClient, AcpRpcError } from './acp-client.js';
import { ensureAcpModelSelection } from './acp-model-selection.js';
import { assertWorkerCannotWriteSharedMemory } from './shared-memory-guard.js';

export class ImplementerCancelledError extends Error {
  constructor() {
    super('Claude Code implementer cancelled before finishing the implementation.');
    this.name = 'ImplementerCancelledError';
  }
}

export function throwIfImplementerCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ImplementerCancelledError();
}

export interface ImplementerPrompt {
  phase: 'red' | 'green';
  text: string;
}

export interface ModelUsageUpdate {
  usedTokens: number | null;
  contextTokens: number | null;
  costUsd: number | null;
  currency: string | null;
}

export interface ImplementerPhaseResult {
  sessionId?: string;
  phase: 'red' | 'green';
  responseText: string;
  stopReason: string | null;
  usageUpdates: ModelUsageUpdate[];
}

export interface ClaudeCodeImplementerOptions {
  command: string;
  args?: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  writeScope: string[];
  prompts: ImplementerPrompt[];
  model?: string;
  costModel?: string;
  costBillingMode?: 'subscription' | 'api';
  capacityAccount?: CapacityAccountBinding;
  modelConfigId?: string;
  modelSelectionMode?: 'exact' | 'family';
  afterPrompt?: (phase: ImplementerPhaseResult) => Promise<void> | void;
  timeoutMs?: number;
  cancellationSignal?: AbortSignal;
  /** Rechecks Project policy, account and billing immediately before each prompt. */
  authorize?: () => Promise<void>;
  roleContractVersion?: RoleContractVersion;
  toolPermissionPolicy?: ToolPermissionPolicy;
  reservedCostMicros?: number;
}

export interface ClaudeCodeImplementerResult {
  sessionId: string;
  phases: ImplementerPhaseResult[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textFromContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(textFromContent).join('');
  if (!isObject(value)) return '';
  if (value.type === 'text' && typeof value.text === 'string') return value.text;
  return '';
}

function normalizeProjectPath(value: string, field: string): string {
  if (!value.trim() || value.length > 500 || value.includes('\0')) {
    throw new Error(`${field} must be a nonempty project-relative path of at most 500 characters.`);
  }
  const path = value.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (path.startsWith('/') || /^[A-Za-z]:\//.test(path) || path.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`${field} must be a project-relative path inside the repository.`);
  }
  if (path === '.git' || path.startsWith('.git/')) {
    throw new Error(`${field} must not modify git metadata.`);
  }
  return path;
}

function insidePath(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function requestPath(params: unknown, sessionId: string): string {
  if (!sessionId || !isObject(params) || params.sessionId !== sessionId || typeof params.path !== 'string'
    || !isAbsolute(params.path) || params.path.includes('\0')) {
    throw new AcpRpcError(-32602, 'An implementer filesystem request needs the session id and an absolute path.');
  }
  return params.path;
}

function lineWindow(content: string, params: Record<string, unknown>): string {
  const line = params.line === undefined || params.line === null ? 1 : params.line;
  const limit = params.limit === undefined || params.limit === null ? undefined : params.limit;
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 1
    || (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 10_000))) {
    throw new AcpRpcError(-32602, 'An implementer file read needs a positive line and optional positive limit.');
  }
  if (line === 1 && limit === undefined) return content;
  const lines = content.split('\n');
  return lines.slice(line - 1, limit === undefined ? undefined : line - 1 + limit).join('\n');
}

function scopedWritePaths(paths: readonly string[]): Set<string> {
  const normalized = paths.map((path) => normalizeProjectPath(path, 'Implementer write path'));
  assertWorkerCannotWriteSharedMemory(normalized, 'implementer');
  return new Set(normalized);
}

async function writeScopedImplementationFile(cwd: string, rel: string, content: string, allowed: ReadonlySet<string>): Promise<void> {
  const root = await realpath(cwd);
  assertWorkerCannotWriteSharedMemory([rel], 'implementer');
  if (protectedWorkspacePath(rel)) throw new Error('workspace-protection-denied');
  if (!allowed.has(rel)) throw new Error(`${rel} is outside the Implementer write scope.`);
  const path = resolve(cwd, rel);
  const parent = dirname(path);
  await assertUnlinkedWorkspaceParent(root, rel);
  await mkdir(parent, { recursive: true });
  const realParent = await realpath(parent);
  if (!insidePath(root, realParent)) throw new Error('The Implementer write parent escapes the project workspace.');
  if (realParent !== resolve(root, dirname(rel))) throw new Error('The Implementer write path must not use linked directories.');
  const existing = await lstat(path).catch(() => null);
  if (existing?.isSymbolicLink() || (existing?.nlink ?? 0) > 1) {
    throw new Error('The Implementer write target must not be a link.');
  }
  await writeFile(path, content, 'utf8');
}

function implementerFileSystemHandlers(cwd: string, writeScope: readonly string[], currentSessionId: () => string) {
  const allowed = scopedWritePaths(writeScope);
  return {
    async 'fs/read_text_file'(params: unknown) {
      const root = await realpath(cwd);
      const requested = requestPath(params, currentSessionId());
      const path = await realpath(requested).catch(() => {
        throw new AcpRpcError(-32000, 'The Implementer file does not exist or cannot be read.');
      });
      if (!insidePath(root, path)) throw new AcpRpcError(-32000, 'The Implementer file read is outside the project workspace.');
      const content = await readFile(path, 'utf8');
      if (content.length > 1_000_000) throw new AcpRpcError(-32000, 'The Implementer file read is too large.');
      return { content: lineWindow(content, isObject(params) ? params : {}) };
    },
    async 'fs/write_text_file'(params: unknown) {
      const requested = requestPath(params, currentSessionId());
      if (!isObject(params) || typeof params.content !== 'string' || params.content.length > 200_000) {
        throw new AcpRpcError(-32602, 'An implementer file write needs text content of at most 200000 characters.');
      }
      const rel = relative(resolve(cwd), resolve(requested)).split(sep).join('/');
      try {
        await writeScopedImplementationFile(cwd, rel, params.content, allowed);
      } catch (error) {
        throw new AcpRpcError(-32000, error instanceof Error ? error.message : String(error));
      }
      return {};
    },
  };
}

function usageUpdate(value: unknown): ModelUsageUpdate | null {
  if (!isObject(value)) return null;
  const cost = isObject(value.cost) ? value.cost : {};
  const used = typeof value.used === 'number' && Number.isFinite(value.used) ? value.used : null;
  const size = typeof value.size === 'number' && Number.isFinite(value.size) ? value.size : null;
  const amount = typeof cost.amount === 'number' && Number.isFinite(cost.amount) ? cost.amount : null;
  const currency = typeof cost.currency === 'string' && /^[A-Z]{3}$/.test(cost.currency) ? cost.currency : null;
  if (used === null && size === null && amount === null) return null;
  return { usedTokens: used, contextTokens: size, costUsd: amount, currency };
}

export async function runClaudeCodeImplementer(options: ClaudeCodeImplementerOptions): Promise<ClaudeCodeImplementerResult> {
  throwIfImplementerCancelled(options.cancellationSignal);
  const definition = getRoleContract('implementer', options.roleContractVersion);
  const provider = options.modelSelectionMode === 'exact' ? 'codex' : 'claude-code';
  validateRoleInput(definition, options);
  validateRoleLaunch(definition, { provider, model: options.model, promptCount: options.prompts.length, reservedCostMicros: options.reservedCostMicros });
  // Normalize and validate the write scope before launching the process.
  scopedWritePaths(options.writeScope);
  await options.authorize?.();
  throwIfImplementerCancelled(options.cancellationSignal);
  const roleGuard = new RoleSessionGuard(definition, options.reservedCostMicros);
  emitTelemetry('lead.role.validated', { role: definition.role, roleVersion: definition.version, outcome: 'success' });
  let sessionId = '';
  let closeSupported = false;
  const phaseResults: ImplementerPhaseResult[] = [];
  const client = await AcpClient.start({
    roleGuard,
    model: options.costModel ?? options.model,
    costBillingMode: options.costBillingMode,
    capacityAccount: options.capacityAccount,
    telemetryRole: 'implementer',
    telemetryProvider: options.modelSelectionMode === 'exact' ? 'codex' : 'claude-code',
    command: options.command,
    args: options.args ?? [],
    cwd: options.cwd,
    env: options.env,
    onNotification: (method, params) => {
      if (method !== 'session/update' || !isObject(params) || !isObject(params.update)) return;
      const current = phaseResults[phaseResults.length - 1];
      if (!current) return;
      if (params.update.sessionUpdate === 'agent_message_chunk') {
        current.responseText += textFromContent(params.update.content);
      } else if (params.update.sessionUpdate === 'usage_update') {
        const usage = usageUpdate(params.update);
        if (usage) current.usageUpdates.push(usage);
      }
    },
    permissionHandler: rejectNativePermission,
    toolPermissionPolicy: options.toolPermissionPolicy,
    toolWriteInScope: (path) => scopedWritePaths(options.writeScope).has(path),
    toolAuthorize: options.authorize,
    requestHandlers: implementerFileSystemHandlers(options.cwd, options.writeScope, () => sessionId),
  });
  const cancellation = new ImplementerCancelledError();
  const abortImplementer = () => client.cancelPending(cancellation);
  options.cancellationSignal?.addEventListener('abort', abortImplementer, { once: true });
  try {
    // Startup awaits the isolated runtime, so the signal may already be aborted.
    // Check inside finally-protected scope before sending any RPC.
    throwIfImplementerCancelled(options.cancellationSignal);
    const initialized = await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: roleClientCapabilities(definition),
      clientInfo: { name: 'pc-erwin', title: 'Project Commander Erwin', version: '0.1.0' },
    }, options.timeoutMs ?? 60_000);
    const capabilities = isObject(initialized) && isObject(initialized.agentCapabilities) ? initialized.agentCapabilities : {};
    closeSupported = isObject(capabilities.sessionCapabilities) && capabilities.sessionCapabilities.close !== undefined;
    const initialModelSelectionSupported = isObject(capabilities.sessionCapabilities) && isObject(capabilities.sessionCapabilities.options);
    const modelConfigId = options.modelConfigId ?? 'model';
    const created = await client.request('session/new', {
      cwd: options.cwd,
      mcpServers: [],
      _meta: roleSessionMetadata(definition, provider),
      ...(options.model && initialModelSelectionSupported
        ? { configOptions: [{ configId: modelConfigId, value: options.model }] }
        : {}),
    }, options.timeoutMs ?? 60_000);
    if (!isObject(created) || typeof created.sessionId !== 'string' || !created.sessionId) {
      throw new Error('Claude Code implementer did not return an ACP session id.');
    }
    sessionId = created.sessionId;
    await ensureAcpModelSelection(client, created, {
      sessionId,
      model: options.model,
      modelConfigId,
      modelSelectionMode: options.modelSelectionMode,
      role: 'implementer',
      timeoutMs: options.timeoutMs,
    });
    for (const prompt of options.prompts) {
      throwIfImplementerCancelled(options.cancellationSignal);
      const phase: ImplementerPhaseResult = {
        phase: prompt.phase,
        responseText: '',
        stopReason: null,
        usageUpdates: [],
      };
      phaseResults.push(phase);
      phase.sessionId = sessionId;
      await options.authorize?.();
      throwIfImplementerCancelled(options.cancellationSignal);
      const result = await client.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: prompt.text }],
      }, options.timeoutMs ?? 240_000);
      phase.stopReason = isObject(result) && typeof result.stopReason === 'string' ? result.stopReason : null;
      throwIfImplementerCancelled(options.cancellationSignal);
      await options.afterPrompt?.(phase);
      throwIfImplementerCancelled(options.cancellationSignal);
    }
    return { sessionId, phases: phaseResults };
  } catch (error) {
    if (options.cancellationSignal?.aborted || error instanceof ImplementerCancelledError) throw cancellation;
    if (error instanceof AcpRpcError) {
      throw new Error(`Claude Code implementer ACP request failed (${error.code}): provider details omitted.`);
    }
    throw error;
  } finally {
    options.cancellationSignal?.removeEventListener('abort', abortImplementer);
    if (sessionId && closeSupported) {
      await client.request('session/close', { sessionId }, 5_000).catch(() => undefined);
    }
    await client.shutdown().catch(() => undefined);
  }
}
