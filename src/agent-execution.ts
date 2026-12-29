import type { Pool } from 'pg';
import {
  providerChildEnvironment,
  type AgentProvider,
} from './acp-validation.js';
import {
  AdapterLaunchPolicyError,
  adapterLaunchPolicyFromEnv,
  validateAdapterLaunchInput,
} from './adapter-launch-policy.js';
import {
  accountHasExecutableEvidence,
  accountModelSelectionValue,
  accountSupportsModel,
  type AssignmentRole,
} from './agent-assignments.js';
import type { RunKey } from './contracts.js';

export interface PinnedAgentExecution {
  role: AssignmentRole;
  agent: AgentProvider;
  model: string;
  accountAlias: string;
  modelProvider: string;
  tier: 'cheap' | 'mid' | 'top';
  modelConfigId: string;
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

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
  agent: AgentProvider;
  model: string;
  account_alias: string | null;
  model_provider: string;
  account_id: string | null;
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

export async function resolvePinnedAgentExecution(
  pool: Pool,
  run: RunKey,
  role: AssignmentRole,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PinnedAgentExecution> {
  const { rows } = await pool.query<ExecutionRow>(
    `SELECT
       pin.role,
       pin.agent,
       pin.model,
       pin.account_alias,
       pin.model_provider,
       account.account_id,
       account.provider,
       account.connection_state,
       account.validation_status,
       account.billing,
       account.connection_config,
       account.capabilities,
       account.validation_sample,
       decision.decision_key,
       decision.tier,
       decision.execution
     FROM run_agent_assignment_pins pin
     LEFT JOIN subscription_accounts account
       ON account.provider = pin.agent AND account.account_alias = pin.account_alias
     LEFT JOIN agent_assignment_decision_options decision
       ON decision.role = pin.role AND decision.agent = pin.agent AND decision.model = pin.model
     WHERE pin.jira_key = $1 AND pin.run = $2 AND pin.role = $3`,
    [run.jiraKey, run.run, role],
  );
  const row = rows[0];
  if (!row) fail('assignment-pin-missing', `No ${role} assignment pin exists for ${run.jiraKey} Run ${run.run}.`);
  if (!row.account_alias) fail('assignment-account-missing', `The pinned ${role} assignment has no connected account alias.`);
  if (!row.account_id || !row.provider || !row.billing || !row.connection_config) {
    fail('assignment-account-missing', `The pinned ${role} account alias '${row.account_alias}' is not connected.`);
  }
  if (row.provider !== row.agent) {
    fail('assignment-provider-mismatch', `The pinned ${role} account provider '${row.provider}' does not match agent '${row.agent}'.`);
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
  if (!accountHasExecutableEvidence(accountEvidence) || !accountSupportsModel(accountEvidence, row.model)) {
    fail('assignment-account-capability-unsupported', `The pinned ${role} account alias '${row.account_alias}' lacks verified ACP execution evidence.`);
  }
  const executableModel = accountModelSelectionValue(accountEvidence, row.model);
  if (!executableModel) {
    fail('assignment-account-capability-unsupported', `The pinned ${role} account alias '${row.account_alias}' cannot select model '${row.model}'.`);
  }
  const modelConfigId = row.execution?.modelConfigId;
  if (!row.decision_key || !row.tier || row.execution?.protocol !== 'acp' || typeof modelConfigId !== 'string' || !modelConfigId.trim()) {
    fail('assignment-not-in-decision-table', `The pinned ${role} assignment is not executable from the assignment decision table.`);
  }
  const launchPolicy = adapterLaunchPolicyFromEnv(env);
  let validatedLaunch;
  try {
    validatedLaunch = validateAdapterLaunchInput(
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
    agent: row.agent,
    model: executableModel,
    accountAlias: row.account_alias,
    modelProvider: row.model_provider,
    tier: row.tier,
    modelConfigId: modelConfigId.trim(),
    command: validatedLaunch.command,
    args: validatedLaunch.args,
    env: providerChildEnvironment(row.agent, row.billing, env, validatedLaunch.configHome),
  };
}
