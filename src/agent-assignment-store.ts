import { roleContractVersion, resolvePinnedRoleVersion, type RoleContractVersion } from './role-contract.js';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { AgentProvider } from './acp-validation.js';
import { pinRunPolicy, resolveProjectPolicy } from './project-policy-store.js';
import { modelPolicyViolation, type ModelPolicy } from './provider-policy.js';
import type { ReviewerSelection } from './review-consent.js';
import { evaluateRunReviewer } from './review-consent-store.js';
import {
  accountHasExecutableEvidence,
  accountKey,
  accountSupportsModel,
  executableAssignmentKey,
  executableAssignmentKeySet,
  resolveEffectiveAssignments,
  validateEffectiveAssignments,
  type AssignmentAccountEvidence,
  type AssignmentDecisionOption,
  type AssignmentRole,
  type AssignmentValidationIssue,
  type AssignmentValidationResult,
  type EffectiveAssignmentMap,
  type ExecutableAssignmentDecision,
  type ProjectPolicy,
  type RoleAssignmentOverrides,
} from './agent-assignments.js';
import type { RunKey, Simulation } from './contracts.js';

export type AssignmentScopeType = 'global' | 'project';
export type AssignmentChangeStatus = 'pending-approval' | 'active' | 'superseded' | 'rejected';

export interface PullRequestEvidence {
  url: string;
  number: number;
  title?: string;
  verification?: unknown;
}

export interface AgentAssignmentChange {
  versionId: string;
  scopeType: AssignmentScopeType;
  projectKey: string | null;
  status: AssignmentChangeStatus;
  assignments: RoleAssignmentOverrides;
  projectPolicy: ProjectPolicy | null;
  pullRequest: PullRequestEvidence;
  summary: string;
  createdBy: string;
  createdAt: string;
  approval: {
    approvedBy: string;
    approvedAt: string;
    pullRequest: PullRequestEvidence;
  } | null;
  activatedAt: string | null;
  activatedBy: string | null;
  supersededAt: string | null;
}

export interface AssignmentPin {
  role: AssignmentRole;
  roleContractVersion: RoleContractVersion;
  agent: string;
  model: string;
  accountAlias: string | null;
  modelProvider: string;
  source: 'default' | 'global' | 'project';
  sourceVersionId: string | null;
  pinnedAt: string;
  validation: {
    status: 'valid' | 'invalid';
    issues: AssignmentValidationIssue[];
  };
}

interface VersionRow {
  version_id: string;
  scope_type: AssignmentScopeType;
  project_key: string | null;
  status: AssignmentChangeStatus;
  assignments: RoleAssignmentOverrides;
  project_policy: ProjectPolicy | null;
  pull_request: PullRequestEvidence;
  summary: string;
  created_by: string;
  created_at: Date | string;
  approved_by: string | null;
  approved_at: Date | string | null;
  activated_at: Date | string | null;
  activated_by: string | null;
  superseded_at: Date | string | null;
}

interface PinRow {
  role: AssignmentRole;
  assignment: unknown;
  agent: string;
  model: string;
  account_alias: string | null;
  model_provider: string;
  source: 'default' | 'global' | 'project';
  source_version_id: string | null;
  validation: AssignmentPin['validation'];
  pinned_at: Date | string;
}

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

interface AccountRow {
  account_id: string;
  provider: AgentProvider;
  account_alias: string;
  connection_state: AssignmentAccountEvidence['connectionState'];
  validation_status: AssignmentAccountEvidence['validationStatus'];
  capabilities: unknown;
  validation_sample: unknown;
}

interface DecisionOptionRow {
  decision_key: string;
  role: AssignmentRole;
  agent: AgentProvider;
  model: string;
  model_provider: string;
  tier: AssignmentDecisionOption['tier'];
  default_rank: number;
  execution: Record<string, unknown>;
}

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function publicVersion(row: VersionRow): AgentAssignmentChange {
  const approvedAt = iso(row.approved_at);
  return {
    versionId: row.version_id,
    scopeType: row.scope_type,
    projectKey: row.project_key,
    status: row.status,
    assignments: row.assignments,
    projectPolicy: row.project_policy,
    pullRequest: row.pull_request,
    summary: row.summary,
    createdBy: row.created_by,
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
    approval: row.approved_by && approvedAt
      ? { approvedBy: row.approved_by, approvedAt, pullRequest: row.pull_request }
      : null,
    activatedAt: iso(row.activated_at),
    activatedBy: row.activated_by,
    supersededAt: iso(row.superseded_at),
  };
}

function publicPin(row: PinRow): AssignmentPin {
  return {
    role: row.role,
    roleContractVersion: resolvePinnedRoleVersion(row.assignment, row.role),
    agent: row.agent,
    model: row.model,
    accountAlias: row.account_alias,
    modelProvider: row.model_provider,
    source: row.source,
    sourceVersionId: row.source_version_id,
    validation: row.validation,
    pinnedAt: iso(row.pinned_at) ?? new Date(0).toISOString(),
  };
}

function versionSnapshot(row: VersionRow | undefined | null) {
  return row ? { versionId: row.version_id, assignments: row.assignments, projectPolicy: row.project_policy } : null;
}

export function applyExecutableDefaultAccounts(
  effective: EffectiveAssignmentMap,
  executableDecisions: readonly ExecutableAssignmentDecision[],
): EffectiveAssignmentMap {
  for (const assignment of Object.values(effective)) {
    if (assignment.source !== 'default' || assignment.accountAlias) continue;
    const decision = executableDecisions.find((candidate) => candidate.role === assignment.role
      && candidate.agent === assignment.agent
      && candidate.model === assignment.model);
    if (decision) assignment.accountAlias = decision.accountAlias;
  }
  return effective;
}

function decisionOption(row: DecisionOptionRow): AssignmentDecisionOption {
  return {
    decisionKey: row.decision_key,
    role: row.role,
    agent: row.agent,
    model: row.model,
    modelProvider: row.model_provider,
    tier: row.tier,
    defaultRank: row.default_rank,
    execution: row.execution,
  };
}

async function transact<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export class AgentAssignmentStoreError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
  }
}

export class AgentAssignmentValidationError extends Error {
  constructor(readonly validation: AssignmentValidationResult) {
    super(`Agent assignments are not executable: ${validation.issues.map((issue) => issue.code).join(', ')}`);
    this.name = 'AgentAssignmentValidationError';
  }
}

export function pgAgentAssignmentStore(pool: Pool) {
  async function readRow(versionId: string, client: PoolClient | Pool = pool, forUpdate = false): Promise<VersionRow | null> {
    const { rows } = await client.query<VersionRow>(
      `SELECT * FROM agent_assignment_versions WHERE version_id = $1${forUpdate ? ' FOR UPDATE' : ''}`,
      [versionId],
    );
    return rows[0] ?? null;
  }

  return {
    async activeVersionSnapshots(projectKey?: string, client: Queryable = pool) {
      const { rows } = await client.query<VersionRow>(
        `SELECT * FROM agent_assignment_versions
         WHERE status = 'active'
           AND (scope_type = 'global' OR (scope_type = 'project' AND project_key = $1))`,
        [projectKey ?? null],
      );
      return {
        global: versionSnapshot(rows.find((row) => row.scope_type === 'global')),
        project: versionSnapshot(rows.find((row) => row.scope_type === 'project')),
      };
    },

    async activeProjectVersionSnapshots(client: Queryable = pool) {
      const { rows } = await client.query<VersionRow>(
        `SELECT * FROM agent_assignment_versions
         WHERE scope_type = 'project' AND status = 'active'
         ORDER BY project_key`,
      );
      return rows.map((row) => ({
        versionId: row.version_id,
        projectKey: row.project_key,
        projectPolicy: row.project_policy,
        assignments: row.assignments,
      }));
    },

    async createChange(input: {
      versionId?: string;
      scopeType: AssignmentScopeType;
      projectKey?: string;
      assignments: RoleAssignmentOverrides;
      projectPolicy?: ProjectPolicy;
      pullRequest: PullRequestEvidence;
      summary?: string;
      actor: string;
    }): Promise<AgentAssignmentChange> {
      const versionId = input.versionId ?? randomUUID();
      const { rows } = await pool.query<VersionRow>(
        `INSERT INTO agent_assignment_versions
          (version_id, scope_type, project_key, status, assignments, project_policy, pull_request, summary, created_by)
         VALUES ($1, $2, $3, 'pending-approval', $4::jsonb, $5::jsonb, $6::jsonb, $7, $8)
         RETURNING *`,
        [
          versionId,
          input.scopeType,
          input.scopeType === 'project' ? input.projectKey : null,
          JSON.stringify(input.assignments),
          input.scopeType === 'project' ? JSON.stringify(input.projectPolicy ?? {}) : null,
          JSON.stringify(input.pullRequest),
          input.summary ?? '',
          input.actor,
        ],
      );
      return publicVersion(rows[0]);
    },

    async readChange(versionId: string): Promise<AgentAssignmentChange | null> {
      const row = await readRow(versionId);
      return row ? publicVersion(row) : null;
    },

    async listChanges(filters: {
      scopeType?: AssignmentScopeType;
      projectKey?: string;
      status?: AssignmentChangeStatus;
    } = {}): Promise<AgentAssignmentChange[]> {
      const clauses: string[] = [];
      const values: unknown[] = [];
      if (filters.scopeType) {
        values.push(filters.scopeType);
        clauses.push(`scope_type = $${values.length}`);
      }
      if (filters.projectKey) {
        values.push(filters.projectKey);
        clauses.push(`project_key = $${values.length}`);
      }
      if (filters.status) {
        values.push(filters.status);
        clauses.push(`status = $${values.length}`);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const { rows } = await pool.query<VersionRow>(
        `SELECT * FROM agent_assignment_versions ${where} ORDER BY created_at DESC`,
        values,
      );
      return rows.map(publicVersion);
    },

    async activateChange(
      versionId: string,
      input: {
        actor: string;
        approvedBy: string;
        approvedAt: string;
        pullRequest: PullRequestEvidence;
      },
      validate?: (client: PoolClient) => Promise<AssignmentValidationResult>,
    ): Promise<{ change: AgentAssignmentChange | null; validation?: AssignmentValidationResult }> {
      try {
        return await transact(pool, async (client) => {
          await client.query('SELECT pg_advisory_xact_lock($1)', [260_014]);
          const row = await readRow(versionId, client, true);
          if (!row) throw new AgentAssignmentStoreError('Agent assignment change not found', 404, 'assignment-change-not-found');
          if (row.status === 'active') {
            const validation = validate ? await validate(client) : undefined;
            return validation?.status === 'invalid'
              ? { change: null, validation }
              : { change: publicVersion(row), validation };
          }
          if (row.status !== 'pending-approval') {
            throw new AgentAssignmentStoreError(`Agent assignment change is ${row.status}, not pending approval`, 409, 'assignment-change-not-pending');
          }
          const { rows: stale } = await client.query(
            `SELECT 1 FROM routing_update_proposals WHERE proposal_id = $1 AND baseline_version_id IS DISTINCT FROM (
               SELECT version_id FROM agent_assignment_versions WHERE scope_type = 'global' AND status = 'active')`,
            [versionId],
          );
          if (stale.length) {
            throw new AgentAssignmentStoreError('Global routing changed after this proposal was generated', 409, 'routing-baseline-changed');
          }
          const validation = validate ? await validate(client) : undefined;
          if (validation?.status === 'invalid') return { change: null, validation };
          await client.query(
            `UPDATE agent_assignment_versions
             SET status = 'superseded', superseded_at = clock_timestamp()
             WHERE status = 'active' AND scope_type = $1 AND project_key IS NOT DISTINCT FROM $2`,
            [row.scope_type, row.project_key],
          );
          const { rows } = await client.query<VersionRow>(
            `UPDATE agent_assignment_versions
             SET status = 'active', pull_request = $2::jsonb, approved_by = $3, approved_at = $4,
                 activated_at = clock_timestamp(), activated_by = $5
             WHERE version_id = $1
             RETURNING *`,
            [versionId, JSON.stringify(input.pullRequest), input.approvedBy, input.approvedAt, input.actor],
          );
          return { change: publicVersion(rows[0]), validation };
        });
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
          throw new AgentAssignmentStoreError('Another approved assignment version is already active for this scope', 409, 'assignment-active-conflict');
        }
        throw error;
      }
    },

    async decisionCatalog(client: Queryable = pool): Promise<AssignmentDecisionOption[]> {
      const { rows } = await client.query<DecisionOptionRow>(
        `SELECT decision_key, role, agent, model, model_provider, tier, default_rank, execution
         FROM agent_assignment_decision_options
         WHERE operator_selectable
         ORDER BY role, default_rank, decision_key`,
      );
      return rows.map(decisionOption);
    },

    async executableDecisionAssignments(client: Queryable = pool,projectKey?:string): Promise<ExecutableAssignmentDecision[]> {
      const [catalog, accounts] = await Promise.all([
        this.decisionCatalog(client),
        this.accountsEvidence(client,projectKey),
      ]);
      const executable: ExecutableAssignmentDecision[] = [];
      for (const option of catalog) {
        for (const account of accounts.values()) {
          if (account.provider !== option.agent
            || !accountHasExecutableEvidence(account)
            || !accountSupportsModel(account, option.model)) continue;
          executable.push({ ...option, accountAlias: account.accountAlias });
        }
      }
      return executable.sort((left, right) => left.role.localeCompare(right.role)
        || left.defaultRank - right.defaultRank
        || left.decisionKey.localeCompare(right.decisionKey)
        || left.accountAlias.localeCompare(right.accountAlias));
    },

    async resolveExecutableEffective(projectKey?: string, client: Queryable = pool): Promise<{
      effective: EffectiveAssignmentMap;
      executableDecisions: ExecutableAssignmentDecision[];
    }> {
      const versions = await this.activeVersionSnapshots(projectKey, client);
      const effective = resolveEffectiveAssignments(versions.global, versions.project);
      const executableDecisions = await this.executableDecisionAssignments(client,projectKey);
      return { effective: applyExecutableDefaultAccounts(effective, executableDecisions), executableDecisions };
    },

    async accountsEvidence(client: Queryable = pool,projectKey?:string): Promise<Map<string, AssignmentAccountEvidence>> {
      const { rows } = await client.query<AccountRow>(
        `SELECT account_id, provider, account_alias, connection_state, validation_status, capabilities, validation_sample
         FROM subscription_accounts WHERE (($1::text IS NULL AND subscription_global_project_granted(account_id)) OR ($1::text IS NOT NULL AND subscription_project_authorized(account_id,$1)))`,[projectKey??null]
      );
      const accounts = new Map<string, AssignmentAccountEvidence>();
      for (const row of rows) {
        accounts.set(accountKey(row.provider, row.account_alias), {
          accountId: row.account_id,
          provider: row.provider,
          accountAlias: row.account_alias,
          connectionState: row.connection_state,
          validationStatus: row.validation_status,
          capabilities: row.capabilities,
          validationSample: row.validation_sample,
        });
      }
      return accounts;
    },

    async pinRun(
      run: RunKey,
      assignments: EffectiveAssignmentMap,
      validation: AssignmentPin['validation'],
    ): Promise<AssignmentPin[]> {
      await transact(pool, async (client) => {
        for (const assignment of Object.values(assignments)) {
          const insertedPin = await client.query(
            `INSERT INTO run_agent_assignment_pins
              (jira_key, run, role, agent, model, account_alias, model_provider, source, source_version_id,
               assignment, validation)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb)
             ON CONFLICT (jira_key, run, role) DO NOTHING`,
            [
              run.jiraKey,
              run.run,
              assignment.role,
              assignment.agent,
              assignment.model,
              assignment.accountAlias,
              assignment.modelProvider,
              assignment.source,
              assignment.sourceVersionId,
              JSON.stringify({ ...assignment, roleContractVersion }),
              JSON.stringify(validation),
            ],
          );
          if ((insertedPin.rowCount ?? 0) === 1 && assignment.accountAlias) {
            await client.query(
              `INSERT INTO run_subscription_account_references (jira_key, run, role, account_id)
               SELECT $1, $2, $3, account_id FROM subscription_accounts
               WHERE provider = $4 AND account_alias = $5
               ON CONFLICT (jira_key, run, role) DO NOTHING`,
              [run.jiraKey, run.run, assignment.role, assignment.agent, assignment.accountAlias],
            );
          }
        }
      });
      return this.readRunPins(run);
    },

    async readRunPins(run: RunKey): Promise<AssignmentPin[]> {
      const { rows } = await pool.query<PinRow>(
        `SELECT role, agent, model, account_alias, model_provider, source, source_version_id, assignment, validation, pinned_at
         FROM effective_run_agent_assignment_pins
         WHERE jira_key = $1 AND run = $2
         ORDER BY role`,
        [run.jiraKey, run.run],
      );
      return rows.map(publicPin);
    },
  };
}

export async function validateExecutableAssignments(
  store: AgentAssignmentStore,
  assignments: EffectiveAssignmentMap,
  options: { project?: ProjectPolicy; implementerActualProvider?: string;projectKey?:string } = {},
  client?: PoolClient,
) {
  const [accounts, executableDecisions] = await Promise.all([
    store.accountsEvidence(client,options.projectKey),
    store.executableDecisionAssignments(client,options.projectKey),
  ]);
  return validateEffectiveAssignments(assignments, accounts, {
    ...options,
    executableAssignments: executableAssignmentKeySet(executableDecisions),
  });
}

export async function validateAssignmentCandidate(
  store: AgentAssignmentStore,
  change: {
    scopeType: AssignmentScopeType;
    projectKey: string | null;
    assignments: RoleAssignmentOverrides;
    projectPolicy?: ProjectPolicy | null;
  },
  client?: PoolClient,
): Promise<AssignmentValidationResult> {
  if (change.scopeType === 'project') {
    const versions = await store.activeVersionSnapshots(change.projectKey ?? undefined, client);
    const effective = applyExecutableDefaultAccounts(
      resolveEffectiveAssignments(versions.global, { versionId: 'preview', assignments: change.assignments }),
      await store.executableDecisionAssignments(client,change.projectKey??undefined),
    );
    return validateExecutableAssignments(store, effective, { project: change.projectPolicy ?? undefined,projectKey:change.projectKey??undefined }, client);
  }

  const candidateGlobal = { versionId: 'candidate', assignments: change.assignments };
  const effective = resolveEffectiveAssignments(candidateGlobal, null);
  const validation = await validateExecutableAssignments(store, effective, {}, client);
  const issues = [...validation.issues];
  for (const projectVersion of await store.activeProjectVersionSnapshots(client)) {
    const projectEffective = resolveEffectiveAssignments(candidateGlobal, {
      versionId: projectVersion.versionId,
      assignments: projectVersion.assignments,
    });
    const projectValidation = await validateExecutableAssignments(store, projectEffective, {
      project: projectVersion.projectPolicy ?? undefined,projectKey:projectVersion.projectKey??undefined,
    }, client);
    issues.push(...projectValidation.issues.map((issue) => ({
      ...issue,
      detail: `[${projectVersion.projectKey}] ${issue.detail}`,
    })));
  }
  return { status: issues.length ? 'invalid' : 'valid', issues };
}

function projectKeyForRun(run: RunKey): string {
  return run.jiraKey.split('-')[0];
}

export type RunReviewerHold = Extract<ReviewerSelection, { status: 'held' }>;

// Reviewer problems that another eligible reviewer, or consent, can resolve.
const reviewerAvailabilityIssues = new Set([
  'provider-not-permitted', 'account-missing', 'account-unavailable', 'account-capability-unsupported',
  'assignment-not-in-decision-table', 'reviewer-provider-not-independent',
]);

export async function validateRunAgentAssignments(
  pool: Pool,
  input: Simulation,
): Promise<{
  effective: EffectiveAssignmentMap;
  validation: AssignmentValidationResult;
  policy: ModelPolicy;
  hold: RunReviewerHold | null;
}> {
  const store = pgAgentAssignmentStore(pool);
  const projectKey = projectKeyForRun(input);
  const { effective, executableDecisions } = await store.resolveExecutableEffective(projectKey);
  const policy = await resolveProjectPolicy(pool, projectKey, input.task?.project);
  // Without a policy only simulated steps can run: every model call checks the pinned policy and fails closed.
  const enforced = policy.missing ? null : policy;
  const accounts = await store.accountsEvidence(undefined,projectKey);
  const options = {
    project: enforced ?? undefined,
    executableAssignments: executableAssignmentKeySet(executableDecisions),
  };
  const configured = validateEffectiveAssignments(effective, accounts, options);
  if (configured.issues.some((issue) => issue.role !== 'reviewer' || !reviewerAvailabilityIssues.has(issue.code))) {
    return { effective, validation: configured, policy, hold: null };
  }
  const selection = await evaluateRunReviewer(pool, {
    run: input,
    implementer: effective.implementer,
    preferred: effective.reviewer,
    policy: enforced,
    minimumTier: 'mid',
  });
  if (selection.status === 'held') return { effective, validation: configured, policy, hold: selection };
  const { candidate, authorization } = selection;
  const { agent, model, accountAlias } = effective.reviewer;
  effective.reviewer = {
    ...effective.reviewer,
    configured: { agent, model, accountAlias },
    agent: candidate.agent,
    model: candidate.model,
    modelProvider: candidate.modelProvider,
    accountAlias: candidate.accountAlias,
  };
  const executableAssignments = new Set(options.executableAssignments);
  executableAssignments.add(executableAssignmentKey('reviewer', candidate.agent, candidate.model, candidate.accountAlias));
  const validation = validateEffectiveAssignments(effective, accounts, {
    ...options, executableAssignments, reviewAuthorization: authorization,
  });
  return { effective, validation, policy, hold: null };
}

export async function pinRunAgentAssignments(
  pool: Pool,
  input: Simulation,
  options: { requirePolicy?: boolean } = {},
): Promise<{ status: 'pinned' } | { status: 'held'; hold: RunReviewerHold }> {
  const store = pgAgentAssignmentStore(pool);
  if ((await store.readRunPins(input)).length) return { status: 'pinned' };
  const { effective, validation, policy, hold } = await validateRunAgentAssignments(pool, input);
  if (policy.missing && options.requirePolicy) {
    throw new AgentAssignmentValidationError({
      status: 'invalid',
      issues: [modelPolicyViolation(policy, { provider: '', model: '', free: false })!],
    });
  }
  if (hold) return { status: 'held', hold };
  if (validation.status === 'invalid') throw new AgentAssignmentValidationError(validation);
  await pinRunPolicy(pool, input, policy);
  await store.pinRun(input, effective, validation);
  return { status: 'pinned' };
}

export type AgentAssignmentStore = ReturnType<typeof pgAgentAssignmentStore>;
