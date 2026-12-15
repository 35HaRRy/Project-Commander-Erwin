import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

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
}

export interface AcpClientOptions {
  command: string;
  args?: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  onNotification?: (method: string, params: unknown) => void;
  onStderr?: (line: string) => void;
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
    createInterface({ input: child.stdout, terminal: false }).on('line', (line) => this.receive(line));
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
      const lines = stderr.split(/\r?\n/);
      stderr = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) options.onStderr?.(line.slice(0, 500));
    });
  }

  static start(options: AcpClientOptions): AcpClient {
    const child = spawn(options.command, options.args ?? [], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return new AcpClient(child, options);
  }

  async request(method: string, params: unknown, timeoutMs = 60_000): Promise<unknown> {
    if (this.spawnError) throw this.spawnError;
    const id = this.nextId++;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request ${method} timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  cancelPending(error: Error): void {
    this.rejectAll(error);
  }

  async shutdown(graceMs = 1_000): Promise<{ exit: AcpProcessExit; forced: boolean }> {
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
    return { exit: exit ?? { code: null, signal: null }, forced };
  }

  private send(message: Record<string, unknown>): void {
    if (!this.child.stdin.writable) throw new Error('ACP agent input is closed.');
    this.child.stdin.write(JSON.stringify(message) + '\n');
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
      else this.options.onNotification?.(message.method, message.params);
      return;
    }
    if (!('id' in message)) return;
    const id = message.id as string | number;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (isObject(message.error)) {
      const code = typeof message.error.code === 'number' ? message.error.code : -32000;
      const text = typeof message.error.message === 'string' ? message.error.message : 'ACP request failed.';
      pending.reject(new AcpRpcError(code, text, message.error.data));
    } else {
      pending.resolve(message.result);
    }
  }

  private async answerRequest(message: Record<string, unknown>): Promise<void> {
    const id = message.id as string | number;
    try {
      if (message.method === 'session/request_permission' && this.options.permissionHandler) {
        const outcome = await this.options.permissionHandler(message.params);
        this.send({ jsonrpc: '2.0', id, result: { outcome } });
        return;
      }
      const handler = this.options.requestHandlers?.[String(message.method)];
      if (!handler) {
        throw new AcpRpcError(-32601, `Unsupported client method ${String(message.method)}`);
      }
      this.send({ jsonrpc: '2.0', id, result: await handler(message.params) ?? {} });
    } catch (error) {
      const rpc = error instanceof AcpRpcError ? error : new AcpRpcError(-32603, 'Client method failed.');
      try {
        this.send({ jsonrpc: '2.0', id, error: { code: rpc.code, message: rpc.message } });
      } catch {
        // The agent may already have exited; its exit rejects any pending client requests.
      }
    }
  }

  private rejectAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }
}
