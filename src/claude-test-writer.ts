import type { CapacityAccountBinding } from './provider-capacity-runtime.js';
import { rejectNativePermission, type ToolPermissionPolicy } from './tool-permissions';
import { advertisedAcpFamilyModel, ensureAcpModelSelection } from './acp-model-selection.js';
import { getRoleContract, validateRoleLaunch, validateRoleInput, roleClientCapabilities, roleSessionMetadata, RoleSessionGuard, type RoleContractVersion } from './role-contract.js';
import { emitTelemetry } from './telemetry.js';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { AcpClient, AcpRpcError } from './acp-client.js';
import {
  catalogFromWrites,
  validateAcceptanceTestPath,
  type AcceptanceTestCatalog,
  type AcceptanceTestWrite,
} from './test-writer';

export class TestWriterCancelledError extends Error {
  constructor() {
    super('Claude Code Test writer cancelled before producing acceptance tests.');
    this.name = 'TestWriterCancelledError';
  }
}

export function throwIfTestWriterCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new TestWriterCancelledError();
}

export interface ClaudeCodeTestWriterOptions {
  command: string;
  args?: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  capacityAccount?: CapacityAccountBinding;
  costBillingMode?: 'subscription' | 'api';
  jiraKey: string;
  prompt: string;
  timeoutMs?: number;
  cancellationSignal?: AbortSignal;
  /** Rechecks Project policy, account and billing immediately before each prompt. */
  authorize?: () => Promise<void>;
  roleContractVersion?: RoleContractVersion;
  toolPermissionPolicy?: ToolPermissionPolicy;
  reservedCostMicros?: number;
}

export interface ClaudeCodeTestWriterResult {
  writes: AcceptanceTestWrite[];
  catalog: AcceptanceTestCatalog;
  sessionId: string;
  stopReason: string | null;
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

function parseTestWriterJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
    throw new Error('Claude Code Test writer did not return a JSON object.');
  }
}

function insidePath(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function requestPath(params: unknown, sessionId: string): string {
  if (!sessionId || !isObject(params) || params.sessionId !== sessionId || typeof params.path !== 'string'
    || !isAbsolute(params.path) || params.path.includes('\0')) {
    throw new AcpRpcError(-32602, 'A Test writer filesystem request needs the session id and an absolute path.');
  }
  return params.path;
}

function lineWindow(content: string, params: Record<string, unknown>): string {
  const line = params.line === undefined || params.line === null ? 1 : params.line;
  const limit = params.limit === undefined || params.limit === null ? undefined : params.limit;
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 1
    || (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 10_000))) {
    throw new AcpRpcError(-32602, 'A Test writer file read needs a positive line and optional positive limit.');
  }
  if (line === 1 && limit === undefined) return content;
  const lines = content.split('\n');
  return lines.slice(line - 1, limit === undefined ? undefined : line - 1 + limit).join('\n');
}

function testWriterFileSystemHandlers(cwd: string, jiraKey: string, currentSessionId: () => string) {
  const stagedWrites = new Map<string, string>();
  return {
    stagedWrites,
    handlers: {
      async 'fs/read_text_file'(params: unknown) {
        const root = await realpath(cwd);
        const requested = requestPath(params, currentSessionId());
        const lexicalRel = relative(resolve(cwd), resolve(requested)).split(sep).join('/');
        const staged = stagedWrites.get(lexicalRel);
        if (staged !== undefined) return { content: lineWindow(staged, isObject(params) ? params : {}) };
        const path = await realpath(requested).catch(() => {
          throw new AcpRpcError(-32000, 'The Test writer file does not exist or cannot be read.');
        });
        if (!insidePath(root, path)) throw new AcpRpcError(-32000, 'The Test writer file read is outside the project workspace.');
        const content = await readFile(path, 'utf8');
        if (content.length > 1_000_000) throw new AcpRpcError(-32000, 'The Test writer file read is too large.');
        return { content: lineWindow(content, isObject(params) ? params : {}) };
      },
      async 'fs/write_text_file'(params: unknown) {
        const requested = requestPath(params, currentSessionId());
        if (!isObject(params) || typeof params.content !== 'string' || params.content.length > 100_000) {
          throw new AcpRpcError(-32602, 'A Test writer file write needs text content of at most 100000 characters.');
        }
        const rel = relative(resolve(cwd), resolve(requested)).split(sep).join('/');
        try {
          validateAcceptanceTestPath(jiraKey, rel);
        } catch (error) {
          throw new AcpRpcError(-32000, error instanceof Error ? error.message : String(error));
        }
        stagedWrites.set(rel, params.content);
        return {};
      },
    },
  };
}

export async function runClaudeCodeTestWriter(options: ClaudeCodeTestWriterOptions): Promise<ClaudeCodeTestWriterResult> {
  throwIfTestWriterCancelled(options.cancellationSignal);
  const definition = getRoleContract('test-writer', options.roleContractVersion);
  const provider = 'claude-code';
  validateRoleInput(definition, options);
  const configuredModel = definition.model.configuredModel!;
  validateRoleLaunch(definition, { provider, model: configuredModel, tier: 'mid', promptCount: 1, reservedCostMicros: options.reservedCostMicros });
  await options.authorize?.();
  throwIfTestWriterCancelled(options.cancellationSignal);
  const roleGuard = new RoleSessionGuard(definition, options.reservedCostMicros);
  emitTelemetry('lead.role.validated', { role: definition.role, roleVersion: definition.version, outcome: 'success' });
  let responseText = '';
  let sessionId = '';
  let closeSupported = false;
  const filesystem = testWriterFileSystemHandlers(options.cwd, options.jiraKey, () => sessionId);
  const client = await AcpClient.start({
    roleGuard,
    model: configuredModel,
    capacityAccount: options.capacityAccount,
    costBillingMode: options.costBillingMode,
    telemetryRole: 'test-writer',
    telemetryProvider: 'claude-code',
    command: options.command,
    args: options.args ?? [],
    cwd: options.cwd,
    env: options.env,
    onNotification: (method, params) => {
      if (method !== 'session/update' || !isObject(params) || !isObject(params.update)) return;
      if (params.update.sessionUpdate === 'agent_message_chunk') {
        responseText += textFromContent(params.update.content);
      }
    },
    permissionHandler: rejectNativePermission,
    toolPermissionPolicy: options.toolPermissionPolicy,
    toolWriteInScope: (path) => { validateAcceptanceTestPath(options.jiraKey, path); return true; },
    toolAuthorize: options.authorize,
    requestHandlers: filesystem.handlers,
  });
  const cancellation = new TestWriterCancelledError();
  const abortWriter = () => client.cancelPending(cancellation);
  options.cancellationSignal?.addEventListener('abort', abortWriter, { once: true });
  try {
    // Startup awaits the isolated runtime, so the signal may already be aborted.
    // Check inside finally-protected scope before sending any RPC.
    throwIfTestWriterCancelled(options.cancellationSignal);
    const initialized = await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: roleClientCapabilities(definition),
      clientInfo: { name: 'pc-erwin', title: 'Project Commander Erwin', version: '0.1.0' },
    }, options.timeoutMs ?? 60_000);
    const capabilities = isObject(initialized) && isObject(initialized.agentCapabilities) ? initialized.agentCapabilities : {};
    closeSupported = isObject(capabilities.sessionCapabilities) && capabilities.sessionCapabilities.close !== undefined;
    const created = await client.request('session/new', { cwd: options.cwd, mcpServers: [], _meta: roleSessionMetadata(definition, provider) }, options.timeoutMs ?? 60_000);
    if (!isObject(created) || typeof created.sessionId !== 'string' || !created.sessionId) {
      throw new Error('Claude Code Test writer did not return an ACP session id.');
    }
    sessionId = created.sessionId;
    const model = advertisedAcpFamilyModel(created, configuredModel);
    if (!model) throw new Error('The configured Test writer adapter does not advertise the required Sonnet model.');
    await ensureAcpModelSelection(client, created, { sessionId, model, modelSelectionMode: 'exact', role: 'test-writer', timeoutMs: options.timeoutMs });
    await options.authorize?.();
    throwIfTestWriterCancelled(options.cancellationSignal);
    const prompt = await client.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: options.prompt }],
    }, options.timeoutMs ?? 120_000);
    throwIfTestWriterCancelled(options.cancellationSignal);
    const writes = [...filesystem.stagedWrites.entries()].map(([path, content]) => ({ path, content }));
    const catalog = roleGuard.validateOutput(() => {
      const parsed = parseTestWriterJson(responseText);
      if (!isObject(parsed) || Object.keys(parsed).length !== 1 || !('failingTests' in parsed)) {
        throw new Error('Claude Code Test writer output must contain exactly the failingTests key.');
      }
      return catalogFromWrites(options.jiraKey, writes, parsed.failingTests);
    });
    throwIfTestWriterCancelled(options.cancellationSignal);
    return {
      writes,
      catalog,
      sessionId,
      stopReason: isObject(prompt) && typeof prompt.stopReason === 'string' ? prompt.stopReason : null,
    };
  } catch (error) {
    if (options.cancellationSignal?.aborted || error instanceof TestWriterCancelledError) throw cancellation;
    if (error instanceof AcpRpcError) {
      throw new Error(`Claude Code Test writer ACP request failed (${error.code}): provider details omitted.`);
    }
    throw error;
  } finally {
    options.cancellationSignal?.removeEventListener('abort', abortWriter);
    if (sessionId && closeSupported) {
      await client.request('session/close', { sessionId }, 5_000).catch(() => undefined);
    }
    await client.shutdown().catch(() => undefined);
  }
}
