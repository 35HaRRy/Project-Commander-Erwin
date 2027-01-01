import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename, posix, resolve } from 'node:path';
import { NativeRuntimeError } from './native-runtime.js';
import { AcpClient, AcpRpcError } from './acp-client.js';
import {
  AdapterLaunchPolicyError,
  resolveAdapterLaunch,
  type AdapterLaunchPolicy,
} from './adapter-launch-policy.js';

export const agentProviders = ['claude-code', 'codex'] as const;
export type AgentProvider = (typeof agentProviders)[number];

type BillingChoice = 'subscription' | 'paid-api';
type CapabilityStatus = 'verified' | 'operator-attested' | 'supported' | 'partial' | 'unsupported' | 'unverified' | 'not-applicable';

export interface SubscriptionAutomationInput {
  confirmed?: boolean;
  confirmedAt?: string;
  reference?: string;
}

export interface AgentConnectionInput {
  id: string;
  provider: AgentProvider;
  accountAlias: string;
  command?: string;
  args?: string[];
  workspace?: string;
  configHome?: string;
  billing: {
    choice: BillingChoice;
    subscriptionAutomation?: SubscriptionAutomationInput;
    paidApiOptIn?: boolean;
    paidApiOptInAt?: string;
  };
}

export interface AgentConnectionValidationConfig {
  connections: AgentConnectionInput[];
}

export interface ValidationHeartbeat {
  validationId: string;
  connectionId: string;
  provider: AgentProvider;
  method: string;
  phase: 'start' | 'waiting' | 'finish';
  at: string;
}

export interface AgentValidationOptions {
  env?: NodeJS.ProcessEnv;
  heartbeatIntervalMs?: number;
  now?: () => Date;
  onHeartbeat?: (heartbeat: ValidationHeartbeat) => void;
  launchPolicy?: AdapterLaunchPolicy;
}

interface Reason {
  code: string;
  detail: string;
}

interface UsageRecord {
  used: number;
  size: number;
  cost?: { amount: number; currency: string };
}

interface LogEntry {
  validationId: string;
  sequence: number;
  at: string;
  connectionId: string;
  provider: AgentProvider;
  sessionId?: string;
  event: string;
  correlation?: Record<string, unknown>;
  detail?: string;
  usage?: UsageRecord;
  error?: { code?: number; message: string; data?: unknown };
}

export const providerProfiles: Record<AgentProvider, { displayName: string; defaultCommand: string; apiCredentialKeys: string[] }> = {
  'claude-code': {
    displayName: 'Claude Code',
    defaultCommand: 'claude-agent-acp',
    apiCredentialKeys: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  },
  codex: {
    displayName: 'Codex',
    defaultCommand: 'codex-acp',
    apiCredentialKeys: ['OPENAI_API_KEY'],
  },
};

const providerEnvironmentKeys = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'BROWSER',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'CLAUDE_CONFIG_DIR',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'CODEX_HOME',
  'OPENAI_BASE_URL',
] as const;

export function providerChildEnvironment(
  provider: AgentProvider,
  billing: AgentConnectionInput['billing'],
  env: NodeJS.ProcessEnv,
  configHome?: string,
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {};
  const keys = new Set<string>(providerEnvironmentKeys);
  if (billing.choice === 'paid-api') {
    for (const key of providerProfiles[provider].apiCredentialKeys) keys.add(key);
  }
  for (const key of keys) {
    if (env[key] !== undefined) childEnv[key] = env[key];
  }
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith('FAKE_ACP_') && value !== undefined) childEnv[key] = value;
  }
  if (configHome !== undefined) {
    childEnv[provider === 'claude-code' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'] = configHome;
  }
  return childEnv;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, name: string, maximum = 500): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || value.includes('\0')) {
    throw new Error(`${name} must be a nonempty string of at most ${maximum} characters.`);
  }
  return value.trim();
}

function optionalString(value: unknown, name: string, maximum = 500): string | undefined {
  if (value === undefined) return undefined;
  return requiredString(value, name, maximum);
}

function isoDate(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  const text = requiredString(value, name, 100);
  if (!Number.isFinite(Date.parse(text))) throw new Error(`${name} must be an ISO date/time.`);
  return new Date(text).toISOString();
}

function parseTerms(value: unknown, name: string): SubscriptionAutomationInput | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`${name} must be an object.`);
  const allowed = new Set(['confirmed', 'confirmedAt', 'reference']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`${name} contains unsupported field ${key}.`);
  }
  if (value.confirmed !== undefined && typeof value.confirmed !== 'boolean') {
    throw new Error(`${name}.confirmed must be boolean.`);
  }
  return {
    confirmed: value.confirmed as boolean | undefined,
    confirmedAt: isoDate(value.confirmedAt, `${name}.confirmedAt`),
    reference: optionalString(value.reference, `${name}.reference`, 1000),
  };
}

function providerConfigHome(value: unknown, name: string): string | undefined {
  const text = optionalString(value, name, 2000);
  if (text === undefined) return undefined;
  if (!posix.isAbsolute(text)) throw new Error(`${name} must be an absolute path inside the provider execution environment.`);
  if (text.split('/').includes('..')) {
    throw new Error(`${name} must not contain parent traversal; use the canonical provider credential-store path.`);
  }
  const normalized = posix.normalize(text);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

function parseConnection(value: unknown, index: number): AgentConnectionInput {
  if (!isObject(value)) throw new Error(`connections[${index}] must be an object.`);
  const allowed = new Set(['id', 'provider', 'accountAlias', 'command', 'args', 'workspace', 'configHome', 'billing']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`connections[${index}] contains unsupported field ${key}.`);
  }
  const id = requiredString(value.id, `connections[${index}].id`, 100);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(id)) {
    throw new Error(`connections[${index}].id must use letters, numbers, dots, underscores or dashes.`);
  }
  const provider = requiredString(value.provider, `connections[${index}].provider`, 100) as AgentProvider;
  if (!agentProviders.includes(provider)) {
    throw new Error(`connections[${index}].provider must be one of: ${agentProviders.join(', ')}.`);
  }
  if (!isObject(value.billing)) throw new Error(`connections[${index}].billing must be an object.`);
  const billingAllowed = new Set(['choice', 'subscriptionAutomation', 'paidApiOptIn', 'paidApiOptInAt']);
  for (const key of Object.keys(value.billing)) {
    if (!billingAllowed.has(key)) throw new Error(`connections[${index}].billing contains unsupported field ${key}.`);
  }
  const choice = requiredString(value.billing.choice, `connections[${index}].billing.choice`, 100) as BillingChoice;
  if (!['subscription', 'paid-api'].includes(choice)) {
    throw new Error(`connections[${index}].billing.choice must be subscription or paid-api.`);
  }
  if (value.billing.paidApiOptIn !== undefined && typeof value.billing.paidApiOptIn !== 'boolean') {
    throw new Error(`connections[${index}].billing.paidApiOptIn must be boolean.`);
  }
  if (value.args !== undefined && (!Array.isArray(value.args) || value.args.length > 20
    || value.args.some((arg) => typeof arg !== 'string' || !arg || arg.length > 500 || arg.includes('\0')))) {
    throw new Error(`connections[${index}].args must contain at most 20 nonempty strings.`);
  }
  return {
    id,
    provider,
    accountAlias: requiredString(value.accountAlias, `connections[${index}].accountAlias`, 200),
    command: optionalString(value.command, `connections[${index}].command`, 1000),
    args: value.args as string[] | undefined,
    workspace: optionalString(value.workspace, `connections[${index}].workspace`, 2000),
    configHome: providerConfigHome(value.configHome, `connections[${index}].configHome`),
    billing: {
      choice,
      subscriptionAutomation: parseTerms(
        value.billing.subscriptionAutomation, `connections[${index}].billing.subscriptionAutomation`,
      ),
      paidApiOptIn: value.billing.paidApiOptIn as boolean | undefined,
      paidApiOptInAt: isoDate(value.billing.paidApiOptInAt, `connections[${index}].billing.paidApiOptInAt`),
    },
  };
}

export function parseAgentConnectionValidationConfig(input: unknown): AgentConnectionValidationConfig {
  if (!isObject(input)) throw new Error('The validation configuration must be a JSON object.');
  const allowed = new Set(['connections']);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new Error(`The validation configuration contains unsupported field ${key}.`);
  }
  if (!Array.isArray(input.connections) || input.connections.length === 0 || input.connections.length > 20) {
    throw new Error('connections must contain 1 to 20 connections.');
  }
  const connections = input.connections.map(parseConnection);
  const ids = new Set<string>();
  for (const connection of connections) {
    if (ids.has(connection.id)) throw new Error(`Duplicate connection id ${connection.id}.`);
    ids.add(connection.id);
  }
  return { connections };
}

const sensitiveKey = /(?:authorization|api[-_]?key|credential|password|secret|token)/i;

function redactText(text: string, secrets: readonly string[]): string {
  let redacted = text.slice(0, 1000);
  for (const secret of secrets) {
    if (secret.length >= 4) redacted = redacted.split(secret).join('[redacted]');
  }
  return redacted
    .replace(/\b((?:api[-_]?key|access[-_]?token|auth[-_]?token|secret|password|credential)\s*[:=]\s*)[^\s,;"']{4,}/gi, '$1[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk|ghp|gho|ghu|ghs|ghr|xox[baprs]|AKIA|ASIA)[-_][A-Za-z0-9_=-]{8,}\b/g, '[redacted]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{8,}\b/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, '[redacted]');
}

function sanitizeText(value: unknown, secrets: readonly string[]): string {
  return redactText(String(value), secrets);
}

function collectSecrets(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env)
    .filter(([key, value]) => sensitiveKey.test(key) && typeof value === 'string' && value.length >= 4)
    .map(([, value]) => value as string);
}

function usageFromUpdate(value: unknown): UsageRecord | undefined {
  if (!isObject(value) || typeof value.used !== 'number' || typeof value.size !== 'number'
    || !Number.isFinite(value.used) || !Number.isFinite(value.size)) return undefined;
  const usage: UsageRecord = { used: value.used, size: value.size };
  if (isObject(value.cost) && typeof value.cost.amount === 'number' && Number.isFinite(value.cost.amount)
    && typeof value.cost.currency === 'string' && value.cost.currency) {
    usage.cost = { amount: value.cost.amount, currency: value.cost.currency };
  }
  return usage;
}

function agentText(value: unknown, secrets: readonly string[]): string | undefined {
  return typeof value === 'string' ? sanitizeText(value, secrets).slice(0, 200) : undefined;
}

function accountBillingSource(accounts: unknown): 'subscription' | 'api-credential' | 'unverified' {
  if (!Array.isArray(accounts)) return 'unverified';
  const activeText = accounts.filter(isObject)
    .filter((account) => account.active === true)
    .map((account) => [account.label, account.description].filter((part) => typeof part === 'string').join(' '))
    .filter(Boolean);
  if (!activeText.length) return 'unverified';
  if (activeText.some((text) => /\bapi[- ]?key\b|\bvertex(?:\s+ai)?\b|\bbedrock\b/i.test(text))) return 'api-credential';
  if (activeText.every((text) => /\bsubscription\b|\bclaude\s+(?:pro|max|team|enterprise)\b|\bchatgpt\b/i.test(text))) return 'subscription';
  return 'unverified';
}

function authMethods(value: unknown, secrets: readonly string[]): { id?: string; name?: string; type?: string }[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 20).map((method) => {
    if (!isObject(method)) return {};
    const id = agentText(method.id, secrets);
    const name = agentText(method.name, secrets);
    const type = agentText(method.type, secrets);
    return {
      ...(id ? { id } : {}),
      ...(name ? { name } : {}),
      ...(type ? { type } : {}),
    };
  });
}

function flattenedOptions(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isObject).flatMap((entry) => [
    entry,
    ...flattenedOptions(entry.options),
  ]);
}

function modelSelectionEvidence(created: unknown, secrets: readonly string[]): {
  currentValue?: string;
  availableModels: { value: string; name?: string; description?: string }[];
} {
  if (!isObject(created) || !Array.isArray(created.configOptions)) return { availableModels: [] };
  const modelOption = created.configOptions.filter(isObject).find((entry) => entry.id === 'model');
  if (!modelOption) return { availableModels: [] };
  const seen = new Set<string>();
  const availableModels = flattenedOptions(modelOption.options).flatMap((entry) => {
    const value = agentText(entry.value, secrets);
    if (!value || seen.has(value)) return [];
    seen.add(value);
    const name = agentText(entry.name, secrets);
    const description = agentText(entry.description, secrets);
    return [{
      value,
      ...(name ? { name } : {}),
      ...(description ? { description } : {}),
    }];
  }).slice(0, 100);
  const currentValue = agentText(modelOption.currentValue, secrets);
  return {
    ...(currentValue ? { currentValue } : {}),
    availableModels,
  };
}

function normalizedErrorMessage(message: string): string {
  return message.replace(/[_-]+/g, ' ');
}

function isAuthenticationFailureMessage(message: string): boolean {
  return /unauthenticated|not authenticated|unauthorized|auth(?:entication)? (?:missing|expired|required|failed|invalid)|invalid (?:api[- ]?key|token|credentials?)|\b401\b/i.test(normalizedErrorMessage(message));
}

function isAuthorizationFailureMessage(message: string): boolean {
  return /not authorized|forbidden|permission denied|access denied|\b403\b/i.test(normalizedErrorMessage(message));
}

function safeRpcErrorMessage(error: AcpRpcError): string {
  const text = error.message.toLowerCase();
  if (error.code === -32601 || text.includes('method not found')) {
    return 'ACP agent reports that the method is not supported; provider message omitted to avoid credential material.';
  }
  if (/auth|unauthorized|\b401\b/.test(text)) {
    return 'ACP agent reports an authentication or authorization failure; provider message omitted to avoid credential material.';
  }
  if (/rate.?limit|quota|insufficient/.test(text)) {
    return 'ACP agent reports a rate-limit or quota failure; provider message omitted to avoid credential material.';
  }
  return 'ACP agent returned a JSON-RPC error; provider message omitted to avoid credential material.';
}

function errorDetails(error: unknown, secrets: readonly string[]): { code?: number; message: string; data?: unknown } {
  if (error instanceof AcpRpcError) {
    return {
      code: error.code,
      message: safeRpcErrorMessage(error),
    };
  }
  return { message: sanitizeText(error instanceof Error ? error.message : error, secrets) };
}

async function validateOne(
  connection: AgentConnectionInput,
  options: Required<Pick<AgentValidationOptions, 'env' | 'heartbeatIntervalMs' | 'now'>> & Pick<AgentValidationOptions, 'onHeartbeat' | 'launchPolicy'>,
) {
  const profile = providerProfiles[connection.provider];
  const validationId = randomUUID();
  const secrets = collectSecrets(options.env);
  const logEntries: LogEntry[] = [];
  const reasons: Reason[] = [];
  let sequence = 0;
  let sessionId: string | undefined;
  const at = () => options.now().toISOString();
  const log = (event: string, extra: Partial<Omit<LogEntry, 'validationId' | 'sequence' | 'at' | 'connectionId' | 'provider' | 'event'>> = {}) => {
    logEntries.push({
      validationId,
      sequence: ++sequence,
      at: at(),
      connectionId: connection.id,
      provider: connection.provider,
      ...(sessionId ? { sessionId } : {}),
      event,
      ...extra,
    });
  };
  const reason = (code: string, detail: string) => {
    if (!reasons.some((item) => item.code === code)) reasons.push({ code, detail: sanitizeText(detail, secrets) });
  };
  const checkedAt = at();
  const capabilities = {
    authentication: {
      status: 'unverified' as CapabilityStatus,
      checkedAt,
      methods: [] as { id?: string; name?: string; type?: string }[],
      statusProbe: 'not-probed' as 'not-probed' | 'supported' | 'unsupported',
      logout: 'unsupported' as 'supported' | 'unsupported',
      state: null as string | null,
      accountCount: 0,
      billingSource: 'unverified' as 'subscription' | 'api-credential' | 'unverified' | 'not-applicable',
      detail: 'The harmless sample session has not authenticated yet.',
    },
    subscriptionAutomation: {
      status: 'unverified' as CapabilityStatus,
      checkedAt,
      detail: 'Subscription automation terms have not been verified for this account.',
      ...(connection.billing.subscriptionAutomation?.confirmedAt
        ? { confirmedAt: connection.billing.subscriptionAutomation.confirmedAt }
        : {}),
      ...(connection.billing.subscriptionAutomation?.reference
        ? { reference: connection.billing.subscriptionAutomation.reference }
        : {}),
    },
    quota: {
      status: 'unsupported' as CapabilityStatus,
      checkedAt,
      detail: 'ACP v1 does not expose provider account quota remaining. ADR-0009 requires PC Erwin to estimate usage with its own counter and treat provider limit errors as full until reset.',
    },
    sessionUsage: {
      status: 'unsupported' as CapabilityStatus,
      checkedAt,
      detail: 'No ACP session usage update has been observed.',
    },
    acp: {
      protocolVersion: null as number | null,
      agentInfo: null as null | { name?: string; title?: string; version?: string },
      loadSession: 'unsupported' as 'supported' | 'unsupported',
      sessionClose: 'unknown' as 'supported' | 'unsupported' | 'unknown',
      modelSelection: 'unverified' as 'verified' | 'unverified',
      availableModels: [] as { value: string; name?: string; description?: string }[],
    },
  };
  const sample = {
    initializationCompleted: false,
    sessionCreated: false,
    modelSelectionVerified: false,
    streaming: false,
    permissionRequest: 'not-requested' as 'not-requested' | 'exercised',
    permissionOutcome: null as string | null,
    cleanShutdown: false,
    heartbeats: 0,
    stopReason: null as string | null,
    usage: null as UsageRecord | null,
  };

  const billing = connection.billing;
  const childEnv = providerChildEnvironment(connection.provider, billing, options.env, connection.configHome);
  if (billing.choice === 'subscription') {
    const terms = billing.subscriptionAutomation;
    if (terms?.confirmed === true && terms.confirmedAt && terms.reference) {
      capabilities.subscriptionAutomation = {
        status: 'operator-attested',
        checkedAt,
        detail: 'Operator attested that subscription automation terms support this account use; the validator records but cannot independently verify legal terms.',
        confirmedAt: terms.confirmedAt,
        reference: terms.reference,
      };
    } else {
      reason('subscription-terms-unverified', 'Subscription use requires operator-verified automation terms with a date and reference.');
    }
  } else {
    capabilities.subscriptionAutomation = {
      status: 'not-applicable',
      checkedAt,
      detail: 'Subscription automation terms do not apply because the operator chose paid API access.',
    };
    capabilities.authentication.billingSource = 'not-applicable';
    if (billing.paidApiOptIn !== true || !billing.paidApiOptInAt) {
      reason('paid-api-opt-in-required', 'Paid API access requires explicit opt-in with a date.');
    } else if (!profile.apiCredentialKeys.some((key) => typeof options.env[key] === 'string' && options.env[key])) {
      reason('paid-api-credential-missing', 'The chosen provider API credential is not present in the environment.');
    }
  }

  let workspace = resolve(connection.workspace ?? options.launchPolicy?.allowedWorkspaces[0] ?? process.cwd());
  let launchCommand = connection.command ?? profile.defaultCommand;
  let launchArgs = connection.args ?? [];
  let launchEnv = childEnv;
  if (options.launchPolicy) {
    try {
      const resolved = await resolveAdapterLaunch(connection, options.launchPolicy, {
        verifyBinaryOnDisk: reasons.length === 0,
      });
      launchCommand = resolved.command;
      launchArgs = resolved.args;
      if (resolved.workspace !== undefined) workspace = resolved.workspace;
      launchEnv = providerChildEnvironment(connection.provider, billing, options.env, resolved.configHome);
    } catch (error) {
      if (error instanceof AdapterLaunchPolicyError) {
        reason(error.code, error.message);
      } else {
        throw error;
      }
    }
  } else {
    try {
      const workspaceInfo = await stat(workspace);
      if (!workspaceInfo.isDirectory()) reason('workspace-unavailable', 'The validation workspace is not a directory.');
    } catch {
      reason('workspace-unavailable', 'The validation workspace does not exist or cannot be read.');
    }
  }

  let client: AcpClient | undefined;
  let closeSupported = false;
  let closeSucceeded = false;
  let shutdownForced = false;
  let processExited = false;
  const heartbeat = (method: string, phase: ValidationHeartbeat['phase']) => {
    sample.heartbeats++;
    options.onHeartbeat?.({
      validationId,
      connectionId: connection.id,
      provider: connection.provider,
      method,
      phase,
      at: at(),
    });
  };
  const requestWithHeartbeat = async (activeClient: AcpClient, method: string, params: unknown) => {
    heartbeat(method, 'start');
    const interval = setInterval(() => heartbeat(method, 'waiting'), options.heartbeatIntervalMs);
    interval.unref();
    try {
      return await activeClient.request(method, params);
    } finally {
      clearInterval(interval);
      heartbeat(method, 'finish');
    }
  };
  const recordError = (method: string, error: unknown) => {
    const details = errorDetails(error, secrets);
    log('error', {
      correlation: { method },
      error: details,
    });
    return details;
  };

  if (reasons.length === 0) {
    let stage = 'spawn';
    try {
      client = await AcpClient.start({
        telemetryRole: 'validation',
        telemetryProvider: connection.provider,
        command: launchCommand,
        args: launchArgs,
        cwd: workspace,
        env: launchEnv,
        onNotification: (method, params) => {
          if (method !== 'session/update' || !isObject(params)) return;
          const update = isObject(params.update) ? params.update : undefined;
          const updateType = typeof update?.sessionUpdate === 'string' ? update.sessionUpdate : 'unknown';
          if (updateType === 'agent_message_chunk') sample.streaming = true;
          if (updateType === 'usage_update') {
            const usage = usageFromUpdate(update);
            if (usage) sample.usage = usage;
          }
          log('session-update', {
            correlation: { updateType },
            ...(sample.usage ? { usage: sample.usage } : {}),
          });
        },
        onStderr: (line) => log('agent-stderr', { detail: `ACP agent wrote ${line.length} stderr characters; content omitted to avoid credential material.` }),
        permissionHandler: (params) => {
          sample.permissionRequest = 'exercised';
          const permission = isObject(params) ? params : {};
          const optionsList = Array.isArray(permission.options) ? permission.options : [];
          const choices = optionsList.filter(isObject).map((option) => ({
            optionId: typeof option.optionId === 'string' ? option.optionId : '',
            kind: typeof option.kind === 'string' ? option.kind : '',
          })).filter((option) => option.optionId);
          const reject = choices.find((option) => option.kind === 'reject_once')
            ?? choices.find((option) => option.kind === 'reject_always');
          sample.permissionOutcome = reject?.kind ?? 'cancelled';
          const toolCallId = isObject(permission.toolCall) && typeof permission.toolCall.toolCallId === 'string'
            ? permission.toolCall.toolCallId
            : undefined;
          log('permission-request', {
            correlation: {
              policy: reject ? 'reject-once' : 'cancelled',
              ...(toolCallId ? { toolCallId } : {}),
              optionKinds: choices.map((option) => option.kind).sort(),
            },
          });
          return reject
            ? { outcome: 'selected', optionId: reject.optionId }
            : { outcome: 'cancelled' };
        },
      });
      stage = 'initialize';
      const initialize = await requestWithHeartbeat(client, 'initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: 'pc-erwin', title: 'Project Commander Erwin', version: '0.1.0' },
      });
      sample.initializationCompleted = true;
      log('process-started', { detail: `${profile.displayName} ACP adapter ${basename(connection.command ?? profile.defaultCommand)} started.` });
      const init = isObject(initialize) ? initialize : {};
      const protocolVersion = typeof init.protocolVersion === 'number' ? init.protocolVersion : null;
      const agentCapabilities = isObject(init.agentCapabilities) ? init.agentCapabilities : {};
      const sessionCapabilities = isObject(agentCapabilities.sessionCapabilities) ? agentCapabilities.sessionCapabilities : {};
      const info = isObject(init.agentInfo) ? init.agentInfo : {};
      const agentName = agentText(info.name, secrets);
      const agentTitle = agentText(info.title, secrets);
      const agentVersion = agentText(info.version, secrets);
      capabilities.acp = {
        protocolVersion,
        agentInfo: {
          ...(agentName ? { name: agentName } : {}),
          ...(agentTitle ? { title: agentTitle } : {}),
          ...(agentVersion ? { version: agentVersion } : {}),
        },
        loadSession: agentCapabilities.loadSession === true ? 'supported' : 'unsupported',
        sessionClose: isObject(sessionCapabilities.close) ? 'supported' : 'unsupported',
        modelSelection: 'unverified',
        availableModels: [],
      };
      capabilities.authentication.methods = authMethods(init.authMethods, secrets);
      closeSupported = capabilities.acp.sessionClose === 'supported';
      log('initialize', {
        correlation: { method: 'initialize', protocolVersion },
        detail: 'ACP initialization completed.',
      });
      if (protocolVersion !== 1) reason('unsupported-acp-protocol', 'The agent did not agree to ACP protocol version 1.');

      const authCapabilities = isObject(agentCapabilities.auth) ? agentCapabilities.auth : {};
      capabilities.authentication.logout = isObject(authCapabilities.logout) ? 'supported' : 'unsupported';
      if (isObject(authCapabilities.status)) {
        try {
          stage = 'auth/status';
          const authStatus = await requestWithHeartbeat(client, 'auth/status', {});
          const statusObject = isObject(authStatus) ? authStatus : {};
          const rawState = typeof statusObject.state === 'string' ? statusObject.state : 'unknown';
          const state = ['authenticated', 'unauthenticated', 'not_required', 'unknown'].includes(rawState) ? rawState : 'unknown';
          const accounts = Array.isArray(statusObject.accounts) ? statusObject.accounts : [];
          const accountCount = accounts.length;
          if (billing.choice === 'subscription') capabilities.authentication.billingSource = accountBillingSource(accounts);
          capabilities.authentication = {
            ...capabilities.authentication,
            statusProbe: 'supported',
            state,
            accountCount,
            detail: state === 'authenticated' || state === 'not_required'
              ? 'ACP reports that authentication is available; account display fields were not recorded.'
              : 'ACP cannot confirm usable authentication for the configured account.',
          };
          log('auth-status', {
            correlation: { method: 'auth/status', state, accountCount },
            detail: 'ACP authentication status checked without recording account display fields.',
          });
          if (state === 'unauthenticated') {
            reason('authentication-unverified', 'ACP reports that the configured account is unauthenticated.');
            throw new Error('ACP reports authentication is required.');
          }
        } catch (error) {
          const details = errorDetails(error, secrets);
          if (details.code === -32601) {
            capabilities.authentication = {
              ...capabilities.authentication,
              statusProbe: 'unsupported',
              detail: 'ACP does not support the advertised authentication status method; session creation remains the authentication probe.',
            };
            log('auth-status-unsupported', {
              correlation: { method: 'auth/status' },
              error: details,
            });
          } else {
            if (!reasons.some(({ code }) => code === 'authentication-unverified')) {
              reason('authentication-status-failed', 'The advertised ACP authentication status check failed.');
            }
            throw error;
          }
        }
      } else {
        capabilities.authentication = {
          ...capabilities.authentication,
          statusProbe: 'unsupported',
          detail: 'ACP does not advertise the optional authentication status method; session creation remains the authentication probe.',
        };
        log('auth-status-unsupported', {
          correlation: { method: 'auth/status', advertised: false },
        });
      }

      if (billing.choice === 'subscription') {
        stage = 'billing-source';
        if (capabilities.authentication.billingSource === 'api-credential') {
          reason('subscription-billing-source-mismatch', 'ACP reports an active API credential while the operator chose subscription billing.');
          throw new Error('Subscription validation stopped before using an API credential.');
        }
        if (capabilities.authentication.billingSource !== 'subscription') {
          reason('subscription-billing-source-unverified', 'ACP could not confirm that the active account uses subscription billing.');
          throw new Error('Subscription validation stopped because the billing source is unverified.');
        }
      }

      stage = 'session/new';
      const created = await requestWithHeartbeat(client, 'session/new', { cwd: workspace, mcpServers: [] });
      if (!isObject(created) || typeof created.sessionId !== 'string' || !created.sessionId) {
        throw new Error('ACP session/new did not return a session id.');
      }
      sessionId = created.sessionId;
      sample.sessionCreated = true;
      capabilities.authentication = {
        ...capabilities.authentication,
        status: 'verified',
        detail: 'ACP accepted a new session for the configured account; no credential material was recorded.',
      };
      log('session-created', { correlation: { method: 'session/new' }, detail: 'ACP session creation completed.' });

      stage = 'session/set_config_option';
      const modelEvidence = modelSelectionEvidence(created, secrets);
      if (!modelEvidence.currentValue || !modelEvidence.availableModels.length) {
        log('model-selection-unsupported', {
          correlation: { method: 'session/set_config_option' },
          detail: 'ACP did not expose selectable model evidence; the account remains connected but no executable assignment rows are offered.',
        });
      } else {
        try {
          await requestWithHeartbeat(client, 'session/set_config_option', {
            sessionId,
            configId: 'model',
            value: modelEvidence.currentValue,
          });
          sample.modelSelectionVerified = true;
          capabilities.acp = {
            ...capabilities.acp,
            modelSelection: 'verified',
            availableModels: modelEvidence.availableModels,
          };
          log('model-selection-verified', {
            correlation: { method: 'session/set_config_option', modelCount: modelEvidence.availableModels.length },
            detail: 'ACP accepted session model selection without recording credential material.',
          });
        } catch (error) {
          recordError('session/set_config_option', error);
          log('model-selection-unsupported', {
            correlation: { method: 'session/set_config_option' },
            detail: 'ACP rejected session model selection; the account remains connected but no executable assignment rows are offered.',
          });
        }
      }

      stage = 'session/prompt';
      const prompt = await requestWithHeartbeat(client, 'session/prompt', {
        sessionId,
        prompt: [{
          type: 'text',
          text: 'This is a harmless PC Erwin connection validation. Use your normal shell or command tool once to run exactly `printf pc-erwin-acp-validation` so the client can validate permission handling. Do not inspect or modify files. If permission is denied, reply that validation completed without running the command.',
        }],
      });
      if (isObject(prompt) && typeof prompt.stopReason === 'string') sample.stopReason = prompt.stopReason;
      log('sample-prompt-finished', {
        correlation: { method: 'session/prompt', stopReason: sample.stopReason },
        detail: 'Harmless ACP sample prompt completed.',
      });
    } catch (error) {
      const method = stage;
      const rawMessage = error instanceof Error ? error.message : String(error);
      const details = recordError(method, error);
      if (error instanceof NativeRuntimeError) {
        reason('native-runtime-isolation-unavailable', 'The dedicated offline adapter runtime cannot be verified or the configured account needs unsupported live credential/network access. No host adapter was started.');
      } else if (method === 'spawn' || (method === 'initialize' && /spawn|ENOENT|input is closed|exited before answering|EPIPE/i.test(details.message))) {
        reason('agent-command-unavailable', 'The configured ACP adapter command could not be started.');
      } else if (method === 'auth/status' || method === 'billing-source') {
        // The nested authentication and billing-source checks already recorded the precise failure.
      } else if ((method === 'session/new' || method === 'session/prompt') && isAuthorizationFailureMessage(rawMessage)) {
        reason('agent-authorization-failed', 'ACP reported that the signed-in account is not authorized for the sample operation or model.');
      } else if (method === 'session/new' && isAuthenticationFailureMessage(rawMessage)) {
        reason('authentication-unverified', 'ACP rejected the sample session because authentication is missing or expired.');
      } else if (method === 'session/prompt' && isAuthenticationFailureMessage(rawMessage)) {
        capabilities.authentication = {
          ...capabilities.authentication,
          status: 'unverified',
          detail: 'The sample prompt reported that authentication is missing or expired.',
        };
        reason('authentication-unverified', 'ACP rejected the sample prompt because authentication is missing or expired.');
      } else if (method === 'session/prompt') {
        reason('sample-prompt-failed', 'The harmless ACP sample prompt failed.');
      } else {
        reason(`${method}-failed`, `ACP ${method} failed.`);
      }
    }
  }

  if (client) {
    if (sessionId && closeSupported) {
      try {
        await requestWithHeartbeat(client, 'session/close', { sessionId });
        closeSucceeded = true;
        log('session-closed', { correlation: { method: 'session/close' }, detail: 'ACP session close completed.' });
      } catch (error) {
        const details = recordError('session/close', error);
        if (details.code === -32002) {
          closeSucceeded = true;
          log('session-closed', { correlation: { method: 'session/close', unknownSession: true } });
        } else {
          reason('session-close-failed', 'ACP session close failed.');
        }
      }
    } else if (sessionId && !closeSupported) {
      log('session-close-unsupported', { detail: 'session/close was not called because the agent did not advertise it.' });
    }
    const shutdown = await client.shutdown();
    shutdownForced = shutdown.forced;
    processExited = shutdown.exit.code !== null || shutdown.exit.signal !== null;
    const gracefulExit = shutdown.exit.code === 0 && shutdown.exit.signal === null;
    sample.cleanShutdown = processExited && gracefulExit && !shutdownForced && (!sessionId || !closeSupported || closeSucceeded);
    log('process-shutdown', {
      correlation: {
        exitCode: shutdown.exit.code,
        signal: shutdown.exit.signal,
        forced: shutdown.forced,
      },
      detail: shutdown.forced ? 'ACP agent required a forced shutdown.' : 'ACP agent process shut down.',
    });
  }

  capabilities.quota = {
    ...capabilities.quota,
    checkedAt: at(),
  };
  if (sample.usage) {
    capabilities.sessionUsage = {
      status: 'supported',
      checkedAt: at(),
      detail: 'ACP streams session token usage and cost. This is session usage visibility, not provider account quota remaining.',
    };
  } else if (sample.initializationCompleted) {
    capabilities.sessionUsage = {
      status: 'unsupported',
      checkedAt: at(),
      detail: 'The sample session did not expose usage_update.',
    };
  }
  if (sample.initializationCompleted && !sample.streaming) reason('streaming-not-observed', 'The sample session did not stream an agent message update.');
  if (sample.stopReason && sample.permissionRequest === 'not-requested') {
    reason('permission-request-not-observed', 'The sample session completed without exercising an ACP permission request.');
  }
  if (sample.initializationCompleted && sample.stopReason !== 'end_turn' && !reasons.some(({ code }) => code === 'sample-prompt-failed')) {
    reason('sample-prompt-incomplete', sample.stopReason
      ? `The sample prompt stopped with ${sample.stopReason} rather than completing the turn.`
      : 'The sample prompt did not return a stop reason.');
  }
  if (sample.initializationCompleted && !sample.cleanShutdown) reason('clean-shutdown-failed', 'The validation session or agent process did not shut down cleanly.');
  if (sample.sessionCreated && capabilities.authentication.status !== 'verified') {
    reason('authentication-unverified', 'The connection authentication could not be verified.');
  }

  const status = reasons.length === 0 ? 'available' : 'unavailable';
  const validatedAt = at();
  log('validation-finished', { detail: `Connection validation finished with status ${status}.` });
  return {
    validationId,
    connectionId: connection.id,
    provider: connection.provider,
    accountAlias: connection.accountAlias,
    status,
    validatedAt,
    billing: {
      effectiveChoice: billing.choice,
      paidApiOptIn: billing.choice === 'paid-api' ? billing.paidApiOptIn === true : false,
      ...(billing.paidApiOptInAt ? { paidApiOptInAt: billing.paidApiOptInAt } : {}),
    },
    capabilities,
    sample,
    unavailableReasons: reasons,
    log: logEntries,
  };
}

export async function validateAgentConnections(
  input: unknown,
  options: AgentValidationOptions = {},
) {
  const config = parseAgentConnectionValidationConfig(input);
  const environment = options.env ?? process.env;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 5_000;
  if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1 || heartbeatIntervalMs > 60_000) {
    throw new Error('heartbeatIntervalMs must be an integer between 1 and 60000.');
  }
  const shared = {
    env: environment,
    heartbeatIntervalMs,
    now: options.now ?? (() => new Date()),
    onHeartbeat: options.onHeartbeat,
    launchPolicy: options.launchPolicy,
  };
  const connections = [];
  for (const connection of config.connections) {
    connections.push(await validateOne(connection, shared));
  }
  return {
    version: 1,
    validatedAt: shared.now().toISOString(),
    connections,
  };
}
