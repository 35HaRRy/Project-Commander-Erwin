import { emitTelemetry } from './telemetry.js';

/** A portable, JSON-serializable policy. Keep released definitions immutable; add a
 * new registry version instead of editing an existing one. Project assignments
 * select a model/account, never a replacement permission or budget policy. */
export const roleContractVersion = '1.0.0' as const;
export type RoleContractVersion = typeof roleContractVersion;
export type AgentRole = 'planner' | 'implementer' | 'reviewer' | 'test-writer';
type Provider = 'claude-code' | 'codex';
type Tier = 'cheap' | 'mid' | 'top';
export type RoleToolAction = 'Read' | 'Write' | 'Exec' | 'Fetch';
type HostTool = 'fs/read_text_file' | 'fs/write_text_file' | 'session/request_permission';
type Reason = 'version-invalid' | 'definition-invalid' | 'model-invalid' | 'tool-denied' | 'nesting-denied' | 'input-schema-invalid'
  | 'output-schema-invalid' | 'budget-unavailable' | 'prompt-limit' | 'tool-limit' | 'context-limit' | 'output-limit' | 'cost-limit' | 'stop-limit' | 'time-limit';

export interface RoleContract {
  readonly version: RoleContractVersion;
  readonly role: AgentRole;
  readonly model: { readonly providers: readonly Provider[]; readonly minimumTier: Tier; readonly selection: 'lead-pinned' | 'configured-claude'; readonly configuredModel?: 'Sonnet' };
  readonly tools: readonly HostTool[];
  readonly allowedActions: readonly RoleToolAction[];
  readonly writeScope: 'task-spec-artifacts' | 'plan-intended-files' | 'none' | 'task-acceptance-tests';
  readonly maxNestingDepth: 0;
  readonly budget: {
    readonly requiresStepReservation: true;
    readonly maxPrompts: number;
    readonly maxToolRequests: number;
    readonly maxContextTokens: number;
    readonly maxOutputChars: number;
    readonly promptTimeoutMs: number;
  };
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema: Readonly<Record<string, unknown>>;
  readonly acceptanceChecks: readonly string[];
  readonly stop: { readonly success: 'end_turn'; readonly otherwise: 'reject-and-escalate-to-lead' };
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value)) freeze(entry);
    Object.freeze(value);
  }
  return value;
}

function contract(role: AgentRole, fields: Pick<RoleContract, 'writeScope' | 'inputSchema' | 'outputSchema' | 'acceptanceChecks'>): RoleContract {
  const readonly = role === 'reviewer';
  const writer = role === 'test-writer';
  const implementer = role === 'implementer';
  return freeze({
    version: roleContractVersion, role,
    model: { providers: writer ? ['claude-code'] : ['claude-code', 'codex'], minimumTier: implementer ? 'cheap' : 'mid',
      selection: writer ? 'configured-claude' : 'lead-pinned', ...(writer ? { configuredModel: 'Sonnet' as const } : {}) },
    tools: readonly ? ['fs/read_text_file', 'session/request_permission'] : ['fs/read_text_file', 'fs/write_text_file', 'session/request_permission'],
    allowedActions: readonly ? ['Read'] : ['Read', 'Write'],
    ...fields, maxNestingDepth: 0,
    budget: { requiresStepReservation: true, maxPrompts: implementer ? 2 : 1, maxToolRequests: 1_000,
      maxContextTokens: 500_000, maxOutputChars: 1_000_000, promptTimeoutMs: implementer || readonly ? 240_000 : 120_000 },
    stop: { success: 'end_turn', otherwise: 'reject-and-escalate-to-lead' },
  });
}

const definitions = freeze({
  planner: contract('planner', {
    writeScope: 'task-spec-artifacts',
    inputSchema: { type: 'object', required: ['jiraKey', 'prompt'], properties: { jiraKey: { type: 'string' }, prompt: { type: 'string' } } },
    outputSchema: { type: 'object', additionalProperties: false, required: ['specification', 'acceptanceCriteria', 'subtasks', 'intendedFiles'],
      properties: { specification: { type: 'string' }, acceptanceCriteria: { type: 'array' }, subtasks: { type: 'array' }, intendedFiles: { type: 'array' } } },
    acceptanceChecks: ['validatePlannerOutput', 'assertExecutableSubtaskGraph', 'assertPlanUsesStandards', 'assertTaskPlanUsesRequiredFiles'],
  }),
  implementer: contract('implementer', {
    writeScope: 'plan-intended-files',
    inputSchema: { type: 'object', required: ['prompts', 'writeScope'], properties: { prompts: { type: 'array', minItems: 1, maxItems: 2 }, writeScope: { type: 'array' } } },
    outputSchema: { type: 'object', required: ['phase', 'responseText', 'stopReason'], properties: { phase: { enum: ['red', 'green'] }, responseText: { type: 'string' }, stopReason: { const: 'end_turn' } } },
    acceptanceChecks: ['assertWriteScope', 'verifyCheckpoint', 'dependencyApproval'],
  }),
  reviewer: contract('reviewer', {
    writeScope: 'none',
    inputSchema: { type: 'object', required: ['request'], properties: { request: { type: 'object', required: ['target', 'round', 'specification', 'acceptanceCriteria', 'ciEvidence'] } } },
    outputSchema: { type: 'object', additionalProperties: false, required: ['summary', 'findings'], properties: { summary: { type: 'string' }, findings: { type: 'array' } } },
    acceptanceChecks: ['validateCodexReviewOutput', 'assertWorkspaceUnchanged', 'assertReviewedHeadCurrent', 'assertReviewStillAuthorized'],
  }),
  'test-writer': contract('test-writer', {
    writeScope: 'task-acceptance-tests',
    inputSchema: { type: 'object', required: ['jiraKey', 'prompt'], properties: { jiraKey: { type: 'string' }, prompt: { type: 'string' } } },
    outputSchema: { type: 'object', additionalProperties: false, required: ['failingTests'], properties: { failingTests: { type: 'array' } } },
    acceptanceChecks: ['validateAcceptanceTestPath', 'catalogFromWrites', 'verifyAcceptanceTestBuild'],
  }),
} satisfies Record<AgentRole, RoleContract>);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class RoleContractError extends Error {
  constructor(readonly reason: Reason) {
    super(`Role contract rejected: ${reason}${reason === 'output-schema-invalid' ? ' (malformed output or unsupported field)' : ''}.`);
    this.name = 'RoleContractError';
  }
}

function reject(role: AgentRole | undefined, reason: Reason): never {
  emitTelemetry('lead.role.rejected', { role, roleVersion: roleContractVersion, roleReason: reason, outcome: 'rejected' });
  throw new RoleContractError(reason);
}

export function resolvePinnedRoleVersion(assignment: unknown, role: AgentRole = 'planner'): RoleContractVersion {
  // Old immutable assignment pins predate #171. They use the initial baseline
  // rather than the latest definition on a later worker upgrade.
  const version = isObject(assignment) && Object.hasOwn(assignment, 'roleContractVersion') ? assignment.roleContractVersion : '1.0.0';
  if (version !== roleContractVersion) reject(role, 'version-invalid');
  return version as RoleContractVersion;
}

export function getRoleContract(role: AgentRole, version: unknown = roleContractVersion): RoleContract {
  if (!Object.hasOwn(definitions, role)) reject(undefined, 'definition-invalid');
  if (version !== roleContractVersion) reject(role, 'version-invalid');
  return definitions[role];
}

// A portable snapshot read back from JSON must match every field of the exact
// released definition. Compare against the bounded trusted shape (not an
// unbounded recursive walk of attacker-supplied data), then use the frozen
// registry object rather than caller-owned mutable properties.
function matchesDefinition(observed: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    return Array.isArray(observed) && observed.length === expected.length
      && expected.every((item, index) => matchesDefinition(observed[index], item));
  }
  if (isObject(expected)) {
    return isObject(observed) && Object.keys(observed).length === Object.keys(expected).length
      && Object.entries(expected).every(([key, value]) => Object.hasOwn(observed, key) && matchesDefinition(observed[key], value));
  }
  return observed === expected;
}

export function validateRoleDefinition(candidate: unknown): RoleContract {
  if (!isObject(candidate) || typeof candidate.role !== 'string' || !Object.hasOwn(definitions, candidate.role)) reject(undefined, 'definition-invalid');
  const canonical = getRoleContract(candidate.role as AgentRole, candidate.version);
  if (!Object.is(candidate, canonical) && !matchesDefinition(candidate, canonical)) reject(canonical.role, 'definition-invalid');
  return canonical;
}

const tiers: readonly Tier[] = ['cheap', 'mid', 'top'];
export interface RoleLaunchRequest {
  provider: Provider;
  model?: string;
  tier?: Tier;
  promptCount: number;
  nestingDepth?: number;
  tools?: readonly string[];
  reservedCostMicros?: number;
  requireReservation?: boolean;
}

/** Used by the Lead's account resolver and runner before spawn. Actual selected
 * model is separately verified through ACP by ensureAcpModelSelection. */
export function validateRoleLaunch(definition: RoleContract, request: RoleLaunchRequest): void {
  definition = validateRoleDefinition(definition);
  const { role } = definition;
  if (!definition.model.providers.includes(request.provider)
    || (request.model !== undefined && (typeof request.model !== 'string' || !request.model.trim() || request.model.length > 500))
    || (request.tier !== undefined && (tiers.indexOf(request.tier) < tiers.indexOf(definition.model.minimumTier)))) reject(role, 'model-invalid');
  if (!Number.isSafeInteger(request.promptCount) || request.promptCount < 1 || request.promptCount > definition.budget.maxPrompts) reject(role, 'prompt-limit');
  if ((request.nestingDepth ?? 0) !== definition.maxNestingDepth) reject(role, 'nesting-denied');
  if (request.tools?.some((tool) => !definition.tools.includes(tool as HostTool))) reject(role, 'tool-denied');
  if ((request.requireReservation || request.reservedCostMicros !== undefined)
    && (!Number.isSafeInteger(request.reservedCostMicros) || request.reservedCostMicros! < 0)) reject(role, 'budget-unavailable');
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 1_000_000 && !value.includes('\0');
}

export function validateRoleInput(definition: RoleContract, input: unknown): void {
  definition = validateRoleDefinition(definition);
  const { role } = definition;
  if (!isObject(input)) reject(role, 'input-schema-invalid');
  if (role === 'planner' || role === 'test-writer') {
    if (typeof input.jiraKey !== 'string' || !/^[A-Z][A-Z0-9_-]{0,79}-[1-9][0-9]*$/.test(input.jiraKey) || !text(input.prompt)) reject(role, 'input-schema-invalid');
  } else if (role === 'implementer') {
    if (!Array.isArray(input.prompts) || !input.prompts.length || input.prompts.length > definition.budget.maxPrompts
      || input.prompts.some(p => !isObject(p) || !['red', 'green'].includes(String(p.phase)) || !text(p.text))
      || new Set(input.prompts.map(p => p.phase)).size !== input.prompts.length
      || (input.prompts.length === 2 && (input.prompts[0].phase !== 'red' || input.prompts[1].phase !== 'green'))
      || !Array.isArray(input.writeScope) || !input.writeScope.length || input.writeScope.some(p => !text(p))) reject(role, 'input-schema-invalid');
  } else if (role === 'reviewer') {
    const request = input.request;
    if (!isObject(request) || !isObject(request.target) || !Number.isSafeInteger(request.target.number) || Number(request.target.number) < 1
      || !Number.isSafeInteger(request.round) || Number(request.round) < 1 || !text(request.specification)
      || !Array.isArray(request.acceptanceCriteria) || !request.acceptanceCriteria.length || request.acceptanceCriteria.some(p => !text(p))
      || !isObject(request.ciEvidence)) reject(role, 'input-schema-invalid');
  }
}

/** Native provider options are set by the Lead, not copied from Project data.
 * Read-only native tools prevent direct writes; scoped Planner artifact writes
 * are serviced/staged by the host ACP handler instead. */
export function roleSessionMetadata(definition: RoleContract, provider: Provider, effort?: 'medium' | 'high') {
  definition = validateRoleDefinition(definition);
  const readOnly = definition.role === 'planner' || definition.role === 'reviewer';
  const forbidden = ['Bash', 'NotebookEdit', 'Task', 'Agent', 'WebFetch', 'WebSearch', ...(readOnly ? ['Edit', 'MultiEdit', 'Write'] : [])];
  return {
    ...(provider === 'claude-code' ? {
      claudeCode: { options: {
        tools: readOnly ? ['Read', 'Glob', 'Grep'] : ['Read', 'Glob', 'Grep', 'Edit', 'MultiEdit', 'Write'],
        disallowedTools: forbidden, settingSources: [], persistSession: false,
      } },
    } : {
      codex: { sandbox: readOnly ? 'read-only' : 'workspace-write', approvalPolicy: 'never', ephemeral: true,
        config: { features: { multi_agent: false }, web_search: 'disabled', project_doc_max_bytes: 0, project_doc_fallback_filenames: [], sandbox_workspace_write: { network_access: false }, ...(effort ? { model_reasoning_effort: effort } : {}) } },
    }),
  };
}

/** #174's permission precedence must intersect every request with this
 * immutable ceiling before considering Project allow/ask rules. Write is still
 * limited to the definition's path scope. Unknown actions fail closed. */
export function roleAllowsAction(definition: RoleContract, action: unknown): boolean {
  definition = validateRoleDefinition(definition);
  return typeof action === 'string' && definition.allowedActions.includes(action as RoleToolAction);
}

export function roleClientCapabilities(definition: RoleContract) {
  definition = validateRoleDefinition(definition);
  return { fs: { readTextFile: definition.tools.includes('fs/read_text_file'), writeTextFile: definition.tools.includes('fs/write_text_file') }, terminal: false };
}

/** Tracks one ACP session. Cumulative usage samples are limits, not billable
 * events. The existing Lead budget reservation/settlement remains authoritative. */
export class RoleSessionGuard {
  private prompts = 0;
  private tools = 0;
  private outputChars = 0;
  private failure?: RoleContractError;
  readonly contract: RoleContract;
  constructor(contract: RoleContract, readonly reservedCostMicros?: number) {
    this.contract = validateRoleDefinition(contract);
  }

  private fail(reason: Reason): never {
    if (!this.failure) {
      this.failure = new RoleContractError(reason);
      emitTelemetry('lead.role.rejected', { role: this.contract.role, roleVersion: this.contract.version, roleReason: reason, outcome: 'rejected' });
    }
    throw this.failure;
  }

  assertActive(): void { if (this.failure) throw this.failure; }
  beginPrompt(): void {
    this.assertActive();
    if (++this.prompts > this.contract.budget.maxPrompts) this.fail('prompt-limit');
  }

  rejectPolicyTool(): never { return this.fail('tool-denied'); }

  recordDeniedTool(): void {
    emitTelemetry('lead.role.rejected', { role: this.contract.role, roleVersion: this.contract.version, roleReason: 'tool-denied', outcome: 'rejected' });
  }

  authorizeTool(method: string): boolean {
    this.assertActive();
    if (++this.tools > this.contract.budget.maxToolRequests) this.fail('tool-limit');
    const allowed = this.contract.tools.includes(method as HostTool);
    if (!allowed) this.recordDeniedTool();
    return allowed;
  }

  observeUpdate(value: unknown): void {
    this.assertActive();
    if (!isObject(value)) return;
    if (value.sessionUpdate === 'agent_message_chunk') {
      const content = value.content;
      const count = (part: unknown): number => typeof part === 'string' ? part.length
        : Array.isArray(part) ? part.reduce<number>((n, item) => n + count(item), 0)
          : isObject(part) && part.type === 'text' && typeof part.text === 'string' ? part.text.length : 0;
      this.outputChars += count(content);
      if (this.outputChars > this.contract.budget.maxOutputChars) this.fail('output-limit');
    }
    if (value.sessionUpdate === 'usage_update') {
      if (typeof value.used === 'number' && (!Number.isSafeInteger(value.used) || value.used < 0 || value.used > this.contract.budget.maxContextTokens)) this.fail('context-limit');
      const cost = value.cost;
      if (this.reservedCostMicros !== undefined && isObject(cost) && cost.currency === 'USD' && typeof cost.amount === 'number'
        && (!Number.isFinite(cost.amount) || cost.amount < 0 || Math.ceil(cost.amount * 1_000_000) > this.reservedCostMicros)) this.fail('cost-limit');
    }
  }

  promptTimedOut(): never { return this.fail('time-limit'); }

  finishPrompt(result: unknown): void {
    this.assertActive();
    if (!isObject(result) || result.stopReason !== this.contract.stop.success) this.fail('stop-limit');
  }

  validateOutput<T>(validator: () => T): T {
    this.assertActive();
    try { return validator(); }
    catch {
      // Validator exceptions can contain arbitrary provider-supplied paths or
      // keys. Persist/export only a stable reason, never the rejected payload.
      this.fail('output-schema-invalid');
    }
  }
}
