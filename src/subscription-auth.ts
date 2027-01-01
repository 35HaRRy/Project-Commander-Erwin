import { AcpClient, AcpRpcError } from './acp-client.js';
import { providerChildEnvironment, type AgentConnectionInput } from './acp-validation.js';
import {
  AdapterLaunchPolicyError,
  adapterLaunchPolicyFromEnv,
  resolveAdapterLaunch,
  type AdapterLaunchPolicy,
} from './adapter-launch-policy.js';

export interface ProviderAuthFlowResult {
  status: 'completed' | 'unsupported' | 'terminal-required' | 'failed';
  detail: string;
  methodId?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function safeProviderFailure(error: unknown, fallback: string): string {
  if (error instanceof AdapterLaunchPolicyError) {
    return error.message;
  }
  if (error instanceof AcpRpcError) {
    const message = error.message.toLowerCase();
    if (error.code === -32601 || message.includes('method not found')) {
      return 'The provider agent does not support this authentication operation.';
    }
    if (/auth|unauthorized|\b401\b/.test(message)) {
      return 'The provider agent reported an authentication failure; provider details were omitted to avoid credential material.';
    }
    return 'The provider agent rejected the authentication operation; provider details were omitted to avoid credential material.';
  }
  return fallback;
}

async function withInitializedClient<T>(
  input: AgentConnectionInput,
  env: NodeJS.ProcessEnv,
  launchPolicy: AdapterLaunchPolicy | undefined,
  work: (client: AcpClient, initialize: unknown) => Promise<T>,
): Promise<T> {
  const policy = launchPolicy ?? adapterLaunchPolicyFromEnv(env);
  const resolved = await resolveAdapterLaunch(input, policy);
  const client = await AcpClient.start({
    telemetryRole: 'subscription-auth',
    telemetryProvider: input.provider,
    command: resolved.command,
    args: resolved.args,
    cwd: resolved.workspace ?? process.cwd(),
    env: providerChildEnvironment(input.provider, input.billing, env, resolved.configHome),
    onStderr: () => undefined,
    permissionHandler: () => ({ outcome: 'cancelled' }),
  });
  try {
    const initialize = await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: 'pc-erwin', title: 'Project Commander Erwin', version: '0.1.0' },
    });
    return await work(client, initialize);
  } finally {
    await client.shutdown().catch(() => undefined);
  }
}

interface AuthMethod {
  id: string;
  type: string;
}

function advertisedMethods(initialize: unknown): AuthMethod[] {
  if (!isObject(initialize) || !Array.isArray(initialize.authMethods)) return [];
  return initialize.authMethods.filter(isObject).map((method) => {
    const id = text(method.id) ?? text(method.methodId);
    return id ? { id, type: text(method.type) ?? 'agent' } : null;
  }).filter((method): method is AuthMethod => method !== null).slice(0, 20);
}

export async function authenticateProviderConnection(
  input: AgentConnectionInput,
  options: { env?: NodeJS.ProcessEnv; methodId?: string; launchPolicy?: AdapterLaunchPolicy } = {},
): Promise<ProviderAuthFlowResult> {
  try {
    return await withInitializedClient(input, options.env ?? process.env, options.launchPolicy, async (client, initialize) => {
      const methods = advertisedMethods(initialize);
      const method = options.methodId
        ? methods.find(({ id }) => id === options.methodId)
        : methods.find(({ type }) => type === 'agent');
      if (!method) {
        return methods.some(({ type }) => type === 'terminal')
          ? {
            status: 'terminal-required' as const,
            detail: 'The provider only advertises terminal sign-in. Complete that provider-managed terminal flow outside PC Erwin, then test the connection.',
          }
          : {
            status: 'unsupported' as const,
            detail: 'The provider agent did not advertise a protocol-driven sign-in method.',
          };
      }
      if (method.type === 'terminal') {
        return {
          status: 'terminal-required' as const,
          methodId: method.id,
          detail: 'The selected provider sign-in method requires an interactive terminal outside PC Erwin.',
        };
      }
      await client.request('authenticate', { methodId: method.id });
      return {
        status: 'completed' as const,
        methodId: method.id,
        detail: 'The provider-managed sign-in flow completed without exposing credential material to PC Erwin.',
      };
    });
  } catch (error) {
    return {
      status: 'failed',
      detail: safeProviderFailure(error, 'The provider-managed sign-in flow could not be completed.'),
    };
  }
}

export async function signOutProviderConnection(
  input: AgentConnectionInput,
  options: { env?: NodeJS.ProcessEnv; launchPolicy?: AdapterLaunchPolicy } = {},
): Promise<ProviderAuthFlowResult> {
  try {
    return await withInitializedClient(input, options.env ?? process.env, options.launchPolicy, async (client, initialize) => {
      const root = isObject(initialize) ? initialize : {};
      const capabilities = isObject(root.agentCapabilities) ? root.agentCapabilities : {};
      const auth = isObject(capabilities.auth) ? capabilities.auth : {};
      if (!isObject(auth.logout)) {
        return {
          status: 'unsupported' as const,
          detail: 'The provider agent does not advertise protocol-driven sign-out; PC Erwin access was still disconnected locally.',
        };
      }
      await client.request('logout', {});
      return {
        status: 'completed' as const,
        detail: 'The provider-managed sign-out flow completed without exposing credential material to PC Erwin.',
      };
    });
  } catch (error) {
    return {
      status: 'failed',
      detail: safeProviderFailure(error, 'The provider-managed sign-out flow could not be completed.'),
    };
  }
}
