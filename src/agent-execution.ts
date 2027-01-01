import type { CapacityAccountBinding } from './provider-capacity-runtime.js';
import { getRoleContract, resolvePinnedRoleVersion, validateRoleLaunch, RoleContractError, type AgentRole, type RoleContractVersion } from './role-contract.js';
import { ApplicationFailure } from '@temporalio/activity';
import type { Pool } from 'pg';
import {
  providerChildEnvironment,
  type AgentProvider,
} from './acp-validation.js';
import {
  AdapterLaunchPolicyError,
  adapterLaunchPolicyFromEnv,
  resolveAdapterLaunch,
} from './adapter-launch-policy.js';
import {
  accountHasExecutableEvidence,
  accountModelSelectionValue,
  type AssignmentAccountEvidence,
  type AssignmentRole,
  type RoleAssignment,
} from './agent-assignments.js';
import { catalogEntry } from './agent-assignments.js';
import type { RunKey, SimulatedTaskInput } from './contracts.js';
import { resolveRunPolicy } from './project-policy-store.js';
import { combineModelPolicies, modelPolicyViolation } from './provider-policy.js';
import type { ReviewAuthorization, ReviewerCandidate, ReviewerSelection } from './review-consent.js';
import { evaluateRunReviewer } from './review-consent-store.js';

export interface PinnedAgentExecution {
  role: AssignmentRole;
  roleContractVersion: RoleContractVersion;
  reservedCostMicros?: number;
  agent: AgentProvider;
  model: string;
  costModel: string;
  costBillingMode: 'subscription' | 'api';
  accountAlias: string;
  capacityAccount?: CapacityAccountBinding;
  modelProvider: string;
  tier: 'cheap' | 'mid' | 'top';
  modelConfigId: string;
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /** Rechecks account, billing and Project policy. Runners call it before every model prompt. */
  authorize: () => Promise<void>;
  recordVerifiedAccountInterruption?: () => Promise<boolean>;
}

export type ReviewerExecution =
  | { status: 'ready'; execution: PinnedAgentExecution; authorization: ReviewAuthorization; implementationAgent: AgentProvider }
  | { status: 'held'; hold: Extract<ReviewerSelection, { status: 'held' }> };

export class AgentExecutionError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'AgentExecutionError';
  }
}

interface ExecutionRow {
  role: AssignmentRole;
  assignment?: unknown;
  fallback_account_id?:string|null;
  fallback_connection_revision?:string|null;
  fallback_validation_id?:string|null;
  fallback_execution_id?:string|null;
  agent: AgentProvider;
  model: string;
  account_alias: string | null;
  model_provider: string;
  account_id: string | null;
  connection_revision: string | null;
  validation_id: string | null;
  validation_receipt_available?: boolean;
  provider: AgentProvider | null;
  connection_state: 'available' | 'unavailable' | 'disconnected' | null;
  validation_status: 'available' | 'unavailable' | null;
  billing: {
    choice: 'subscription' | 'paid-api';
    subscriptionAutomation?: Record<string, unknown>;
    paidApiOptIn?: boolean;
    paidApiOptInAt?: string;
  } | null;
  connection_config: {
    command?: string;
    args?: string[];
    workspace?: string;
    configHome?: string;
  } | null;
  capabilities: unknown;
  validation_sample: unknown;
  decision_key: string | null;
  tier: 'cheap' | 'mid' | 'top' | null;
  execution: Record<string, unknown> | null;
}

function fail(code: string, message: string): never {
  throw new AgentExecutionError(message, code);
}

const executionColumns = `account.account_id,
       account.connection_revision,
       account.validation_id,
       EXISTS (SELECT 1 FROM subscription_account_validations validation
         WHERE validation.account_id = account.account_id AND validation.validation_id = account.validation_id
           AND validation.status = 'available') AS validation_receipt_available,
       account.provider,
       account.connection_state,
       account.validation_status,
       account.billing,
       account.connection_config,
       account.capabilities,
       account.validation_sample,
       decision.decision_key,
       decision.tier,
       decision.execution`;

/** A failed pre-dispatch check can report only what the current persisted account
 * validation actually established. Absence from a bounded advertised list is
 * not a provider capability/refusal receipt and never authorizes a new session. */
function requireExecutableModel(row: ExecutionRow, evidence: AssignmentAccountEvidence, model: string): string {
  const verified = accountHasExecutableEvidence(evidence);
  const selection = verified ? accountModelSelectionValue(evidence, model) : null;
  if (selection) return selection;
  const availableModels = (evidence.capabilities as { acp?: { availableModels?: unknown } } | null)?.acp?.availableModels;
  // Validation collects at most 100 models, so a capped, empty or malformed list
  // cannot support even a negative advertisement diagnostic.
  const boundedList = Array.isArray(availableModels) && availableModels.length > 0 && availableModels.length < 100
    && availableModels.every(entry => entry !== null && typeof entry === 'object' && !Array.isArray(entry)
      && typeof (entry as { value?: unknown }).value === 'string' && (entry as { value: string }).value.trim().length > 0);
  if (verified && row.connection_revision && row.validation_id && row.validation_receipt_available === true
      && boundedList && model.trim()) {
    fail('assignment-model-not-advertised', 'Pinned model not advertised in current verified account metadata. Operator review required; no automatic fallback.');
  }
  fail('assignment-capability-evidence-unverified', 'Pinned model capability evidence is incomplete or unverified. Operator review required; no automatic fallback.');
}

/** Deterministic role contract failures are never a reason to launch another
 * model session automatically; the Lead's recovery/human path owns escalation. */
export function roleContractFailure(error: unknown): ApplicationFailure | undefined {
  return error instanceof RoleContractError
    ? ApplicationFailure.nonRetryable(error.message, 'RoleContractRejected', { code: error.reason })
    : undefined;
}

function nonRetryableAuthorization(check: () => Promise<unknown>): () => Promise<void> {
  return async () => {
    try {
      await check();
    } catch (error) {
      if (error instanceof AgentExecutionError || error instanceof RoleContractError) {
        throw ApplicationFailure.nonRetryable(error.message, 'ModelCallNotAuthorized', { code: error instanceof AgentExecutionError ? error.code : error.reason });
      }
      throw error;
    }
  };
}

async function assertRunPolicy(pool: Pool, run: RunKey, row: ExecutionRow, task?: SimulatedTaskInput): Promise<void> {
  const violation = modelPolicyViolation(await resolveRunPolicy(pool, run, task?.project), {
    provider: row.model_provider,
    model: row.model,
    free: catalogEntry(row.model)?.free ?? true,
  });
  if (violation) fail(violation.code, `The pinned ${row.role} model call is not permitted. ${violation.detail}`);
}

export interface RoleContext {
  roleContractVersion: RoleContractVersion;
  reservedCostMicros?: number;
}

/** The existing per-step reservation is the authoritative monetary admission
 * decision. New pins must have an active reservation when Lead dispatches a
 * native role. Historical pre-contract pins retain their v1 baseline without
 * introducing an incompatible replay requirement. */
export async function resolveRoleContext(
  pool: Pool, run: RunKey, role: AgentRole, assignment: unknown, stepNumber?: number,
): Promise<RoleContext> {
  const roleContractVersion = resolvePinnedRoleVersion(assignment, role);
  const explicitlyPinned = assignment !== null && typeof assignment === 'object' && Object.hasOwn(assignment, 'roleContractVersion');
  if (!explicitlyPinned) return { roleContractVersion };
  // Verification/review/human reapproval can be explicitly repeated by the
  // Lead as part of a later approval or merge correction. Only those known
  // gate transitions can use the active later step reservation, never a
  // settled attempt or another Run's balance.
  const roleSteps: Record<AgentRole, number[]> = { planner: [4], implementer: [5, 6, 7, 8, 9], reviewer: [7], 'test-writer': [5] };
  const allowedSteps = stepNumber !== undefined && roleSteps[role].includes(stepNumber)
    ? [stepNumber, ...(stepNumber === 6 || stepNumber === 7 ? [8, 9] : stepNumber === 8 ? [9] : [])]
    : [];
  const { rows } = await pool.query<{ reserved_cost_micros: string | number }>(
    `SELECT reserved_cost_micros FROM step_budget_reservations
       WHERE jira_key = $1 AND run = $2 AND step_number = ANY($3::smallint[]) AND status = 'reserved'
       ORDER BY step_number DESC, attempt DESC LIMIT 2`,
    [run.jiraKey, run.run, allowedSteps],
  );
  const reservedCostMicros = rows.length === 1 ? Number(rows[0].reserved_cost_micros) : undefined;
  validateRoleLaunch(getRoleContract(role, roleContractVersion), {
    provider: 'claude-code', promptCount: 1, reservedCostMicros, requireReservation: true,
  });
  return { roleContractVersion, reservedCostMicros };
}

/** The configured Test writer inherits the Run's contract registry version
 * from the Planner pin, including its fixed configured model family. */
export async function resolveConfiguredRoleContext(pool: Pool | null, run: RunKey, role: 'test-writer', stepNumber: number): Promise<RoleContext> {
  if (!pool) return { roleContractVersion: resolvePinnedRoleVersion(undefined, role) };
  const { rows } = await pool.query<{ assignment: unknown }>(
    'SELECT assignment FROM effective_run_agent_assignment_pins WHERE jira_key = $1 AND run = $2 AND role = $3',
    [run.jiraKey, run.run, 'planner'],
  );
  return resolveRoleContext(pool, run, role, rows[0]?.assignment, stepNumber);
}

/** Authorizes a call that uses the worker's configured Claude Code adapter instead of a pinned account. */
export function configuredClaudeAuthorization(pool: Pool | null, run: RunKey, task?: SimulatedTaskInput): () => Promise<void> {
  return nonRetryableAuthorization(async () => {
    const policy = pool ? await resolveRunPolicy(pool, run, task?.project) : combineModelPolicies([task?.project]);
    const violation = modelPolicyViolation(policy, { provider: 'anthropic', model: 'Claude Code', free: false });
    if (violation) fail(violation.code, violation.detail);
  });
}

/** An independently configured Test writer is not a Planner/Implementer pin.
 * Resolve its explicit operator-selected account; never infer it from the
 * implementation command, inherited API key or whichever account is available. */
export async function resolveConfiguredTestWriterExecution(
  pool: Pool, run: RunKey, accountAlias: string, env: NodeJS.ProcessEnv = process.env, task?: SimulatedTaskInput,
): Promise<Pick<PinnedAgentExecution,'command'|'args'|'env'|'capacityAccount'|'costBillingMode'|'authorize'>> {
  const model = getRoleContract('test-writer').model.configuredModel!;
  const read = async (): Promise<ExecutionRow> => {
    const {rows} = await pool.query<ExecutionRow>(
      `SELECT account_id, connection_revision, validation_id, provider, connection_state, validation_status, billing,
              connection_config, capabilities, validation_sample, account_alias, true AS validation_receipt_available
         FROM subscription_accounts a
        WHERE provider='claude-code' AND account_alias=$1 AND connection_state='available' AND validation_status='available'
          AND subscription_project_authorized(a.account_id,split_part($2,'-',1))
          AND EXISTS (SELECT 1 FROM subscription_account_validations v WHERE v.account_id=a.account_id AND v.validation_id=a.validation_id AND v.status='available')`,
      [accountAlias,run.jiraKey],
    );
    const row=rows[0];
    if (!row?.account_id || !row.connection_revision || !row.validation_id || !row.connection_config || !row.billing ||
        row.provider !== 'claude-code' || row.account_alias !== accountAlias || row.connection_state !== 'available' || row.validation_status !== 'available' ||
        (row.billing.choice === 'paid-api' && row.billing.paidApiOptIn !== true)) {
      fail('test-writer-account-unavailable','The configured Test writer account lacks verified account binding or paid opt-in.');
    }
    requireExecutableModel(row, {accountId:row.account_id,provider:row.provider,accountAlias:row.account_alias,
      connectionState:row.connection_state,validationStatus:row.validation_status,capabilities:row.capabilities,validationSample:row.validation_sample},model);
    return row;
  };
  await configuredClaudeAuthorization(pool,run,task)();
  const account = await read();
  const bound = {accountAlias,accountId:account.account_id!,connectionRevision:account.connection_revision!,validationId:account.validation_id!};
  let launch;
  try {
    launch=await resolveAdapterLaunch({provider:'claude-code',command:account.connection_config!.command,args:account.connection_config!.args,configHome:account.connection_config!.configHome},
      adapterLaunchPolicyFromEnv(env),{requireWorkspace:false});
  } catch(error) {
    if(error instanceof AdapterLaunchPolicyError) fail(error.code,error.message);
    throw error;
  }
  return {
    command:launch.command,args:launch.args,env:providerChildEnvironment('claude-code',account.billing!,env,launch.configHome),
    capacityAccount:bound,costBillingMode:account.billing!.choice === 'paid-api' ? 'api' : 'subscription',
    authorize:nonRetryableAuthorization(async()=>{
      await configuredClaudeAuthorization(pool,run,task)();
      const current=await read();
      if(current.account_id!==bound.accountId || current.connection_revision!==bound.connectionRevision || current.validation_id!==bound.validationId || current.billing?.choice!==account.billing?.choice)
        fail('test-writer-account-changed','The configured Test writer account binding changed; do not dispatch using the old credentials.');
    }),
  };
}

export async function resolvePinnedAgentExecution(
  pool: Pool,
  run: RunKey,
  role: AssignmentRole,
  env: NodeJS.ProcessEnv = process.env,
  task?: SimulatedTaskInput,
  stepNumber?: number,
): Promise<PinnedAgentExecution> {
  const { rows } = await pool.query<ExecutionRow>(
    `SELECT
       pin.role,
       pin.assignment,
       pin.fallback_account_id,pin.fallback_connection_revision,pin.fallback_validation_id,pin.fallback_execution_id,
       pin.agent,
       pin.model,
       pin.account_alias,
       pin.model_provider,
       ${executionColumns}
     FROM effective_run_agent_assignment_pins pin
     LEFT JOIN subscription_accounts account
       ON account.provider = pin.agent AND account.account_alias = pin.account_alias
       AND subscription_project_authorized(account.account_id,split_part($1,'-',1))
     LEFT JOIN agent_assignment_decision_options decision
       ON decision.role = pin.role AND decision.agent = pin.agent AND decision.model = pin.model
     WHERE pin.jira_key = $1 AND pin.run = $2 AND pin.role = $3`,
    [run.jiraKey, run.run, role],
  );
  const row = rows[0];
  if (!row) fail('assignment-pin-missing', `No ${role} assignment pin exists for ${run.jiraKey} Run ${run.run}.`);
  if(row.fallback_account_id && (row.account_id!==row.fallback_account_id || row.connection_revision!==row.fallback_connection_revision || row.validation_id!==row.fallback_validation_id || row.billing?.choice!=='subscription' || !('executionId' in run) || run.executionId!==row.fallback_execution_id)) fail('fallback-binding-stale','The approved same-Run fallback account or execution has changed. Manual recovery required.');
  const roleContext = await resolveRoleContext(pool, run, role, row.assignment, stepNumber);
  const execution = await executionFromRow(row, env, roleContext);
  await assertRunPolicy(pool, run, row, task);
  return {
    ...execution,
    authorize: nonRetryableAuthorization(async()=>{
      const current=await resolvePinnedAgentExecution(pool, run, role, env, task, stepNumber);
      if(current.agent!==execution.agent || current.model!==execution.model || current.accountAlias!==execution.accountAlias || current.costBillingMode!==execution.costBillingMode || JSON.stringify(current.capacityAccount)!==JSON.stringify(execution.capacityAccount)) fail('assignment-binding-stale','The role account binding changed before dispatch.');
    }),
  };
}

/** Selects the Reviewer for the next session under current health, policy and consent. */
export async function resolveReviewerExecution(
  pool: Pool,
  run: RunKey,
  minimumTier: 'mid' | 'top',
  env: NodeJS.ProcessEnv = process.env,
  task?: SimulatedTaskInput,
  stepNumber?: number,
): Promise<ReviewerExecution> {
  const { rows: pins } = await pool.query<{ role: AssignmentRole; agent: AgentProvider; model: string; account_alias: string | null; model_provider: string; configured: RoleAssignment | null; assignment?: unknown }>(
    `SELECT role, agent, model, account_alias, model_provider, assignment, assignment -> 'configured' AS configured FROM effective_run_agent_assignment_pins
      WHERE jira_key = $1 AND run = $2 AND role IN ('implementer', 'reviewer')`,
    [run.jiraKey, run.run],
  );
  const implementer = pins.find((pin) => pin.role === 'implementer');
  const reviewer = pins.find((pin) => pin.role === 'reviewer');
  if (!implementer || !reviewer) {
    fail('assignment-pin-missing', `Independent review needs Implementer and Reviewer pins for ${run.jiraKey} Run ${run.run}.`);
  }
  const selection = await evaluateRunReviewer(pool, {
    run,
    implementer: {
      agent: implementer.agent, model: implementer.model,
      modelProvider: implementer.model_provider, accountAlias: implementer.account_alias,
    },
    preferred: reviewer.configured ?? { agent: reviewer.agent, model: reviewer.model, accountAlias: reviewer.account_alias },
    policy: await resolveRunPolicy(pool, run, task?.project),
    minimumTier,
  });
  if (selection.status === 'held') return { status: 'held', hold: selection };
  const resolve = () => resolveReviewerCandidate(pool, run, selection.candidate, reviewer.assignment, env, task, stepNumber);
  return {
    status: 'ready',
    execution: { ...await resolve(), authorize: nonRetryableAuthorization(resolve) },
    authorization: selection.authorization,
    implementationAgent: implementer.agent,
  };
}

async function resolveReviewerCandidate(
  pool: Pool,
  run: RunKey,
  candidate: ReviewerCandidate,
  assignment: unknown,
  env: NodeJS.ProcessEnv,
  task?: SimulatedTaskInput,
  stepNumber?: number,
): Promise<Omit<PinnedAgentExecution, 'authorize'>> {
  const { rows } = await pool.query<ExecutionRow>(
    `SELECT
       decision.role,
       decision.agent,
       decision.model,
       account.account_alias,
       decision.model_provider,
       ${executionColumns}
     FROM agent_assignment_decision_options decision
     JOIN subscription_accounts account ON account.provider = decision.agent
     WHERE decision.role = 'reviewer' AND decision.agent = $1 AND decision.model = $2 AND account.account_alias = $3
       AND subscription_project_authorized(account.account_id,split_part($4,'-',1))`,
    [candidate.agent, candidate.model, candidate.accountAlias,run.jiraKey],
  );
  if (!rows[0]) fail('assignment-account-missing', `The reviewer account alias '${candidate.accountAlias}' is not connected.`);
  const roleContext = await resolveRoleContext(pool, run, 'reviewer', assignment, stepNumber);
  const execution = await executionFromRow(rows[0], env, roleContext);
  await assertRunPolicy(pool, run, rows[0], task);
  const row = rows[0];
  return {
    ...execution,
    recordVerifiedAccountInterruption: async () => {
      if (!row.account_id || !row.connection_revision || !row.validation_id) return false;
      const { rows: result } = await pool.query<{ interrupted: boolean }>(
        'SELECT mark_reviewer_account_interrupted($1, $2, $3) AS interrupted',
        [row.account_id, row.connection_revision, row.validation_id],
      );
      return result[0]?.interrupted === true;
    },
  };
}

async function executionFromRow(row: ExecutionRow, env: NodeJS.ProcessEnv, roleContext: RoleContext): Promise<Omit<PinnedAgentExecution, 'authorize'>> {
  const { role } = row;
  if (!row.account_alias) fail('assignment-account-missing', `The pinned ${role} assignment has no connected account alias.`);
  if (!row.account_id || !row.provider || !row.billing || !row.connection_config) {
    fail('assignment-account-missing', `The pinned ${role} account alias '${row.account_alias}' is not connected.`);
  }
  if (row.provider !== row.agent) {
    fail('assignment-provider-mismatch', `The pinned ${role} account provider '${row.provider}' does not match agent '${row.agent}'.`);
  }
  if (row.billing.choice === 'paid-api' && row.billing.paidApiOptIn !== true) {
    fail('assignment-billing-not-permitted', `The pinned ${role} account alias '${row.account_alias}' has no paid API opt-in.`);
  }
  if (row.connection_state !== 'available' || row.validation_status !== 'available') {
    fail('assignment-account-unavailable', `The pinned ${role} account alias '${row.account_alias}' is not available.`);
  }
  const accountEvidence = {
    accountId: row.account_id,
    provider: row.provider,
    accountAlias: row.account_alias,
    connectionState: row.connection_state,
    validationStatus: row.validation_status,
    capabilities: row.capabilities,
    validationSample: row.validation_sample,
  };
  const executableModel = requireExecutableModel(row, accountEvidence, row.model);
  const modelConfigId = row.execution?.modelConfigId;
  if (!row.decision_key || !row.tier || row.execution?.protocol !== 'acp' || typeof modelConfigId !== 'string' || !modelConfigId.trim()) {
    fail('assignment-not-in-decision-table', `The pinned ${role} assignment is not executable from the assignment decision table.`);
  }
  validateRoleLaunch(getRoleContract(role, roleContext.roleContractVersion), {
    provider: row.agent, model: executableModel, tier: row.tier, promptCount: 1,
    reservedCostMicros: roleContext.reservedCostMicros,
  });
  const launchPolicy = adapterLaunchPolicyFromEnv(env);
  let validatedLaunch;
  try {
    validatedLaunch = await resolveAdapterLaunch(
      {
        provider: row.agent,
        command: row.connection_config.command,
        args: Array.isArray(row.connection_config.args) ? row.connection_config.args : [],
        configHome: row.connection_config.configHome,
      },
      launchPolicy,
      { requireWorkspace: false },
    );
  } catch (error) {
    if (error instanceof AdapterLaunchPolicyError) {
      fail(error.code, error.message);
    }
    throw error;
  }
  return {
    role,
    ...roleContext,
    agent: row.agent,
    model: executableModel,
    costModel: row.model,
    costBillingMode: row.billing.choice === 'paid-api' ? 'api' : 'subscription',
    accountAlias: row.account_alias,
    capacityAccount: row.connection_revision && row.validation_id ? {
      accountAlias:row.account_alias, accountId:row.account_id, connectionRevision:row.connection_revision, validationId:row.validation_id,
    } : undefined,
    modelProvider: row.model_provider,
    tier: row.tier,
    modelConfigId: modelConfigId.trim(),
    command: validatedLaunch.command,
    args: validatedLaunch.args,
    env: providerChildEnvironment(row.agent, row.billing, env, validatedLaunch.configHome),
  };
}
