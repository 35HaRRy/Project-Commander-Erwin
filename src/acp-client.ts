import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { startNativeRuntime } from './native-runtime.js';
import type { CapacityAccountBinding } from './provider-capacity-runtime.js';
import { currentTelemetry, emitTelemetry, type EventFields } from './telemetry.js';
import { RoleContractError, validateRoleLaunch, type RoleSessionGuard } from './role-contract.js';
import { beginModelCall } from './model-call-accounting';
import { assertProtectedMediatedPath, authorizeMediatedTool, rejectNativePermission, type ToolPermissionPolicy } from './tool-permissions';
import { createClaudeTelemetrySession } from './claude-telemetry.js';

export interface AcpProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

export class AcpRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = 'AcpRpcError';
  }
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  startedAt: number;
  promptId?: string;
}

export interface AcpClientOptions {
  command: string;
  args?: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  roleGuard?: RoleSessionGuard;
  model?: string;
  costBillingMode?: 'subscription' | 'api';
  capacityAccount?: CapacityAccountBinding;
  telemetryRole?: EventFields['role'];
  telemetryProvider?: EventFields['provider'];
  onNotification?: (method: string, params: unknown) => void;
  onStderr?: (line: string) => void;
  toolPermissionPolicy?: ToolPermissionPolicy;
  toolWriteInScope?: (path: string) => boolean;
  toolAuthorize?: () => Promise<void>;
  permissionHandler?: (params: unknown) => Promise<unknown> | unknown;
  requestHandlers?: Record<string, (params: unknown) => Promise<unknown> | unknown>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string | number, PendingRequest>();
  private readonly exitPromise: Promise<AcpProcessExit>;
  private nextId = 1;
  private spawnError: Error | undefined;
  private readonly traceScope = currentTelemetry();
  private traceSession: string | undefined;
  private tracePrompt: string | undefined;
  private traceEnded = false;
  private closeNativeTelemetry: (() => void) | undefined;
  private closeRuntime: (() => Promise<void>) | undefined;
  private openRuntimePrompt: ((model: string | undefined, admittedTokens: number) => () => void) | undefined;
  private closeRuntimePrompt: (() => void) | undefined;
  private promptCancelled: Error | undefined;
  private adapterSessionId: string | undefined;
  private modelOutputBytes = 0;
  private readonly livePolicyRequests = new Map<string | number, string>();

  private emit(name: Parameters<typeof emitTelemetry>[0], fields: EventFields): void {
    if (!this.traceScope?.exporter.enabled) return;
    emitTelemetry(name, { ...fields, role: this.options.telemetryRole, roleVersion: this.options.roleGuard?.contract.version, provider: this.options.telemetryProvider, adapterSessionId: this.adapterSessionId }, this.traceScope);
  }

  private traceRequest(pending: PendingRequest, failed: boolean): void {
    const methods = ['initialize', 'session/new', 'session/prompt', 'session/close', 'session/set_model', 'session/set_config_option'] as const;
    const rpcMethod = methods.find((value) => value === pending.method) ?? 'other';
    this.emit(failed ? 'acp.api_error' : pending.method === 'session/prompt' ? 'acp.prompt' : 'acp.request', {
      sessionId: this.traceSession, promptId: pending.promptId, rpcMethod,
      durationMs: Date.now() - pending.startedAt, outcome: failed ? 'failure' : 'success',
    });
    if (pending.promptId === this.tracePrompt && pending.promptId !== undefined) this.tracePrompt = undefined;
  }

  private traceUpdate(params: unknown): void {
    if (!this.traceScope?.exporter.enabled) return;
    if (!isObject(params) || !isObject(params.update)) return;
    const update = params.update;
    const toolId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
    const outcome = (['pending', 'in_progress', 'completed', 'failed'] as const).find((state) => state === update.status);
    const fields: EventFields = { sessionId: this.traceSession, promptId: this.tracePrompt, toolId, outcome };
    if (update.sessionUpdate === 'tool_call') this.emit('acp.tool.call', fields);
    else if (update.sessionUpdate === 'tool_call_update') this.emit('acp.tool.result', fields);
    else if (update.sessionUpdate === 'compaction' || update.sessionUpdate === 'compaction_update') {
      this.emit('acp.compaction', fields);
    } else if (update.sessionUpdate === 'usage_update') {
      // ACP usage updates can be cumulative. Export only non-additive samples.
      if (typeof update.used === 'number') fields.usageTokens = update.used;
      if (typeof update.size === 'number') fields.contextTokens = update.size;
      this.emit('acp.usage', fields);
    }
  }

  private constructor(child: ChildProcessWithoutNullStreams, private readonly options: AcpClientOptions) {
    this.child = child;
    this.exitPromise = new Promise((resolve) => {
      let settled = false;
      const settle = (exit: AcpProcessExit) => {
        if (settled) return;
        settled = true;
        resolve(exit);
      };
      child.once('error', (error) => {
        this.spawnError = error;
        this.rejectAll(error);
        settle({ code: null, signal: null, error });
      });
      child.once('exit', (code, signal) => {
        this.rejectAll(new Error(`ACP agent exited before answering (code ${code ?? 'none'}, signal ${signal ?? 'none'}).`));
        settle({ code, signal });
      });
      child.once('close', (code, signal) => settle({ code, signal }));
    });

    child.stdin.on('error', (error) => {
      this.rejectAll(error instanceof Error ? error : new Error(String(error)));
    });
    // JSON-RPC is delimited by LF, not Unicode paragraph/line separators.
    // readline also splits U+2028/U+2029 inside valid JSON strings.
    let buffered = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffered += chunk;
      let end: number;
      while ((end = buffered.indexOf('\n')) !== -1) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        this.receive(line);
      }
    });
    child.stdout.on('end', () => { if (buffered) this.receive(buffered); });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
      const lines = stderr.split(/\r?\n/);
      stderr = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) options.onStderr?.(line.slice(0, 500));
    });
  }

  static async start(options: AcpClientOptions): Promise<AcpClient> {
    if (options.roleGuard) {
      validateRoleLaunch(options.roleGuard.contract, {
        provider: options.telemetryProvider ?? 'claude-code', promptCount: 1,
        tools: [...Object.keys(options.requestHandlers ?? {}), ...(options.permissionHandler ? ['session/request_permission'] : [])],
        reservedCostMicros: options.roleGuard.reservedCostMicros,
      });
    }
    const native = options.telemetryProvider === 'claude-code'
      ? createClaudeTelemetrySession(currentTelemetry(), options.env, options.telemetryRole, options.roleGuard?.contract.version)
      : undefined;
    try {
      const runtime = await startNativeRuntime({ ...options, env: native?.env ?? options.env });
      const client = new AcpClient(runtime.child, options);
      client.closeRuntime = runtime.close;
      client.openRuntimePrompt = runtime.openPrompt;
      client.closeNativeTelemetry = native?.close;
      client.adapterSessionId = native?.correlationId;
      return client;
    } catch (error) {
      native?.close();
      throw error;
    }
  }

  async request(method: string, params: unknown, timeoutMs = 60_000): Promise<unknown> {
    if (this.spawnError) throw this.spawnError;
    if (method === 'session/prompt' && this.promptCancelled) throw this.promptCancelled;
    if (method === 'session/prompt' && this.options.roleGuard) {
      this.options.roleGuard.beginPrompt();
      timeoutMs = Math.min(timeoutMs, this.options.roleGuard.contract.budget.promptTimeoutMs);
    }
    const finish = method === 'session/prompt'
      ? await beginModelCall(this.options.telemetryRole, this.options.telemetryProvider, this.options.model,
        this.options.costBillingMode ?? (['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY'].some(key => Boolean(this.options.env[key])) ? 'api' : undefined),
        this.options.capacityAccount)
      : undefined;
    if (finish) this.modelOutputBytes = 0;
    let result: unknown;
    let releasePrompt: (() => void) | undefined;
    const closePrompt = () => { if (releasePrompt) { releasePrompt(); if(this.closeRuntimePrompt===releasePrompt)this.closeRuntimePrompt=undefined; releasePrompt=undefined; } };
    try {
      if (method === 'session/prompt' && this.promptCancelled) throw this.promptCancelled;
      if (method === 'session/prompt' && this.openRuntimePrompt) {
        if (!finish?.capacityAdmittedTokens || !this.options.capacityAccount || !this.options.roleGuard) throw new Error('native-provider-prompt-not-authorized');
        releasePrompt = this.openRuntimePrompt(this.options.model,finish.capacityAdmittedTokens);
        this.closeRuntimePrompt = releasePrompt;
      }
      result = await this.requestInternal(method, params, timeoutMs);
    } catch (error) {
      // Failed or cancelled prompts may still have incurred usage. Record their duration and
      // conservative unknown evidence without changing the original provider failure.
      closePrompt();
      await finish?.(undefined, undefined, error).catch(() => undefined);
      throw error;
    } finally {
      closePrompt();
    }
    // Only retain numeric byte lengths, never prompt or completion content. This local approximation
    // deliberately excludes invisible provider context/tools and is marked as estimated.
    const inputBytes = finish && isObject(params) ? Buffer.byteLength(JSON.stringify(params.prompt ?? '')) : 0;
    await finish?.(result, this.modelOutputBytes > 0 && inputBytes > 0
      ? {inputTokens: Math.ceil(inputBytes / 4), outputTokens: Math.ceil(this.modelOutputBytes / 4)} : undefined);
    if (method === 'session/prompt') this.options.roleGuard?.finishPrompt(result);
    return result;
  }

  private async requestInternal(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.spawnError) throw this.spawnError;
    if (method === 'session/prompt') this.options.roleGuard?.assertActive();
    const id = this.nextId++;
    const promptId = method === 'session/prompt' ? `${this.traceSession ?? ''}/${id}` : undefined;
    if (promptId !== undefined) this.tracePrompt = promptId;
    const startedAt = Date.now();
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pending.get(id);
        this.pending.delete(id);
        if (pending) this.traceRequest(pending, true);
        if (method === 'session/prompt' && this.options.roleGuard) {
          try { this.options.roleGuard.promptTimedOut(); }
          catch (error) { reject(error instanceof Error ? error : new Error('Role prompt timed out.')); }
        } else reject(new Error(`ACP request ${method} timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { method, resolve, reject, timer, startedAt, promptId });
      try {
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        const pending = this.pending.get(id);
        this.pending.delete(id);
        if (pending) this.traceRequest(pending, true);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  cancelPending(error: Error): void {
    this.promptCancelled=error;
    this.closeRuntimePrompt?.(); this.closeRuntimePrompt=undefined;
    this.rejectAll(error);
  }

  async shutdown(graceMs = 1_000): Promise<{ exit: AcpProcessExit; forced: boolean }> {
    this.promptCancelled ??= new Error('ACP agent is shutting down.');
    this.closeRuntimePrompt?.(); this.closeRuntimePrompt=undefined;
    try {
      this.child.stdin.end();
    } catch {
      // The process may already have closed its input.
    }
    let forced = false;
    let exit = await Promise.race([
      this.exitPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), graceMs).unref()),
    ]);
    if (!exit) {
      this.child.kill('SIGTERM');
      exit = await Promise.race([
        this.exitPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), graceMs).unref()),
      ]);
    }
    if (!exit) {
      forced = true;
      this.child.kill('SIGKILL');
      exit = await Promise.race([
        this.exitPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), graceMs).unref()),
      ]);
    }
    this.rejectAll(new Error('ACP agent stopped before answering.'));
    if (this.traceSession !== undefined && !this.traceEnded) {
      this.traceEnded = true;
      this.emit('acp.session.end', { sessionId: this.traceSession, outcome: forced || !exit || exit.code !== 0 ? 'failure' : 'success' });
    }
    this.closeNativeTelemetry?.();
    await this.closeRuntime?.();
    return { exit: exit ?? { code: null, signal: null }, forced };
  }

  private send(message: Record<string, unknown>): void {
    if (!this.child.stdin.writable) throw new Error('ACP agent input is closed.');
    this.child.stdin.write(JSON.stringify(message).replace(/[\u0085\u2028\u2029]/g, (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0')) + '\n');
  }

  private receive(line: string): void {
    if (!line.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.options.onStderr?.('ACP agent emitted a non-JSON line on stdout.');
      return;
    }
    if (!isObject(message)) return;
    if (typeof message.method === 'string') {
      if ('id' in message) void this.answerRequest(message);
      else {
        if (message.method === 'session/update') {
          if (this.options.roleGuard && (!this.traceSession || !isObject(message.params) || message.params.sessionId !== this.traceSession)) return;
          if (isObject(message.params) && isObject(message.params.update) && message.params.update.sessionUpdate === 'agent_message_chunk'
            && isObject(message.params.update.content) && typeof message.params.update.content.text === 'string') {
            this.modelOutputBytes += Buffer.byteLength(message.params.update.content.text);
          }
          this.traceUpdate(message.params);
          try {
            if (isObject(message.params)) this.options.roleGuard?.observeUpdate(message.params.update);
          } catch (error) {
            this.rejectAll(error instanceof Error ? error : new Error('Role contract rejected an ACP update.'));
            return;
          }
        }
        this.options.onNotification?.(message.method, message.params);
      }
      return;
    }
    if (!('id' in message)) return;
    const id = message.id as string | number;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (pending.promptId && [...this.livePolicyRequests.values()].includes(pending.promptId)) {
      this.traceRequest(pending, true);
      try { this.options.roleGuard?.rejectPolicyTool(); }
      catch (error) { pending.reject(error instanceof Error ? error : new RoleContractError('tool-denied')); return; }
      pending.reject(new RoleContractError('tool-denied'));
      return;
    }
    if (isObject(message.error)) {
      const code = typeof message.error.code === 'number' ? message.error.code : -32000;
      const text = typeof message.error.message === 'string' ? message.error.message : 'ACP request failed.';
      this.traceRequest(pending, true);
      pending.reject(new AcpRpcError(code, text, message.error.data));
    } else {
      if (pending.method === 'session/new' && isObject(message.result) && typeof message.result.sessionId === 'string') {
        this.traceSession = message.result.sessionId;
        this.emit('acp.session.start', { sessionId: this.traceSession });
      }
      this.traceRequest(pending, false);
      pending.resolve(message.result);
    }
  }

  private async answerRequest(message: Record<string, unknown>): Promise<void> {
    const id = message.id as string | number;
    let policyTracked = false;
    try {
      if (this.options.roleGuard && !this.options.roleGuard.authorizeTool(String(message.method))) {
        if (this.options.toolPermissionPolicy) this.options.roleGuard.rejectPolicyTool();
        throw new AcpRpcError(-32601, 'Client method is outside the role tool allowlist.');
      }
      if (message.method === 'session/request_permission' && this.options.permissionHandler) {
        const outcome = this.options.roleGuard
          ? this.rejectRolePermission(message.params)
          : await this.options.permissionHandler(message.params);
        const params = isObject(message.params) ? message.params : {};
        const tool = isObject(params.toolCall) ? params.toolCall : {};
        const choices = Array.isArray(params.options) ? params.options.filter(isObject) : [];
        const selected = isObject(outcome) ? choices.find((choice) => choice.optionId === outcome.optionId) : undefined;
        const decision = selected?.kind === 'allow_once' || selected?.kind === 'allow_always' ? 'allowed'
          : selected?.kind === 'reject_once' || selected?.kind === 'reject_always' ? 'denied' : 'cancelled';
        if (decision !== 'allowed') this.options.roleGuard?.recordDeniedTool();
        this.emit('acp.tool.decision', { sessionId: this.traceSession, promptId: this.tracePrompt,
          toolId: typeof tool.toolCallId === 'string' ? tool.toolCallId : undefined, outcome: decision,
          rpcMethod: 'session/request_permission' });
        // A native permission cannot prove a host-mediated target. In an
        // explicitly configured policy session this denial terminates dispatch,
        // rather than inviting the adapter to retry or seek a wider provider.
        if (this.options.toolPermissionPolicy && decision !== 'allowed') this.options.roleGuard?.rejectPolicyTool();
        this.send({ jsonrpc: '2.0', id, result: { outcome } });
        return;
      }
      if (this.options.roleGuard && (!this.traceSession || !isObject(message.params) || message.params.sessionId !== this.traceSession)) {
        throw new AcpRpcError(-32000, 'Client request is not bound to the active role session.');
      }
      const handler = this.options.requestHandlers?.[String(message.method)];
      if (!handler) {
        throw new AcpRpcError(-32601, `Unsupported client method ${String(message.method)}`);
      }
      if (this.options.roleGuard
        && (message.method === 'fs/read_text_file' || message.method === 'fs/write_text_file')) {
        const prompt = this.tracePrompt;
        if (!prompt || (typeof id !== 'string' && typeof id !== 'number') || this.livePolicyRequests.has(id)) {
          this.options.roleGuard.rejectPolicyTool();
        }
        this.livePolicyRequests.set(id, prompt!);
        policyTracked = true;
        const started = Date.now();
        try {
          const isActive = () => Boolean(prompt && this.tracePrompt === prompt && this.child.stdin.writable);
          if (this.options.toolPermissionPolicy) {
            await authorizeMediatedTool({ policy: this.options.toolPermissionPolicy, role: this.options.roleGuard.contract,
              method: message.method, cwd: this.options.cwd, sessionId: this.traceSession ?? '', requestId: id,
              params: message.params, writeInScope: this.options.toolWriteInScope, authorize: this.options.toolAuthorize, isActive });
          } else if (isObject(message.params) && typeof message.params.path === 'string') {
            await assertProtectedMediatedPath(this.options.cwd, message.params.path);
          }
          if (!isActive()) this.options.roleGuard.rejectPolicyTool();
          this.options.roleGuard.assertActive();
          this.emit('acp.tool.decision', { sessionId: this.traceSession, promptId: prompt, rpcMethod: message.method,
            outcome: 'allowed', durationMs: Date.now() - started });
        } catch (error) {
          const failure = error instanceof Error ? error : new RoleContractError('tool-denied');
          this.emit('acp.tool.decision', { sessionId: this.traceSession, promptId: prompt, rpcMethod: message.method,
            outcome: failure instanceof RoleContractError ? 'denied' : 'failure', durationMs: Date.now() - started,
            ...(failure instanceof RoleContractError ? { roleReason: 'tool-denied' as const } : {}) });
          // A post-consent account/Project authorization check can throw a
          // nonretryable ModelCallNotAuthorized, not a RoleContractError. Poison
          // the live role and reject its prompt with the original failure before
          // the adapter receives a generic RPC error; it cannot fake completion.
          try { this.options.roleGuard.rejectPolicyTool(); } catch { /* role is now permanently stopped */ }
          this.rejectAll(failure);
          throw failure;
        }
      }
      this.send({ jsonrpc: '2.0', id, result: await handler(message.params) ?? {} });
      this.emit('acp.tool.result', { sessionId: this.traceSession, promptId: this.tracePrompt,
        rpcMethod: message.method === 'fs/read_text_file' || message.method === 'fs/write_text_file' ? message.method : 'other',
        outcome: 'success' });
    } catch (error) {
      if (error instanceof RoleContractError) this.rejectAll(error);
      if (error instanceof AcpRpcError && error.code !== -32601) this.options.roleGuard?.recordDeniedTool();
      const rpc = error instanceof AcpRpcError ? error : new AcpRpcError(-32603, 'Client method failed.');
      this.emit('acp.tool.result', { sessionId: this.traceSession, promptId: this.tracePrompt,
        rpcMethod: message.method === 'fs/read_text_file' || message.method === 'fs/write_text_file' ? message.method : 'other',
        outcome: 'failure' });
      try {
        this.send({ jsonrpc: '2.0', id, error: { code: rpc.code, message: rpc.message } });
      } catch {
        // The agent may already have exited; its exit rejects any pending client requests.
      }
    } finally {
      if (policyTracked) this.livePolicyRequests.delete(id);
    }
  }

  /** All current native roles deny provider-originated permission escalation.
   * The peer controls choice IDs and session fields, so reject ambiguous or
   * stale requests without selecting an option. #174 may add a separate
   * host-authorized policy path; content or a provider callback cannot opt in. */
  private rejectRolePermission(params: unknown): { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } {
    if (!this.traceSession || !isObject(params) || params.sessionId !== this.traceSession) return { outcome: 'cancelled' };
    return rejectNativePermission(params) as { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };
  }

  private rejectAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.traceRequest(pending, true);
      pending.reject(error);
      this.pending.delete(id);
    }
  }
}
