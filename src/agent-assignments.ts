import { getRoleContract } from './role-contract.js';
import type { AgentProvider } from './acp-validation.js';
import { combineModelPolicies, modelPolicyViolations } from './provider-policy.js';
import type { ReviewAuthorization } from './review-consent.js';

export const assignmentRoles = ['planner', 'implementer', 'reviewer'] as const;
export type AssignmentRole = (typeof assignmentRoles)[number];
export type AssignmentSource = 'default' | 'global' | 'project';
export type ModelTier = 'cheap' | 'mid' | 'top';

export interface RoleAssignment {
  agent: AgentProvider;
  model: string;
  accountAlias: string | null;
}

export type RoleAssignmentMap = Record<AssignmentRole, RoleAssignment>;
export type RoleAssignmentOverrides = Partial<Record<AssignmentRole, RoleAssignment>>;

export interface AssignmentVersionSnapshot {
  versionId: string;
  assignments: RoleAssignmentOverrides;
  projectPolicy?: ProjectPolicy | null;
}

export interface EffectiveRoleAssignment extends RoleAssignment {
  role: AssignmentRole;
  source: AssignmentSource;
  sourceVersionId: string | null;
  modelProvider: string;
  /** The assigned Reviewer, when intake had to pin a substitute. */
  configured?: RoleAssignment;
}

export type EffectiveAssignmentMap = Record<AssignmentRole, EffectiveRoleAssignment>;

export interface ProjectPolicy {
  missing?: boolean;
  confidential?: boolean;
  permittedProviders?: string[];
}

export interface AssignmentValidationIssue {
  code: string;
  role?: AssignmentRole;
  detail: string;
}

export interface AssignmentValidationResult {
  status: 'valid' | 'invalid';
  issues: AssignmentValidationIssue[];
}

export interface AssignmentAccountEvidence {
  accountId: string;
  provider: AgentProvider;
  accountAlias: string;
  connectionState: 'available' | 'unavailable' | 'disconnected';
  validationStatus: 'available' | 'unavailable';
  capabilities: unknown;
  validationSample: unknown;
}

export interface AssignmentDecisionOption {
  decisionKey: string;
  role: AssignmentRole;
  agent: AgentProvider;
  model: string;
  modelProvider: string;
  tier: ModelTier;
  defaultRank: number;
  execution: Record<string, unknown>;
}

export interface ExecutableAssignmentDecision extends AssignmentDecisionOption {
  accountAlias: string;
}

interface ModelCatalogEntry {
  model: string;
  provider: string;
  tier: ModelTier;
  free: boolean;
  agents: readonly AgentProvider[];
  evaluated: boolean;
  evaluationReference: string;
}

const tierRank: Record<ModelTier, number> = { cheap: 0, mid: 1, top: 2 };

export const agentModelProviders: Record<AgentProvider, string> = {
  'claude-code': 'anthropic',
  codex: 'openai',
};

export const modelCatalog: readonly ModelCatalogEntry[] = Object.freeze([
  {
    model: 'Haiku',
    provider: 'anthropic',
    tier: 'cheap',
    free: false,
    agents: ['claude-code'],
    evaluated: true,
    evaluationReference: 'stage1-routing@1.0.0',
  },
  {
    model: 'Sonnet',
    provider: 'anthropic',
    tier: 'mid',
    free: false,
    agents: ['claude-code'],
    evaluated: true,
    evaluationReference: 'stage1-routing@1.0.0',
  },
  {
    model: 'Opus',
    provider: 'anthropic',
    tier: 'top',
    free: false,
    agents: ['claude-code'],
    evaluated: true,
    evaluationReference: 'stage1-routing@1.0.0',
  },
  {
    model: 'gpt-5.1-codex',
    provider: 'openai',
    tier: 'top',
    free: false,
    agents: ['codex'],
    evaluated: true,
    evaluationReference: 'stage-1-development Agents and Subscriptions default',
  },
  {
    model: 'DeepSeek V4.1 Flash Free',
    provider: 'opencode',
    tier: 'cheap',
    free: true,
    agents: [],
    evaluated: false,
    evaluationReference: 'stage1-routing@1.0.0 candidate; data terms unevaluated',
  },
  {
    model: 'Tera',
    provider: 'tera',
    tier: 'cheap',
    free: false,
    agents: [],
    evaluated: false,
    evaluationReference: 'stage1-routing@1.0.0 candidate; provider unevaluated',
  },
  {
    model: 'Sol',
    provider: 'sol',
    tier: 'mid',
    free: false,
    agents: [],
    evaluated: false,
    evaluationReference: 'stage1-routing@1.0.0 candidate; provider unevaluated',
  },
  {
    model: 'Astra',
    provider: 'astra',
    tier: 'top',
    free: false,
    agents: [],
    evaluated: false,
    evaluationReference: 'stage1-routing@1.0.0 candidate; provider unevaluated',
  },
]);

export const defaultRoleAssignments: RoleAssignmentMap = Object.freeze({
  planner: Object.freeze({ agent: 'claude-code' as const, model: 'Opus', accountAlias: null }),
  implementer: Object.freeze({ agent: 'claude-code' as const, model: 'Sonnet', accountAlias: null }),
  reviewer: Object.freeze({ agent: 'codex' as const, model: 'gpt-5.1-codex', accountAlias: null }),
});

const minimumRoleTier: Record<AssignmentRole, ModelTier> = {
  planner: getRoleContract('planner').model.minimumTier,
  implementer: getRoleContract('implementer').model.minimumTier,
  reviewer: getRoleContract('reviewer').model.minimumTier,
};

function cloneAssignment(assignment: RoleAssignment): RoleAssignment {
  return { ...assignment };
}

export function catalogEntry(model: string): ModelCatalogEntry | undefined {
  return modelCatalog.find((entry) => entry.model === model);
}

export function catalogModel(model: string): { model: string; tier: ModelTier; provider: string } | undefined {
  const entry = catalogEntry(model)
    ?? modelCatalog.find((candidate) => candidate.provider === 'anthropic' && modelMentionedIn(model, candidate.model));
  return entry && { model: entry.model, tier: entry.tier, provider: entry.provider };
}

export function modelProviderFor(assignment: RoleAssignment): string {
  return catalogEntry(assignment.model)?.provider ?? agentModelProviders[assignment.agent];
}

export function resolveEffectiveAssignments(
  globalVersion?: AssignmentVersionSnapshot | null,
  projectVersion?: AssignmentVersionSnapshot | null,
): EffectiveAssignmentMap {
  const resolved = {} as EffectiveAssignmentMap;
  for (const role of assignmentRoles) {
    let assignment = cloneAssignment(defaultRoleAssignments[role]);
    let source: AssignmentSource = 'default';
    let sourceVersionId: string | null = null;
    const globalAssignment = globalVersion?.assignments[role];
    if (globalAssignment) {
      assignment = cloneAssignment(globalAssignment);
      source = 'global';
      sourceVersionId = globalVersion?.versionId ?? null;
    }
    const projectAssignment = projectVersion?.assignments[role];
    if (projectAssignment) {
      assignment = cloneAssignment(projectAssignment);
      source = 'project';
      sourceVersionId = projectVersion?.versionId ?? null;
    }
    resolved[role] = {
      ...assignment,
      role,
      source,
      sourceVersionId,
      modelProvider: modelProviderFor(assignment),
    };
  }
  return resolved;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nestedStatus(value: unknown, path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (!isObject(current)) return undefined;
    current = current[key];
  }
  return current;
}

export function accountHasExecutableEvidence(account: AssignmentAccountEvidence): boolean {
  if (account.connectionState !== 'available' || account.validationStatus !== 'available') return false;
  const authentication = nestedStatus(account.capabilities, ['authentication', 'status']);
  const protocol = nestedStatus(account.capabilities, ['acp', 'protocolVersion']);
  const modelSelection = nestedStatus(account.capabilities, ['acp', 'modelSelection']);
  const sessionCreated = nestedStatus(account.validationSample, ['sessionCreated']);
  const modelSelectionVerified = nestedStatus(account.validationSample, ['modelSelectionVerified']);
  return authentication === 'verified' && protocol === 1 && sessionCreated === true
    && modelSelection === 'verified' && modelSelectionVerified === true;
}

function modelMentionedIn(text: string, model: string): boolean {
  const escaped = model.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(text);
}

export function accountModelSelectionValue(account: AssignmentAccountEvidence, model: string): string | null {
  const availableModels = nestedStatus(account.capabilities, ['acp', 'availableModels']);
  if (!Array.isArray(availableModels)) return null;
  const target = model.trim().toLowerCase();
  if (!target) return null;
  const entries = availableModels.filter(isObject);
  const exact = entries.find((entry) => typeof entry.value === 'string' && entry.value.toLowerCase() === target);
  if (exact && typeof exact.value === 'string') return exact.value;
  if (account.provider !== 'claude-code') return null;
  for (const field of ['value', 'name', 'description'] as const) {
    const match = entries.find((entry) => typeof entry[field] === 'string'
      && modelMentionedIn(entry[field] as string, target));
    if (match && typeof match.value === 'string') return match.value;
  }
  return null;
}

export function accountSupportsModel(account: AssignmentAccountEvidence, model: string): boolean {
  return accountModelSelectionValue(account, model) !== null;
}

export function executableAssignmentKey(
  role: AssignmentRole,
  agent: AgentProvider,
  model: string,
  accountAlias: string,
): string {
  return [role, agent, model, accountAlias].join('\0');
}

export function executableAssignmentKeySet(
  decisions: readonly ExecutableAssignmentDecision[],
): ReadonlySet<string> {
  return new Set(decisions.map((decision) => executableAssignmentKey(
    decision.role,
    decision.agent,
    decision.model,
    decision.accountAlias,
  )));
}

export function validateEffectiveAssignments(
  assignments: EffectiveAssignmentMap,
  accounts: ReadonlyMap<string, AssignmentAccountEvidence>,
  options: {
    project?: ProjectPolicy;
    implementerActualProvider?: string;
    executableAssignments?: ReadonlySet<string>;
    reviewAuthorization?: ReviewAuthorization;
  } = {},
): AssignmentValidationResult {
  const issues: AssignmentValidationIssue[] = [];
  const policy = options.project ? combineModelPolicies([options.project]) : null;
  for (const role of assignmentRoles) {
    const assignment = assignments[role];
    const catalog = catalogEntry(assignment.model);
    if (!catalog?.evaluated) {
      issues.push({
        code: 'model-not-evaluated',
        role,
        detail: `Model '${assignment.model}' is not in the evaluated model catalog for ${role}.`,
      });
    }
    if (catalog && !catalog.agents.includes(assignment.agent)) {
      issues.push({
        code: 'model-agent-incompatible',
        role,
        detail: `Model '${assignment.model}' is not supported by agent '${assignment.agent}'.`,
      });
    }
    if (catalog && tierRank[catalog.tier] < tierRank[minimumRoleTier[role]]) {
      issues.push({
        code: 'role-tier-not-permitted',
        role,
        detail: `Role ${role} requires at least the ${minimumRoleTier[role]} tier; '${assignment.model}' is ${catalog.tier}.`,
      });
    }
    const provider = catalog?.provider ?? agentModelProviders[assignment.agent];
    if (policy) {
      const candidate = { provider, model: assignment.model, free: catalog?.free ?? true };
      issues.push(...modelPolicyViolations(policy, candidate).map((violation) => ({ ...violation, role })));
    }

    if (!assignment.accountAlias) {
      issues.push({
        code: 'account-missing',
        role,
        detail: `Role ${role} has no connected account alias.`,
      });
    } else {
      const account = accounts.get(`${assignment.agent}\0${assignment.accountAlias}`);
      if (!account) {
        issues.push({
          code: 'account-missing',
          role,
          detail: `No connected '${assignment.agent}' account uses alias '${assignment.accountAlias}'.`,
        });
      } else if (account.connectionState !== 'available' || account.validationStatus !== 'available') {
        issues.push({
          code: 'account-unavailable',
          role,
          detail: `Account alias '${assignment.accountAlias}' is ${account.connectionState}/${account.validationStatus}, not available.`,
        });
      } else if (!accountHasExecutableEvidence(account)) {
        issues.push({
          code: 'account-capability-unsupported',
          role,
          detail: `Account alias '${assignment.accountAlias}' lacks verified ACP authentication, protocol v1, or session creation evidence.`,
        });
      } else if (options.executableAssignments
        && !options.executableAssignments.has(executableAssignmentKey(role, assignment.agent, assignment.model, assignment.accountAlias))) {
        issues.push({
          code: 'assignment-not-in-decision-table',
          role,
          detail: `Role ${role} assignment '${assignment.agent}/${assignment.model}/${assignment.accountAlias}' is not an executable decision-table row.`,
        });
      }
    }
  }

  const actualImplementerProvider = (options.implementerActualProvider ?? assignments.implementer.modelProvider).trim().toLowerCase();
  const reviewerProvider = assignments.reviewer.modelProvider.trim().toLowerCase();
  if (actualImplementerProvider === reviewerProvider && !options.reviewAuthorization?.consentId) {
    issues.push({
      code: 'reviewer-provider-not-independent',
      role: 'reviewer',
      detail: `Reviewer provider '${assignments.reviewer.modelProvider}' matches the actual Implementer provider '${actualImplementerProvider}'.`,
    });
  }

  return { status: issues.length ? 'invalid' : 'valid', issues };
}

export function accountKey(provider: AgentProvider, accountAlias: string): string {
  return `${provider}\0${accountAlias}`;
}
