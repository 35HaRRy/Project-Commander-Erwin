import { assertUnlinkedWorkspaceParent } from './workspace-protection';
import type { CapacityAccountBinding } from './provider-capacity-runtime.js';
import { rejectNativePermission, type ToolPermissionPolicy } from './tool-permissions';
import { getRoleContract, validateRoleLaunch, validateRoleInput, roleClientCapabilities, roleSessionMetadata, RoleSessionGuard, type RoleContractVersion } from './role-contract.js';
import { emitTelemetry } from './telemetry.js';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { AcpClient, AcpRpcError } from './acp-client.js';
import { ensureAcpModelSelection } from './acp-model-selection.js';
import { assertExecutableSubtaskGraph, plannerWriteScope, taskPlanArtifactContents, validatePlannerOutput, type TaskPlan } from './planner';

export class PlannerCancelledError extends Error {
  constructor() {
    super('Claude Code planner cancelled before producing a plan.');
    this.name = 'PlannerCancelledError';
  }
}

export function throwIfPlannerCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new PlannerCancelledError();
}

export interface ClaudeCodePlannerOptions {
  command: string;
  args?: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  jiraKey: string;
  prompt: string;
  model?: string;
  costModel?: string;
  costBillingMode?: 'subscription' | 'api';
  capacityAccount?: CapacityAccountBinding;
  modelConfigId?: string;
  modelSelectionMode?: 'exact' | 'family';
  timeoutMs?: number;
  cancellationSignal?: AbortSignal;
  /** Rechecks Project policy, account and billing immediately before each prompt. */
  authorize?: () => Promise<void>;
  roleContractVersion?: RoleContractVersion;
  toolPermissionPolicy?: ToolPermissionPolicy;
  reservedCostMicros?: number;
}

export interface ClaudeCodePlannerResult {
  output: TaskPlan;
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

function parsePlanJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
    throw new Error('Claude Code planner did not return a JSON object.');
  }
}

function insidePath(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function requestPath(params: unknown, sessionId: string): string {
  if (!sessionId || !isObject(params) || params.sessionId !== sessionId || typeof params.path !== 'string'
    || !isAbsolute(params.path) || params.path.includes('\0')) {
    throw new AcpRpcError(-32602, 'A planner filesystem request needs the session id and an absolute path.');
  }
  return params.path;
}

function lineWindow(content: string, params: Record<string, unknown>): string {
  const line = params.line === undefined || params.line === null ? 1 : params.line;
  const limit = params.limit === undefined || params.limit === null ? undefined : params.limit;
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 1
    || (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 10_000))) {
    throw new AcpRpcError(-32602, 'A planner file read needs a positive line and optional positive limit.');
  }
  if (line === 1 && limit === undefined) return content;
  const lines = content.split('\n');
  return lines.slice(line - 1, limit === undefined ? undefined : line - 1 + limit).join('\n');
}


async function writeScopedPlanFile(cwd: string, jiraKey: string, rel: string, content: string): Promise<void> {
  const root = await realpath(cwd);
  if (!plannerWriteScope(jiraKey).includes(rel)) {
    throw new Error(`${rel} is outside the Planner write scope for specs/${jiraKey}/.`);
  }
  const path = resolve(cwd, rel);
  const parent = dirname(path);
  await assertUnlinkedWorkspaceParent(root, rel);
  await mkdir(parent, { recursive: true });
  const realParent = await realpath(parent);
  if (!insidePath(root, realParent)) throw new Error('The Planner write parent escapes the project workspace.');
  if (realParent !== resolve(root, dirname(rel))) throw new Error('The Planner write path must not use linked directories.');
  const existing = await lstat(path).catch(() => null);
  if (existing?.isSymbolicLink() || (existing?.nlink ?? 0) > 1) {
    throw new Error('The Planner write target must not be a link.');
  }
  await writeFile(path, content, 'utf8');
}


export async function writeTaskPlanArtifacts(
  cwd: string,
  jiraKey: string,
  plan: TaskPlan,
  cancellationSignal?: AbortSignal,
): Promise<void> {
  for (const [file, content] of Object.entries(taskPlanArtifactContents(plan))) {
    throwIfPlannerCancelled(cancellationSignal);
    await writeScopedPlanFile(cwd, jiraKey, `specs/${jiraKey}/${file}`, content);
  }
}

function plannerFileSystemHandlers(cwd: string, jiraKey: string, currentSessionId: () => string) {
  const stagedWrites = new Map<string, string>();
  return {
    async 'fs/read_text_file'(params: unknown) {
      const root = await realpath(cwd);
      const requested = requestPath(params, currentSessionId());
      const lexicalRel = relative(resolve(cwd), resolve(requested)).split(sep).join('/');
      const staged = stagedWrites.get(lexicalRel);
      if (staged !== undefined) return { content: lineWindow(staged, isObject(params) ? params : {}) };
      const path = await realpath(requested).catch(() => {
        throw new AcpRpcError(-32000, 'The Planner file does not exist or cannot be read.');
      });
      if (!insidePath(root, path)) throw new AcpRpcError(-32000, 'The Planner file read is outside the project workspace.');
      const content = await readFile(path, 'utf8');
      if (content.length > 1_000_000) throw new AcpRpcError(-32000, 'The Planner file read is too large.');
      return { content: lineWindow(content, isObject(params) ? params : {}) };
    },
    async 'fs/write_text_file'(params: unknown) {
      const requested = requestPath(params, currentSessionId());
      if (!isObject(params) || typeof params.content !== 'string' || params.content.length > 100_000) {
        throw new AcpRpcError(-32602, 'A planner file write needs text content of at most 100000 characters.');
      }
      const rel = relative(resolve(cwd), resolve(requested)).split(sep).join('/');
      if (!plannerWriteScope(jiraKey).includes(rel)) {
        throw new AcpRpcError(-32000, `${rel} is outside the Planner write scope for specs/${jiraKey}/.`);
      }
      stagedWrites.set(rel, params.content);
      return {};
    },
  };
}

export async function runClaudeCodePlanner(options: ClaudeCodePlannerOptions): Promise<ClaudeCodePlannerResult> {
  throwIfPlannerCancelled(options.cancellationSignal);
  const definition = getRoleContract('planner', options.roleContractVersion);
  const provider = options.modelSelectionMode === 'exact' ? 'codex' : 'claude-code';
  validateRoleInput(definition, options);
  validateRoleLaunch(definition, { provider, model: options.model, promptCount: 1, reservedCostMicros: options.reservedCostMicros });
  await options.authorize?.();
  throwIfPlannerCancelled(options.cancellationSignal);
  const roleGuard = new RoleSessionGuard(definition, options.reservedCostMicros);
  emitTelemetry('lead.role.validated', { role: definition.role, roleVersion: definition.version, outcome: 'success' });
  let responseText = '';
  let sessionId = '';
  let closeSupported = false;
  const client = await AcpClient.start({
    roleGuard,
    model: options.costModel ?? options.model,
    costBillingMode: options.costBillingMode,
    capacityAccount: options.capacityAccount,
    telemetryRole: 'planner',
    telemetryProvider: options.modelSelectionMode === 'exact' ? 'codex' : 'claude-code',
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
    toolWriteInScope: (path) => plannerWriteScope(options.jiraKey).includes(path),
    toolAuthorize: options.authorize,
    requestHandlers: plannerFileSystemHandlers(options.cwd, options.jiraKey, () => sessionId),
  });
  const cancellation = new PlannerCancelledError();
  const abortPlanner = () => client.cancelPending(cancellation);
  options.cancellationSignal?.addEventListener('abort', abortPlanner, { once: true });
  try {
    // Startup awaits the isolated runtime, so the signal may already be aborted.
    // Check inside finally-protected scope before sending any RPC.
    throwIfPlannerCancelled(options.cancellationSignal);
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
      throw new Error('Claude Code planner did not return an ACP session id.');
    }
    sessionId = created.sessionId;
    await ensureAcpModelSelection(client, created, {
      sessionId,
      model: options.model,
      modelConfigId,
      modelSelectionMode: options.modelSelectionMode,
      role: 'planner',
      timeoutMs: options.timeoutMs,
    });
    await options.authorize?.();
    throwIfPlannerCancelled(options.cancellationSignal);
    const prompt = await client.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: options.prompt }],
    }, options.timeoutMs ?? 120_000);
    throwIfPlannerCancelled(options.cancellationSignal);
    const output = roleGuard.validateOutput(() => {
      const result = validatePlannerOutput(parsePlanJson(responseText));
      assertExecutableSubtaskGraph(result.subtasks);
      return result;
    });
    throwIfPlannerCancelled(options.cancellationSignal);
    return {
      output,
      sessionId,
      stopReason: isObject(prompt) && typeof prompt.stopReason === 'string' ? prompt.stopReason : null,
    };
  } catch (error) {
    if (options.cancellationSignal?.aborted || error instanceof PlannerCancelledError) throw cancellation;
    if (error instanceof AcpRpcError) {
      throw new Error(`Claude Code planner ACP request failed (${error.code}): provider details omitted.`);
    }
    throw error;
  } finally {
    options.cancellationSignal?.removeEventListener('abort', abortPlanner);
    if (sessionId && closeSupported) {
      await client.request('session/close', { sessionId }, 5_000).catch(() => undefined);
    }
    await client.shutdown().catch(() => undefined);
  }
}
