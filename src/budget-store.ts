import { randomUUID } from 'node:crypto';
import { projectKeyFromJiraKey } from './auth';
import { readAppsPolicies } from './apps-defaults-store';
import { checkAppsBudgetCaps } from './apps-defaults';
import { emitTelemetry, currentTelemetry } from './telemetry.js';
import { aggregateModelCosts, modelCostEvidenceRanks, type ModelCostSource, type ModelCostEvidence } from './model-cost';
import type { Pool, PoolClient } from 'pg';
import { BudgetInputError, budgetInput } from './budget';
import type { RunIdentity, SimulationBudget, Step } from './contracts';
import {
  bufferReserveMicros,
  isBufferReached,
  isWarningReached,
  newWorkLimitMicros,
  validateBillingMode,
  validateStoredBufferPercent,
  type BudgetBillingMode,
} from './shared-budget';

type Scope = 'global' | 'project' | 'task';

type Queryable = {
  query<T = unknown>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
};

interface AccountRow {
  account_id: string;
  scope: Scope;
  parent_account_id: string | null;
  task_default_micros: string | number | null;
  initial_ceiling_micros: string | number;
  ceiling_micros: string | number;
  buffer_percent: number;
  step_ceiling_micros: string | number | null;
  current_period: string;
  reserved_micros: string | number;
  spent_micros: string | number;
  subscription_spent_micros: string | number;
  api_spent_micros: string | number;
  peak_committed_micros: string | number;
  last_reset_at: Date | null;
}

interface ReservationRow {
  reservation_id: string;
  jira_key: string;
  run: number;
  step_number: number;
  attempt: number;
  step: string;
  task_account_id: string;
  estimated_cost_micros: string | number;
  reserved_cost_micros: string | number;
  actual_cost_micros: string | number | null;
  cost_source: ModelCostSource | 'legacy' | null;
  additional_paid_micros: string | number | null;
  supplemental_cost_micros: string | number;
  settled_period: string | null;
  billing_mode: BudgetBillingMode;
  provider: string | null;
  model: string | null;
  input_tokens: string | number | null;
  output_tokens: string | number | null;
  period_month: string;
  status: 'reserved' | 'settled';
  terminal_outcome: 'succeeded' | 'failed' | null;
  created_at: Date;
  settled_at: Date | null;
}

export interface AccountBalance {
  accountId: string;
  scope: Scope;
  parentAccountId: string | null;
  initialCeilingMicros: number;
  ceilingMicros: number;
  approvedIncreaseMicros: number;
  effectiveCeilingMicros: number;
  bufferPercent: number;
  bufferReserveMicros: number;
  newWorkLimitMicros: number;
  stepCeilingMicros: number | null;
  currentPeriod: string;
  reservedMicros: number;
  spentMicros: number;
  subscriptionSpentMicros: number;
  apiSpentMicros: number;
  committedMicros: number;
  availableMicros: number;
  peakCommittedMicros: number;
  lastResetAt: string | null;
  warning: boolean;
  bufferReached: boolean;
}

export interface BudgetReservation {
  reservationId: string;
  jiraKey: string;
  run: number;
  stepNumber: number;
  attempt: number;
  step: string;
  taskAccountId: string;
  estimatedCostMicros: number;
  reservedCostMicros: number;
  actualCostMicros: number | null;
  costSource: ModelCostSource | 'legacy' | null;
  additionalPaidMicros: number | null;
  billingMode: BudgetBillingMode;
  provider: string | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  periodMonth: string;
  status: 'reserved' | 'settled';
  terminalOutcome: 'succeeded' | 'failed' | null;
  createdAt: string;
  settledAt: string | null;
}

export interface BudgetWarning {
  scope: Scope;
  accountId: string;
  committedMicros: number;
  effectiveCeilingMicros: number;
}

export type ReserveStepResult =
  | {
      status: 'reserved';
      duplicate: boolean;
      reservation: BudgetReservation;
      warning: boolean;
      warnings: BudgetWarning[];
    }
  | {
      status: 'approval-required';
      requiredIncreaseMicros: number;
      maxIncreaseMicros?: number;
      remainingMicros?: number;
      committedMicros: number;
      effectiveCeilingMicros: number;
      warnings: BudgetWarning[];
    }
  | {
      status: 'blocked';
      blockedScope: 'step' | 'project' | 'global';
      reason?: 'step-ceiling-exceeded' | 'buffer-reached' | 'ceiling-exceeded' | 'apps-cap-exceeded';
      accountId: string;
      committedMicros: number;
      ceilingMicros: number;
      currentPeriod?: string;
      remainingMicros?: number;
    }
  | { status: 'cancelled' };

export type SettleStepResult =
  | {
      status: 'settled' | 'reconciled';
      duplicate: false;
      reservation: BudgetReservation;
      actualCostMicros: number;
      releasedCostMicros: number;
    }
  | {
      status: 'duplicate';
      duplicate: true;
      reservation: BudgetReservation;
      actualCostMicros: number;
      releasedCostMicros: number;
    };

export interface BudgetWarningEvent extends BudgetWarning {
  run: number | null;
  stepNumber: number | null;
  step: string | null;
  occurredAt: string;
}

export interface TaskBudgetDecision {
  decisionId: string;
  actor: string;
  action: 'approve-increase' | 'refuse-increase';
  increaseMicros: number;
  reason: string | null;
  run: number | null;
  stepNumber: number | null;
  decidedAt: string;
}

export interface TaskBudgetSnapshot {
  jiraKey: string;
  task: AccountBalance;
  parents: AccountBalance[];
  reservations: BudgetReservation[];
  modelCalls?: {callId: string; reservationId: string; role: string; activityStepNumber: number; model: string | null; adapter: string | null;
    costSource: ModelCostSource; costMicros: number; billingMode: BudgetBillingMode; inputTokens: number | null;
    outputTokens: number | null; durationMs: number | null}[];
  decisions: TaskBudgetDecision[];
  warnings: BudgetWarningEvent[];
}

function numberValue(value: string | number | null): number {
  return Number(value ?? 0);
}

function micros(value: number, name: string, positive = false) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000_000_000_000 || (positive && value === 0)) {
    throw new BudgetInputError(`${name} must be a safe ${positive ? 'positive' : 'non-negative'} integer micro-USD amount`);
  }
  return value;
}

function accountId(value: string, name: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,127}$/.test(value)) throw new BudgetInputError(`${name} has an invalid budget account ID`);
  return value;
}

export function taskAccountId(jiraKey: string) {
  return `task:${jiraKey}`;
}

function hierarchy(input: SimulationBudget | undefined, jiraKey: string) {
  const budget = budgetInput(input);
  const bufferPercent = validateStoredBufferPercent(input?.bufferPercent);
  const stepCeilingMicros = input?.stepCeilingMicros === undefined ? null : micros(input.stepCeilingMicros, 'stepCeilingMicros');
  const rows = [
    {
      scope: 'global' as const,
      accountId: accountId(budget.globalAccountId, 'globalAccountId'),
      parentAccountId: null,
      ceilingMicros: micros(budget.globalCeilingMicros, 'globalCeilingMicros'),
      ceilingConfigured: input?.globalCeilingMicros !== undefined,
      bufferPercent,
      stepCeilingMicros,
    },
    {
      scope: 'project' as const,
      accountId: accountId(budget.projectAccountId, 'projectAccountId'),
      parentAccountId: accountId(budget.globalAccountId, 'globalAccountId'),
      ceilingMicros: micros(budget.projectCeilingMicros, 'projectCeilingMicros'),
      ceilingConfigured: input?.projectCeilingMicros !== undefined,
      bufferPercent,
      stepCeilingMicros,
    },
    {
      scope: 'task' as const,
      accountId: taskAccountId(jiraKey),
      parentAccountId: accountId(budget.projectAccountId, 'projectAccountId'),
      ceilingMicros: micros(budget.taskCeilingMicros, 'taskCeilingMicros'),
      ceilingConfigured: input?.taskCeilingMicros !== undefined,
      bufferPercent: 0,
      stepCeilingMicros: null,
    },
  ];
  if (new Set(rows.map((row) => row.accountId)).size !== rows.length) throw new BudgetInputError('Budget account IDs must be distinct');
  return rows;
}

function account(row: AccountRow, approvedIncreaseMicros = 0): AccountBalance {
  const initialCeilingMicros = numberValue(row.initial_ceiling_micros);
  const ceilingMicros = numberValue(row.ceiling_micros);
  const approved = row.scope === 'task' ? approvedIncreaseMicros : 0;
  const effectiveCeilingMicros = ceilingMicros + approved;
  const bufferPercent = Number(row.buffer_percent ?? 0);
  const reserve = bufferReserveMicros(effectiveCeilingMicros, bufferPercent);
  const newWorkLimit = newWorkLimitMicros(effectiveCeilingMicros, bufferPercent);
  const reservedMicros = numberValue(row.reserved_micros);
  const spentMicros = numberValue(row.spent_micros);
  const committedMicros = reservedMicros + spentMicros;
  return {
    accountId: row.account_id,
    scope: row.scope,
    parentAccountId: row.parent_account_id,
    initialCeilingMicros,
    ceilingMicros,
    approvedIncreaseMicros: approved,
    effectiveCeilingMicros,
    bufferPercent,
    bufferReserveMicros: reserve,
    newWorkLimitMicros: newWorkLimit,
    stepCeilingMicros: row.step_ceiling_micros === null ? null : numberValue(row.step_ceiling_micros),
    currentPeriod: row.current_period,
    reservedMicros,
    spentMicros,
    subscriptionSpentMicros: numberValue(row.subscription_spent_micros),
    apiSpentMicros: numberValue(row.api_spent_micros),
    committedMicros,
    availableMicros: Math.max(0, effectiveCeilingMicros - committedMicros),
    peakCommittedMicros: numberValue(row.peak_committed_micros),
    lastResetAt: row.last_reset_at?.toISOString() ?? null,
    warning: isWarningReached(committedMicros, effectiveCeilingMicros),
    bufferReached: isBufferReached(committedMicros, effectiveCeilingMicros, bufferPercent),
  };
}

function reservation(row: ReservationRow): BudgetReservation {
  return {
    reservationId: row.reservation_id,
    jiraKey: row.jira_key,
    run: row.run,
    stepNumber: row.step_number,
    attempt: row.attempt ?? 1,
    step: row.step,
    taskAccountId: row.task_account_id,
    estimatedCostMicros: numberValue(row.estimated_cost_micros),
    reservedCostMicros: numberValue(row.reserved_cost_micros),
    actualCostMicros: row.actual_cost_micros === null ? null : numberValue(row.actual_cost_micros),
    costSource: row.cost_source ?? null,
    additionalPaidMicros: row.additional_paid_micros == null ? null : numberValue(row.additional_paid_micros),
    billingMode: row.billing_mode,
    provider: row.provider,
    model: row.model,
    inputTokens: row.input_tokens === null ? null : numberValue(row.input_tokens),
    outputTokens: row.output_tokens === null ? null : numberValue(row.output_tokens),
    periodMonth: row.period_month,
    status: row.status,
    terminalOutcome: row.terminal_outcome,
    createdAt: row.created_at.toISOString(),
    settledAt: row.settled_at?.toISOString() ?? null,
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

async function ensureHierarchy(client: PoolClient, input: SimulationBudget | undefined, jiraKey: string) {
  const rows = hierarchy(input, jiraKey);
  for (const [index, row] of rows.entries()) {
    // Child inserts take a key-share lock on their parent; lock parents root-to-leaf first so concurrent upgrades cannot deadlock.
    if (index > 0 && row.parentAccountId) {
      const parent = await lockAccount(client, row.parentAccountId);
      if (row.scope === 'task' && parent.task_default_micros != null) {
        const limit = numberValue(parent.task_default_micros);
        row.ceilingMicros = row.ceilingConfigured ? Math.min(limit, row.ceilingMicros) : limit;
      }
    }
    await client.query(
      `INSERT INTO budget_accounts
         (account_id, scope, parent_account_id, initial_ceiling_micros, ceiling_micros, buffer_percent, step_ceiling_micros)
       VALUES ($1, $2, $3, $4, $4, $5, $6) ON CONFLICT (account_id) DO NOTHING`,
      [row.accountId, row.scope, row.parentAccountId, row.ceilingMicros, row.bufferPercent, row.stepCeilingMicros],
    );
  }
  return rows;
}

const accountSelectColumns = `account_id, scope, parent_account_id, initial_ceiling_micros, ceiling_micros,
     buffer_percent, step_ceiling_micros, current_period, reserved_micros, spent_micros,
     subscription_spent_micros, api_spent_micros, peak_committed_micros, last_reset_at`;

async function lockAccount(client: PoolClient, accountIdValue: string): Promise<AccountRow> {
  const { rows } = await client.query<AccountRow>(
    `SELECT ${accountSelectColumns}, task_default_micros
     FROM budget_accounts WHERE account_id = $1 FOR UPDATE`,
    [accountIdValue],
  );
  if (!rows[0]) throw new Error(`Budget account not found: ${accountIdValue}`);
  return rows[0];
}

async function approvedIncrease(client: Queryable, taskAccount: string): Promise<number> {
  const { rows } = await client.query<{ total: string | number }>(
    `SELECT COALESCE(SUM(increase_micros), 0) AS total FROM task_budget_decisions
     WHERE task_account_id = $1 AND action = 'approve-increase'`,
    [taskAccount],
  );
  return numberValue(rows[0].total);
}

async function insertEvent(
  client: PoolClient,
  event: {
    accountId?: string | null;
    reservationId?: string | null;
    jiraKey?: string | null;
    run?: number | null;
    stepNumber?: number | null;
    type: 'reservation' | 'settlement' | 'release' | 'warning' | 'approval-required' | 'parent-ceiling-blocked'
      | 'step-ceiling-blocked' | 'buffer-blocked' | 'increase-approved' | 'increase-refused'
      | 'monthly-reset' | 'account-configured' | 'reconciliation';
    amountMicros?: number | null;
    detail: Record<string, unknown>;
  },
) {
  await client.query(
    `INSERT INTO budget_events
       (account_id, reservation_id, jira_key, run, step_number, event_type, amount_micros, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [event.accountId ?? null, event.reservationId ?? null, event.jiraKey ?? null, event.run ?? null,
      event.stepNumber ?? null, event.type, event.amountMicros ?? null, JSON.stringify(event.detail)],
  );
}

function warningFor(balance: AccountBalance, committedAfter: number): BudgetWarning | null {
  return isWarningReached(committedAfter, balance.effectiveCeilingMicros)
    ? {
        scope: balance.scope,
        accountId: balance.accountId,
        committedMicros: committedAfter,
        effectiveCeilingMicros: balance.effectiveCeilingMicros,
      }
    : null;
}

const accountChainSql = `WITH RECURSIVE chain AS (
       SELECT ${accountSelectColumns}, 0 AS depth
       FROM budget_accounts WHERE account_id = $1
       UNION ALL
       SELECT parent.account_id, parent.scope, parent.parent_account_id, parent.initial_ceiling_micros,
              parent.ceiling_micros, parent.buffer_percent, parent.step_ceiling_micros, parent.current_period,
              parent.reserved_micros, parent.spent_micros, parent.subscription_spent_micros,
              parent.api_spent_micros, parent.peak_committed_micros, parent.last_reset_at, chain.depth + 1
       FROM budget_accounts parent JOIN chain ON parent.account_id = chain.parent_account_id
     )
     SELECT ${accountSelectColumns}
     FROM chain ORDER BY depth DESC`;

async function chainForTask(client: PoolClient, taskAccount: string) {
  const { rows } = await client.query<AccountRow>(
    accountChainSql,
    [taskAccount],
  );
  if (rows.length !== 3 || rows[0].scope !== 'global' || rows[1].scope !== 'project' || rows[2].scope !== 'task') {
    throw new Error(`Incomplete budget account hierarchy for ${taskAccount}`);
  }
  const locked: AccountRow[] = [];
  for (const row of rows) locked.push(await lockAccount(client, row.account_id));
  return locked;
}

async function lockChain(client: PoolClient, rows: ReturnType<typeof hierarchy>) {
  const locked: AccountRow[] = [];
  for (const row of rows) {
    const current = await lockAccount(client, row.accountId);
    const managed = row.scope === 'project' ? current.task_default_micros != null
      : row.scope === 'task' && locked[1].task_default_micros != null;
    if (current.scope !== row.scope || current.parent_account_id !== row.parentAccountId
      || (!managed && row.ceilingConfigured && numberValue(current.ceiling_micros) !== row.ceilingMicros)) {
      throw new BudgetInputError(`Budget account ${row.accountId} already exists with different scope, parent, or ceiling`);
    }
    // An explicit Task ceiling provisions the account. Once managed, the locked
    // stored Task ceiling is authoritative: a stale input must not manufacture
    // a Task-wide approval shortfall or raise the operator-approved ceiling.
    // Retain the tighter explicit Project limit for the parent guard.
    if (managed && row.scope === 'project' && row.ceilingConfigured) {
      current.ceiling_micros = Math.min(numberValue(current.ceiling_micros), row.ceilingMicros);
    }
    locked.push(current);
  }
  return locked;
}

export function pgBudgetStore(pool: Pool) {
  return {
    async reserveStep(input: {
      run: RunIdentity;
      stepNumber: number;
      attempt?: number;
      step: Step;
      estimatedCostMicros: number;
      reservedCostMicros?: number;
      billingMode?: BudgetBillingMode;
      provider?: string;
      model?: string;
      inputTokens?: number;
      outputTokens?: number;
      inputPriceMicrosPerMillionTokens?: number;
      outputPriceMicrosPerMillionTokens?: number;
      stepCeilingMicros?: number;
      budget?: SimulationBudget;
    }): Promise<ReserveStepResult> {
      const attempt = input.attempt ?? 1;
      if (!Number.isInteger(attempt) || attempt < 1) {
        throw new BudgetInputError('attempt must be a positive integer');
      }
      const estimatedCostMicros = micros(input.estimatedCostMicros, 'estimatedCostMicros');
      const reservedCostMicros = micros(input.reservedCostMicros ?? estimatedCostMicros, 'reservedCostMicros');
      const billingMode = validateBillingMode(input.billingMode ?? input.budget?.billingMode);
      const explicitStepCeiling = input.stepCeilingMicros ?? input.budget?.stepCeilingMicros;
      if (explicitStepCeiling !== undefined) micros(explicitStepCeiling, 'stepCeilingMicros');
      if (reservedCostMicros < estimatedCostMicros) {
        throw new BudgetInputError('reservedCostMicros must cover estimatedCostMicros');
      }
      if (!Number.isInteger(input.stepNumber) || input.stepNumber < 1 || input.stepNumber > 11) {
        throw new BudgetInputError('stepNumber must be between 1 and 11');
      }
      return transact(pool, async (client) => {
        const projectKey = projectKeyFromJiraKey(input.run.jiraKey);
        const policy = (await readAppsPolicies(client, [projectKey])).get(projectKey)!;
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1), $2)', [input.run.jiraKey, input.run.run]);
        const cancellation = await client.query(
          'SELECT 1 FROM run_cancellations WHERE jira_key = $1 AND run = $2 LIMIT 1',
          [input.run.jiraKey, input.run.run],
        );
        if (cancellation.rows[0]) return { status: 'cancelled' as const };
        const expected = await ensureHierarchy(client, input.budget, input.run.jiraKey);
        const lockedRows = await lockChain(client, expected);
        const globalRow = lockedRows[0];
        const projectRow = lockedRows[1];
        const taskRow = lockedRows[2];
        const existing = await client.query<ReservationRow>(
          `SELECT * FROM step_budget_reservations WHERE jira_key = $1 AND run = $2 AND step_number = $3 AND attempt = $4`,
          [input.run.jiraKey, input.run.run, input.stepNumber, attempt],
        );
        if (existing.rows[0]) {
          return {
            status: 'reserved', duplicate: true, reservation: reservation(existing.rows[0]), warning: false, warnings: [],
          };
        }
        const activePeriod = globalRow.current_period;
        const priorRunActivity = await client.query<{ exists: number }>(
          `SELECT 1 AS exists FROM step_budget_reservations
           WHERE jira_key = $1 AND run = $2 LIMIT 1`,
          [input.run.jiraKey, input.run.run],
        );
        const isNewRun = !priorRunActivity.rows[0];
        const increase = await approvedIncrease(client, taskRow.account_id);
        const projectCap = policy.monthlyBudgetMicros.value;
        const taskCap = policy.taskBudgetMicros.value;
        const capBlock = checkAppsBudgetCaps(policy,
          numberValue(projectRow.reserved_micros) + numberValue(projectRow.spent_micros),
          numberValue(taskRow.reserved_micros) + numberValue(taskRow.spent_micros), reservedCostMicros);
        if (capBlock) {
          const target = capBlock.account === 'project' ? projectRow : taskRow;
          // A policy cap is not a Task approval request. The existing project
          // configuration must be explicitly reviewed before retrying.
          await insertEvent(client, {
            accountId: target.account_id, jiraKey: input.run.jiraKey, run: input.run.run,
            stepNumber: input.stepNumber, type: 'parent-ceiling-blocked', amountMicros: reservedCostMicros,
            detail: { step: input.step, reason: 'apps-cap-exceeded', accountScope: capBlock.account,
              committedMicros: capBlock.committed, ceilingMicros: capBlock.limit },
          });
          emitTelemetry('lead.apps-policy.admission', { outcome: 'denied', step: input.step, stepNumber: input.stepNumber });
          return { status: 'blocked', blockedScope: 'project', reason: 'apps-cap-exceeded',
            accountId: target.account_id, committedMicros: capBlock.committed, ceilingMicros: capBlock.limit,
            remainingMicros: Math.max(0, capBlock.limit - (capBlock.committed - reservedCostMicros)) };
        }
        const balances = lockedRows.map(row => account(
          row.scope === 'project' && projectCap !== null
            ? { ...row, ceiling_micros: Math.min(numberValue(row.ceiling_micros), projectCap) } : row,
          row.scope === 'task' ? increase : 0,
        ));
        const warnings: BudgetWarning[] = [];

        const stepCeilings = [
          explicitStepCeiling,
          projectRow.step_ceiling_micros === null ? undefined : numberValue(projectRow.step_ceiling_micros),
          globalRow.step_ceiling_micros === null ? undefined : numberValue(globalRow.step_ceiling_micros),
        ].filter((value): value is number => value !== undefined);
        const effectiveStepCeiling = stepCeilings.length > 0 ? Math.min(...stepCeilings) : null;
        if (effectiveStepCeiling !== null && reservedCostMicros > effectiveStepCeiling) {
          await insertEvent(client, {
            accountId: taskRow.account_id, jiraKey: input.run.jiraKey, run: input.run.run,
            stepNumber: input.stepNumber, type: 'step-ceiling-blocked', amountMicros: reservedCostMicros,
            detail: {
              step: input.step, blockedScope: 'step', reason: 'step-ceiling-exceeded',
              reservedCostMicros, stepCeilingMicros: effectiveStepCeiling,
            },
          });
          return {
            status: 'blocked', blockedScope: 'step', reason: 'step-ceiling-exceeded',
            accountId: taskRow.account_id, committedMicros: reservedCostMicros, ceilingMicros: effectiveStepCeiling, remainingMicros: effectiveStepCeiling,
          };
        }

        for (const balance of balances) {
          const committedAfter = balance.committedMicros + reservedCostMicros;
          if (balance.scope === 'task' && committedAfter > balance.effectiveCeilingMicros) {
            const requiredIncreaseMicros = committedAfter - balance.effectiveCeilingMicros;
            await insertEvent(client, {
              accountId: balance.accountId, jiraKey: input.run.jiraKey, run: input.run.run,
              stepNumber: input.stepNumber, type: 'approval-required', amountMicros: reservedCostMicros,
              detail: {
                step: input.step, requiredIncreaseMicros, committedMicros: committedAfter,
                effectiveCeilingMicros: balance.effectiveCeilingMicros,
              },
            });
            return {
              status: 'approval-required', requiredIncreaseMicros, maxIncreaseMicros: Math.max(0, Math.min(taskCap ?? Number.POSITIVE_INFINITY, ...balances.filter(item => item.scope !== 'task').map(item => item.effectiveCeilingMicros)) - balance.effectiveCeilingMicros), remainingMicros: Math.min(...balances.map(item => item.availableMicros)), committedMicros: committedAfter,
              effectiveCeilingMicros: balance.effectiveCeilingMicros, warnings,
            };
          }
          if (balance.scope !== 'task' && committedAfter > balance.effectiveCeilingMicros) {
            await insertEvent(client, {
              accountId: balance.accountId, jiraKey: input.run.jiraKey, run: input.run.run,
              stepNumber: input.stepNumber, type: 'parent-ceiling-blocked', amountMicros: reservedCostMicros,
              detail: {
                step: input.step, blockedScope: balance.scope, reason: 'ceiling-exceeded',
                committedMicros: committedAfter, ceilingMicros: balance.effectiveCeilingMicros, currentPeriod: balance.currentPeriod,
              },
            });
            return {
              status: 'blocked', blockedScope: balance.scope, reason: 'ceiling-exceeded', accountId: balance.accountId,
              committedMicros: committedAfter, ceilingMicros: balance.effectiveCeilingMicros, currentPeriod: balance.currentPeriod, remainingMicros: balance.availableMicros,
            };
          }
          if (
            balance.scope !== 'task'
            && (balance.scope === 'global' || isNewRun)
            && isBufferReached(committedAfter, balance.effectiveCeilingMicros, balance.bufferPercent)
          ) {
            await insertEvent(client, {
              accountId: balance.accountId, jiraKey: input.run.jiraKey, run: input.run.run,
              stepNumber: input.stepNumber, type: 'buffer-blocked', amountMicros: reservedCostMicros,
              detail: {
                step: input.step, blockedScope: balance.scope, reason: 'buffer-reached',
                bufferPercent: balance.bufferPercent, committedMicros: committedAfter,
                newWorkLimitMicros: balance.newWorkLimitMicros, ceilingMicros: balance.effectiveCeilingMicros,
              },
            });
            return {
              status: 'blocked', blockedScope: balance.scope, reason: 'buffer-reached', accountId: balance.accountId,
              committedMicros: committedAfter, ceilingMicros: balance.newWorkLimitMicros, currentPeriod: balance.currentPeriod, remainingMicros: Math.max(0, balance.newWorkLimitMicros - balance.committedMicros),
            };
          }
          const warning = warningFor(balance, committedAfter);
          if (warning) warnings.push(warning);
        }

        const reservationId = randomUUID();
        const inserted = await client.query<ReservationRow>(
          `INSERT INTO step_budget_reservations
             (reservation_id, jira_key, run, step_number, attempt, step, task_account_id,
              estimated_cost_micros, reserved_cost_micros, billing_mode, provider, model,
              input_tokens, output_tokens, input_price_micros_per_million,
              output_price_micros_per_million, period_month)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
           ON CONFLICT (jira_key, run, step_number, attempt) DO NOTHING
           RETURNING *`,
          [reservationId, input.run.jiraKey, input.run.run, input.stepNumber, attempt, input.step,
            taskRow.account_id, estimatedCostMicros, reservedCostMicros, billingMode,
            input.provider ?? null, input.model ?? null, input.inputTokens ?? null,
            input.outputTokens ?? null, input.inputPriceMicrosPerMillionTokens ?? null,
            input.outputPriceMicrosPerMillionTokens ?? null, activePeriod],
        );

        if (!inserted.rows[0]) {
          const existing = await client.query<ReservationRow>(
            `SELECT * FROM step_budget_reservations WHERE jira_key = $1 AND run = $2 AND step_number = $3 AND attempt = $4`,
            [input.run.jiraKey, input.run.run, input.stepNumber, attempt],
          );
          if (!existing.rows[0]) throw new Error('Budget reservation conflict could not be read');
          return {
            status: 'reserved', duplicate: true, reservation: reservation(existing.rows[0]), warning: false, warnings: [],
          };
        }

        for (const balance of balances) {
          await client.query(
            `UPDATE budget_accounts
             SET reserved_micros = reserved_micros + $2,
                 peak_committed_micros = GREATEST(peak_committed_micros, reserved_micros + $2 + spent_micros)
             WHERE account_id = $1`,
            [balance.accountId, reservedCostMicros],
          );
        }
        const current = reservation(inserted.rows[0]);
        await insertEvent(client, {
          accountId: taskRow.account_id, reservationId: current.reservationId, jiraKey: input.run.jiraKey,
          run: input.run.run, stepNumber: input.stepNumber, type: 'reservation', amountMicros: reservedCostMicros,
          detail: { step: input.step, billingMode, periodMonth: activePeriod },
        });
        for (const warning of warnings) {
          await insertEvent(client, {
            accountId: warning.accountId, reservationId: current.reservationId, jiraKey: input.run.jiraKey,
            run: input.run.run, stepNumber: input.stepNumber, type: 'warning', amountMicros: reservedCostMicros,
            detail: { step: input.step, scope: warning.scope, committedMicros: warning.committedMicros,
              effectiveCeilingMicros: warning.effectiveCeilingMicros, billingMode },
          });
        }
        return { status: 'reserved', duplicate: false, reservation: current, warning: warnings.length > 0, warnings };
      });
    },

    async settleStep(input: {
      run: RunIdentity;
      stepNumber: number;
      attempt?: number;
      step: Step;
      actualCostMicros: number;
      costSource?: ModelCostSource;
      evidenceActor?: string;
      useModelCalls?: boolean;
      supplementalCostMicros?: number;
      recomputeModelCalls?: boolean;
      callEvidence?: {callId: string; evidence: ModelCostEvidence};
      terminalOutcome: 'succeeded' | 'failed';
      inputTokens?: number;
      outputTokens?: number;
    }): Promise<SettleStepResult> {
      const attempt = input.attempt ?? 1;
      if (!Number.isInteger(attempt) || attempt < 1) {
        throw new BudgetInputError('attempt must be a positive integer');
      }
      micros(input.actualCostMicros, 'actualCostMicros');
      const result = await transact<SettleStepResult>(pool, async (client) => {
        const taskAccount = taskAccountId(input.run.jiraKey);
        const chain = await chainForTask(client, taskAccount);
        const locked = await client.query<ReservationRow>(
          `SELECT * FROM step_budget_reservations
           WHERE jira_key = $1 AND run = $2 AND step_number = $3 AND attempt = $4 FOR UPDATE`,
          [input.run.jiraKey, input.run.run, input.stepNumber, attempt],
        );
        const row = locked.rows[0];
        if (!row) throw new Error(`No budget reservation found for step ${input.stepNumber}`);
        let improvedCall = false;
        if (input.callEvidence) {
          if (row.status !== 'settled') throw new BudgetInputError('Only a settled reservation can be reconciled');
          const {callId, evidence} = input.callEvidence;
          const existingCall = await client.query<{cost_source: ModelCostSource}>(
            'SELECT cost_source FROM model_call_costs WHERE reservation_id = $1 AND call_id = $2 FOR UPDATE',
            [row.reservation_id, callId],
          );
          if (!existingCall.rows[0]) throw new BudgetInputError('Model call not found in this reservation');
          if (modelCostEvidenceRanks[evidence.source] > modelCostEvidenceRanks[existingCall.rows[0].cost_source]) {
            await client.query(
              `UPDATE model_call_costs SET cost_source = $2, cost_micros = $3, input_tokens = $4, output_tokens = $5
               WHERE call_id = $1`,
              [callId, evidence.source, evidence.costMicros, evidence.usage?.inputTokens ?? null, evidence.usage?.outputTokens ?? null],
            );
            improvedCall = true;
          }
        }
        const estimate = numberValue(row.estimated_cost_micros);
        const reserved = numberValue(row.reserved_cost_micros);
        const supplemental = micros(input.supplementalCostMicros ?? numberValue(row.supplemental_cost_micros), 'supplementalCostMicros');
        let actualCostMicros = input.actualCostMicros;
        let costSource = input.costSource;
        let additionalPaidMicros = row.billing_mode === 'api' ? actualCostMicros : 0;
        let mixedModelBilling = false;
        let inputTokens = input.inputTokens;
        let outputTokens = input.outputTokens;
        if (input.useModelCalls) {
          const { rows: calls } = await client.query<{ call_id: string; cost_micros: string; cost_source: ModelCostSource; billing_mode: BudgetBillingMode; input_tokens: string | null; output_tokens: string | null }>(
            'SELECT call_id, cost_micros, cost_source, billing_mode, input_tokens, output_tokens FROM model_call_costs WHERE reservation_id = $1', [row.reservation_id],
          );
          if (calls.length) {
            const evidence = aggregateModelCosts(calls.map(call => ({
              callId: call.call_id, costMicros: numberValue(call.cost_micros), source: call.cost_source,
            })), Math.max(0, reserved - supplemental));
            actualCostMicros = micros(evidence.costMicros + supplemental, 'aggregate model cost');
            costSource = evidence.source;
            inputTokens = calls.every(call => call.input_tokens !== null) ? calls.reduce((sum, call) => sum + numberValue(call.input_tokens), 0) : undefined;
            outputTokens = calls.every(call => call.output_tokens !== null) ? calls.reduce((sum, call) => sum + numberValue(call.output_tokens), 0) : undefined;
            const apiCalls = calls.filter(call => call.billing_mode === 'api');
            const subscriptionCalls = calls.filter(call => call.billing_mode === 'subscription');
            mixedModelBilling = apiCalls.length > 0 && subscriptionCalls.length > 0;
            const knownApi = apiCalls.reduce((sum, call) => sum + numberValue(call.cost_micros), row.billing_mode === 'api' ? supplemental : 0);
            const knownSubscription = subscriptionCalls.reduce((sum, call) => sum + numberValue(call.cost_micros), row.billing_mode === 'subscription' ? supplemental : 0);
            // Attribute any unmeasured remainder conservatively to API when an API call was unmeasured.
            additionalPaidMicros = apiCalls.some(call => call.cost_source === 'reservation')
              ? actualCostMicros - knownSubscription : knownApi;
          } else {
            const denied = await client.query('SELECT 1 FROM model_call_admission_denials WHERE reservation_id=$1 LIMIT 1',[row.reservation_id]);
            if (denied.rowCount) {
              // Explicit host rejection before prompt dispatch means no model call took place.
              // Preserve any separately accounted child/supplemental work, release unused funds.
              actualCostMicros = supplemental;
              costSource = 'local-estimate';
              additionalPaidMicros = row.billing_mode === 'api' ? supplemental : 0;
            }
          }
        }
        if (!input.useModelCalls && input.costSource && row.status === 'settled') {
          const {rowCount} = await client.query('SELECT 1 FROM model_call_costs WHERE reservation_id = $1 LIMIT 1', [row.reservation_id]);
          if (rowCount) throw new BudgetInputError('Native model calls require per-call reconciliation');
        }
        const release = Math.max(0, reserved - actualCostMicros);
        if (row.status === 'settled') {
          // Only strictly stronger evidence may replace the initial charge. An equal-rank duplicate
          // is a no-op even when its amount conflicts; do not make retries extra charges.
          if (costSource && row.cost_source && row.cost_source !== 'legacy'
            && (improvedCall || modelCostEvidenceRanks[costSource] > modelCostEvidenceRanks[row.cost_source]
              || (input.recomputeModelCalls && modelCostEvidenceRanks[costSource] >= modelCostEvidenceRanks[row.cost_source]
                && (actualCostMicros !== numberValue(row.actual_cost_micros) || additionalPaidMicros !== numberValue(row.additional_paid_micros))))) {
            const previous = numberValue(row.actual_cost_micros);
            const delta = actualCostMicros - previous;
            const previousPaid = row.additional_paid_micros == null ? (row.billing_mode === 'api' ? previous : 0) : numberValue(row.additional_paid_micros);
            if (!input.useModelCalls && previousPaid !== 0 && previousPaid !== previous) {
              throw new BudgetInputError('Mixed-mode reservation requires per-call reconciliation');
            }
            if (!input.useModelCalls && previousPaid === previous && previous > 0) additionalPaidMicros = actualCostMicros;
            const apiDelta = additionalPaidMicros - previousPaid;
            const subscriptionDelta = delta - apiDelta;
            for (const accountRow of chain) {
              const historical = accountRow.scope !== 'task' && row.settled_period !== accountRow.current_period;
              const target = historical ? 'budget_period_usage_snapshots' : 'budget_accounts';
              const reconciled = await client.query(
                `UPDATE ${target} SET spent_micros = spent_micros + $2,
                   subscription_spent_micros = subscription_spent_micros + $3,
                   api_spent_micros = api_spent_micros + $4,
                   peak_committed_micros = GREATEST(peak_committed_micros, reserved_micros + spent_micros + $2)
                 WHERE account_id = $1${historical ? ' AND period_month = $5' : ''}`,
                [accountRow.account_id, delta, subscriptionDelta, apiDelta, ...(historical ? [row.settled_period] : [])],
              );
              if (reconciled.rowCount !== 1) throw new BudgetInputError('Missing original budget period for reconciliation');
            }
            const corrected = await client.query<ReservationRow>(
              `UPDATE step_budget_reservations SET actual_cost_micros = $2, cost_source = $3,
                 input_tokens = $4, output_tokens = $5, additional_paid_micros = $6 WHERE reservation_id = $1 RETURNING *`,
              [row.reservation_id, actualCostMicros, costSource, inputTokens ?? null, outputTokens ?? null, additionalPaidMicros],
            );
            await insertEvent(client, {
              accountId: taskAccount, reservationId: row.reservation_id, jiraKey: row.jira_key, run: row.run,
              stepNumber: row.step_number, type: 'reconciliation', amountMicros: Math.abs(delta),
              detail: { deltaMicros: delta, previousCostMicros: previous, actualCostMicros, costSource, previousSource: row.cost_source, ...(input.evidenceActor && {actor: input.evidenceActor}), ...(input.callEvidence && {callId: input.callEvidence.callId}) },
            });
            return { status: 'reconciled', duplicate: false, reservation: reservation(corrected.rows[0]),
              actualCostMicros, releasedCostMicros: release };
          }
          return {
            status: 'duplicate', duplicate: true, reservation: reservation(row),
            actualCostMicros: numberValue(row.actual_cost_micros), releasedCostMicros: Math.max(0, reserved - numberValue(row.actual_cost_micros)),
          };
        }

        const settled = await client.query<ReservationRow>(
          `UPDATE step_budget_reservations
           SET actual_cost_micros = $5,
               status = 'settled',
               terminal_outcome = $6,
               settled_at = clock_timestamp(),
               input_tokens = COALESCE($7, input_tokens),
               output_tokens = COALESCE($8, output_tokens),
               cost_source = $9, settled_period = $10, additional_paid_micros = $11, supplemental_cost_micros = $12
           WHERE jira_key = $1 AND run = $2 AND step_number = $3 AND attempt = $4
           RETURNING *`,
          [input.run.jiraKey, input.run.run, input.stepNumber, attempt, actualCostMicros, input.terminalOutcome,
            inputTokens ?? null, outputTokens ?? null, costSource ?? 'legacy', chain[0].current_period, additionalPaidMicros, supplemental],
        );
        const subscriptionDelta = actualCostMicros - additionalPaidMicros;
        const apiDelta = additionalPaidMicros;
        for (const accountRow of chain) {
          await client.query(
            `UPDATE budget_accounts
             SET reserved_micros = GREATEST(0, reserved_micros - $2),
                 spent_micros = spent_micros + $3,
                 subscription_spent_micros = subscription_spent_micros + $4,
                 api_spent_micros = api_spent_micros + $5,
                 peak_committed_micros = GREATEST(peak_committed_micros, GREATEST(0, reserved_micros - $2) + spent_micros + $3)
             WHERE account_id = $1`,
            [accountRow.account_id, reserved, actualCostMicros, subscriptionDelta, apiDelta],
          );
        }
        const current = reservation(settled.rows[0]);
        await insertEvent(client, {
          accountId: taskAccount, reservationId: current.reservationId, jiraKey: input.run.jiraKey,
          run: input.run.run, stepNumber: input.stepNumber, type: 'settlement', amountMicros: actualCostMicros,
          detail: { step: input.step, terminalOutcome: input.terminalOutcome, billingMode: current.billingMode,
            estimatedCostMicros: estimate, reservedCostMicros: reserved, releasedCostMicros: release, costSource: costSource ?? 'legacy', additionalPaidMicros, mixedModelBilling, supplementalCostMicros: supplemental, ...(input.evidenceActor && {actor: input.evidenceActor}) },
        });
        if (release > 0) {
          await insertEvent(client, {
            accountId: taskAccount, reservationId: current.reservationId, jiraKey: input.run.jiraKey,
            run: input.run.run, stepNumber: input.stepNumber, type: 'release', amountMicros: release,
            detail: { step: input.step, terminalOutcome: input.terminalOutcome, billingMode: current.billingMode },
          });
        }
        return {
          status: 'settled', duplicate: false, reservation: current,
          actualCostMicros, releasedCostMicros: release,
        };
      });
      if (!result.duplicate && result.status === 'settled') emitTelemetry('lead.budget.settlement', {
        stepNumber: input.stepNumber, step: input.step, costMicros: result.actualCostMicros,
        inputTokens: result.reservation.inputTokens, outputTokens: result.reservation.outputTokens,
        outcome: input.terminalOutcome === 'failed' ? 'failure' : 'success',
      }, currentTelemetry(), JSON.stringify([input.run.jiraKey, input.run.run, result.reservation.reservationId, 'settlement']));
      return result;
    },

    async recordTaskBudgetDecision(input: {
      jiraKey: string;
      run?: number;
      stepNumber?: number;
      actor: string;
      action: 'approve-increase' | 'refuse-increase';
      increaseMicros: number;
      reason?: string;
      decisionId?: string;
      decidedAt?: string;
      budget?: SimulationBudget;
    }): Promise<{ decisionId: string; duplicate: boolean }> {
      const increaseMicros = micros(input.increaseMicros, 'increaseMicros', true);
      if (!input.actor.trim()) throw new BudgetInputError('A budget decision requires an actor');
      return transact(pool, async (client) => {
        const projectKey = projectKeyFromJiraKey(input.jiraKey);
        const policy = (await readAppsPolicies(client, [projectKey])).get(projectKey)!;
        const expected = await ensureHierarchy(client, input.budget, input.jiraKey);
        const chain = await lockChain(client, expected);
        const decisionId = input.decisionId ?? randomUUID();
        const existing = await client.query('SELECT 1 FROM task_budget_decisions WHERE decision_id = $1', [decisionId]);
        if (existing.rows.length) return { decisionId, duplicate: true };
        if (input.action === 'approve-increase') {
          const taskLimit = numberValue(chain[2].ceiling_micros) + await approvedIncrease(client, chain[2].account_id) + increaseMicros;
          if (chain.slice(0, 2).some(parent => taskLimit > numberValue(parent.ceiling_micros))
            || (policy.taskBudgetMicros.value !== null && taskLimit > policy.taskBudgetMicros.value)
            || (policy.monthlyBudgetMicros.value !== null && taskLimit > policy.monthlyBudgetMicros.value)) {
            throw new BudgetInputError('Task-only increase would exceed a parent budget ceiling');
          }
        }
        const inserted = await client.query(
          `INSERT INTO task_budget_decisions
             (decision_id, task_account_id, jira_key, run, step_number, actor, action, increase_micros, reason, decided_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10::timestamptz, clock_timestamp()))
           ON CONFLICT (decision_id) DO NOTHING RETURNING decision_id`,
          [decisionId, taskAccountId(input.jiraKey), input.jiraKey, input.run ?? null, input.stepNumber ?? null,
            input.actor, input.action, increaseMicros, input.reason?.trim() || null, input.decidedAt ?? null],
        );
        const duplicate = !inserted.rows[0];
        if (!duplicate) {
          await insertEvent(client, {
            accountId: taskAccountId(input.jiraKey), jiraKey: input.jiraKey, run: input.run ?? null,
            stepNumber: input.stepNumber ?? null,
            type: input.action === 'approve-increase' ? 'increase-approved' : 'increase-refused',
            amountMicros: increaseMicros,
            detail: { actor: input.actor, decisionId, ...(input.reason?.trim() && { reason: input.reason.trim() }) },
          });
        }
        return { decisionId, duplicate };
      });
    },

    async readTaskBudget(jiraKey: string): Promise<TaskBudgetSnapshot | null> {
      const accountIdValue = taskAccountId(jiraKey);
      const { rows: accountRows } = await pool.query<AccountRow>(
        accountChainSql,
        [accountIdValue],
      );
      const taskRow = accountRows.find((row) => row.scope === 'task');
      if (!taskRow) return null;
      const increase = await approvedIncrease(pool, accountIdValue);
      const balances = accountRows.map((row) => account(row, row.scope === 'task' ? increase : 0));
      const task = balances.find((row) => row.scope === 'task');
      if (!task) return null;
      const parents = balances.filter((row) => row.scope !== 'task');
      const [reservationRows, decisionRows, warningRows] = await Promise.all([
        pool.query<ReservationRow>(
          `SELECT * FROM step_budget_reservations WHERE jira_key = $1 ORDER BY run, step_number, attempt`,
          [jiraKey],
        ),
        pool.query<{
          decision_id: string; actor: string; action: 'approve-increase' | 'refuse-increase';
          increase_micros: string | number; reason: string | null; run: number | null;
          step_number: number | null; decided_at: Date;
        }>(
          `SELECT decision_id, actor, action, increase_micros, reason, run, step_number, decided_at
           FROM task_budget_decisions WHERE jira_key = $1 ORDER BY decided_at, decision_id`,
          [jiraKey],
        ),
        pool.query<{
          account_id: string; run: number | null; step_number: number | null; occurred_at: Date;
          detail: { step?: string; scope: Scope; committedMicros: number; effectiveCeilingMicros: number };
        }>(
          `SELECT account_id, run, step_number, detail, occurred_at FROM budget_events
           WHERE jira_key = $1 AND event_type = 'warning' ORDER BY occurred_at, event_id`,
          [jiraKey],
        ),
      ]);
      const modelCalls = await pool.query<{
        call_id: string; reservation_id: string; role: string; activity_step_number: number; model: string | null; adapter: string | null;
        cost_source: ModelCostSource; cost_micros: string; billing_mode: BudgetBillingMode;
        input_tokens: string | null; output_tokens: string | null; duration_ms: string | null;
      }>(`SELECT call.call_id, call.reservation_id, call.role, call.activity_step_number, call.model, call.adapter, call.cost_source,
          call.cost_micros, call.billing_mode, call.input_tokens, call.output_tokens, call.duration_ms
         FROM model_call_costs call JOIN step_budget_reservations reservation USING (reservation_id)
         WHERE reservation.jira_key = $1 ORDER BY call.started_at, call.call_id`, [jiraKey]);
      return {
        jiraKey,
        task,
        parents,
        reservations: reservationRows.rows.map(reservation),
        modelCalls: modelCalls.rows.map(call => ({callId: call.call_id, reservationId: call.reservation_id, role: call.role, activityStepNumber: call.activity_step_number,
          model: call.model, adapter: call.adapter, costSource: call.cost_source, costMicros: numberValue(call.cost_micros),
          billingMode: call.billing_mode, inputTokens: call.input_tokens === null ? null : numberValue(call.input_tokens),
          outputTokens: call.output_tokens === null ? null : numberValue(call.output_tokens),
          durationMs: call.duration_ms === null ? null : numberValue(call.duration_ms)})),
        decisions: decisionRows.rows.map((row) => ({
          decisionId: row.decision_id,
          actor: row.actor,
          action: row.action,
          increaseMicros: numberValue(row.increase_micros),
          reason: row.reason,
          run: row.run,
          stepNumber: row.step_number,
          decidedAt: row.decided_at.toISOString(),
        })),
        warnings: warningRows.rows.map((row) => ({
          scope: row.detail.scope,
          accountId: row.account_id,
          committedMicros: row.detail.committedMicros,
          effectiveCeilingMicros: row.detail.effectiveCeilingMicros,
          run: row.run,
          stepNumber: row.step_number,
          step: row.detail.step ?? null,
          occurredAt: row.occurred_at.toISOString(),
        })),
      };
    },
  };
}
