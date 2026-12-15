import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { BudgetInputError, budgetInput } from './budget';
import type { RunIdentity, SimulationBudget, Step } from './contracts';

type Scope = 'global' | 'project' | 'task';

type Queryable = {
  query<T = unknown>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
};

interface AccountRow {
  account_id: string;
  scope: Scope;
  parent_account_id: string | null;
  ceiling_micros: string | number;
  reserved_micros: string | number;
  spent_micros: string | number;
}

interface ReservationRow {
  reservation_id: string;
  jira_key: string;
  run: number;
  step_number: number;
  step: string;
  task_account_id: string;
  estimated_cost_micros: string | number;
  reserved_cost_micros: string | number;
  actual_cost_micros: string | number | null;
  status: 'reserved' | 'settled';
  terminal_outcome: 'succeeded' | 'failed' | null;
  created_at: Date;
  settled_at: Date | null;
}

export interface AccountBalance {
  accountId: string;
  scope: Scope;
  parentAccountId: string | null;
  ceilingMicros: number;
  approvedIncreaseMicros: number;
  effectiveCeilingMicros: number;
  reservedMicros: number;
  spentMicros: number;
  committedMicros: number;
  availableMicros: number;
  warning: boolean;
}

export interface BudgetReservation {
  reservationId: string;
  jiraKey: string;
  run: number;
  stepNumber: number;
  step: string;
  taskAccountId: string;
  estimatedCostMicros: number;
  reservedCostMicros: number;
  actualCostMicros: number | null;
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
      committedMicros: number;
      effectiveCeilingMicros: number;
      warnings: BudgetWarning[];
    }
  | {
      status: 'blocked';
      blockedScope: 'project' | 'global';
      accountId: string;
      committedMicros: number;
      ceilingMicros: number;
    }
  | { status: 'cancelled' };

export type SettleStepResult =
  | {
      status: 'settled';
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
  const rows = [
    {
      scope: 'global' as const,
      accountId: accountId(budget.globalAccountId, 'globalAccountId'),
      parentAccountId: null,
      ceilingMicros: micros(budget.globalCeilingMicros, 'globalCeilingMicros'),
      ceilingConfigured: input?.globalCeilingMicros !== undefined,
    },
    {
      scope: 'project' as const,
      accountId: accountId(budget.projectAccountId, 'projectAccountId'),
      parentAccountId: accountId(budget.globalAccountId, 'globalAccountId'),
      ceilingMicros: micros(budget.projectCeilingMicros, 'projectCeilingMicros'),
      ceilingConfigured: input?.projectCeilingMicros !== undefined,
    },
    {
      scope: 'task' as const,
      accountId: taskAccountId(jiraKey),
      parentAccountId: accountId(budget.projectAccountId, 'projectAccountId'),
      ceilingMicros: micros(budget.taskCeilingMicros, 'taskCeilingMicros'),
      ceilingConfigured: input?.taskCeilingMicros !== undefined,
    },
  ];
  if (new Set(rows.map((row) => row.accountId)).size !== rows.length) throw new BudgetInputError('Budget account IDs must be distinct');
  return rows;
}

function atWarningThreshold(committedMicros: number, effectiveCeilingMicros: number) {
  return BigInt(committedMicros) * 5n >= BigInt(effectiveCeilingMicros) * 4n;
}

function account(row: AccountRow, approvedIncreaseMicros = 0): AccountBalance {
  const ceilingMicros = numberValue(row.ceiling_micros);
  const approved = row.scope === 'task' ? approvedIncreaseMicros : 0;
  const effectiveCeilingMicros = ceilingMicros + approved;
  const reservedMicros = numberValue(row.reserved_micros);
  const spentMicros = numberValue(row.spent_micros);
  const committedMicros = reservedMicros + spentMicros;
  return {
    accountId: row.account_id,
    scope: row.scope,
    parentAccountId: row.parent_account_id,
    ceilingMicros,
    approvedIncreaseMicros: approved,
    effectiveCeilingMicros,
    reservedMicros,
    spentMicros,
    committedMicros,
    availableMicros: Math.max(0, effectiveCeilingMicros - committedMicros),
    warning: effectiveCeilingMicros > 0 && atWarningThreshold(committedMicros, effectiveCeilingMicros),
  };
}

function reservation(row: ReservationRow): BudgetReservation {
  return {
    reservationId: row.reservation_id,
    jiraKey: row.jira_key,
    run: row.run,
    stepNumber: row.step_number,
    step: row.step,
    taskAccountId: row.task_account_id,
    estimatedCostMicros: numberValue(row.estimated_cost_micros),
    reservedCostMicros: numberValue(row.reserved_cost_micros),
    actualCostMicros: row.actual_cost_micros === null ? null : numberValue(row.actual_cost_micros),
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
    if (index > 0 && row.parentAccountId) await lockAccount(client, row.parentAccountId);
    await client.query(
      `INSERT INTO budget_accounts (account_id, scope, parent_account_id, ceiling_micros)
       VALUES ($1, $2, $3, $4) ON CONFLICT (account_id) DO NOTHING`,
      [row.accountId, row.scope, row.parentAccountId, row.ceilingMicros],
    );
  }
  return rows;
}

async function lockAccount(client: PoolClient, accountIdValue: string): Promise<AccountRow> {
  const { rows } = await client.query<AccountRow>(
    `SELECT account_id, scope, parent_account_id, ceiling_micros, reserved_micros, spent_micros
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
      | 'increase-approved' | 'increase-refused';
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
  return balance.effectiveCeilingMicros > 0 && atWarningThreshold(committedAfter, balance.effectiveCeilingMicros)
    ? {
        scope: balance.scope,
        accountId: balance.accountId,
        committedMicros: committedAfter,
        effectiveCeilingMicros: balance.effectiveCeilingMicros,
      }
    : null;
}

const accountChainSql = `WITH RECURSIVE chain AS (
       SELECT account_id, scope, parent_account_id, ceiling_micros, reserved_micros, spent_micros, 0 AS depth
       FROM budget_accounts WHERE account_id = $1
       UNION ALL
       SELECT parent.account_id, parent.scope, parent.parent_account_id, parent.ceiling_micros,
              parent.reserved_micros, parent.spent_micros, chain.depth + 1
       FROM budget_accounts parent JOIN chain ON parent.account_id = chain.parent_account_id
     )
     SELECT account_id, scope, parent_account_id, ceiling_micros, reserved_micros, spent_micros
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
    if (current.scope !== row.scope || current.parent_account_id !== row.parentAccountId
      || (row.ceilingConfigured && numberValue(current.ceiling_micros) !== row.ceilingMicros)) {
      throw new BudgetInputError(`Budget account ${row.accountId} already exists with different scope, parent, or ceiling`);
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
      step: Step;
      estimatedCostMicros: number;
      reservedCostMicros?: number;
      budget?: SimulationBudget;
    }): Promise<ReserveStepResult> {
      const estimatedCostMicros = micros(input.estimatedCostMicros, 'estimatedCostMicros');
      const reservedCostMicros = micros(input.reservedCostMicros ?? estimatedCostMicros, 'reservedCostMicros');
      if (reservedCostMicros < estimatedCostMicros) {
        throw new BudgetInputError('reservedCostMicros must cover estimatedCostMicros');
      }
      if (!Number.isInteger(input.stepNumber) || input.stepNumber < 1 || input.stepNumber > 11) {
        throw new BudgetInputError('stepNumber must be between 1 and 11');
      }
      return transact(pool, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1), $2)', [input.run.jiraKey, input.run.run]);
        const cancellation = await client.query(
          'SELECT 1 FROM run_cancellations WHERE jira_key = $1 AND run = $2 LIMIT 1',
          [input.run.jiraKey, input.run.run],
        );
        if (cancellation.rows[0]) return { status: 'cancelled' as const };
        const expected = await ensureHierarchy(client, input.budget, input.run.jiraKey);
        const lockedRows = await lockChain(client, expected);
        const taskRow = lockedRows[2];
        const existing = await client.query<ReservationRow>(
          `SELECT * FROM step_budget_reservations WHERE jira_key = $1 AND run = $2 AND step_number = $3`,
          [input.run.jiraKey, input.run.run, input.stepNumber],
        );
        if (existing.rows[0]) {
          return {
            status: 'reserved', duplicate: true, reservation: reservation(existing.rows[0]), warning: false, warnings: [],
          };
        }
        const increase = await approvedIncrease(client, taskRow.account_id);
        const balances = lockedRows.map((row) => account(row, row.scope === 'task' ? increase : 0));
        const warnings: BudgetWarning[] = [];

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
              status: 'approval-required', requiredIncreaseMicros, committedMicros: committedAfter,
              effectiveCeilingMicros: balance.effectiveCeilingMicros, warnings,
            };
          }
          if (balance.scope !== 'task' && committedAfter > balance.effectiveCeilingMicros) {
            await insertEvent(client, {
              accountId: balance.accountId, jiraKey: input.run.jiraKey, run: input.run.run,
              stepNumber: input.stepNumber, type: 'parent-ceiling-blocked', amountMicros: reservedCostMicros,
              detail: {
                step: input.step, blockedScope: balance.scope, committedMicros: committedAfter,
                ceilingMicros: balance.effectiveCeilingMicros,
              },
            });
            return {
              status: 'blocked', blockedScope: balance.scope, accountId: balance.accountId,
              committedMicros: committedAfter, ceilingMicros: balance.effectiveCeilingMicros,
            };
          }
          const warning = warningFor(balance, committedAfter);
          if (warning) warnings.push(warning);
        }

        const reservationId = randomUUID();
        const inserted = await client.query<ReservationRow>(
          `INSERT INTO step_budget_reservations
             (reservation_id, jira_key, run, step_number, step, task_account_id, estimated_cost_micros, reserved_cost_micros)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (jira_key, run, step_number) DO NOTHING
           RETURNING *`,
          [reservationId, input.run.jiraKey, input.run.run, input.stepNumber, input.step,
            taskRow.account_id, estimatedCostMicros, reservedCostMicros],
        );

        if (!inserted.rows[0]) {
          const existing = await client.query<ReservationRow>(
            `SELECT * FROM step_budget_reservations WHERE jira_key = $1 AND run = $2 AND step_number = $3`,
            [input.run.jiraKey, input.run.run, input.stepNumber],
          );
          if (!existing.rows[0]) throw new Error('Budget reservation conflict could not be read');
          return {
            status: 'reserved', duplicate: true, reservation: reservation(existing.rows[0]), warning: false, warnings: [],
          };
        }

        for (const balance of balances) {
          await client.query(
            `UPDATE budget_accounts SET reserved_micros = reserved_micros + $2 WHERE account_id = $1`,
            [balance.accountId, reservedCostMicros],
          );
        }
        const current = reservation(inserted.rows[0]);
        await insertEvent(client, {
          accountId: taskRow.account_id, reservationId: current.reservationId, jiraKey: input.run.jiraKey,
          run: input.run.run, stepNumber: input.stepNumber, type: 'reservation', amountMicros: reservedCostMicros,
          detail: { step: input.step },
        });
        for (const warning of warnings) {
          await insertEvent(client, {
            accountId: warning.accountId, reservationId: current.reservationId, jiraKey: input.run.jiraKey,
            run: input.run.run, stepNumber: input.stepNumber, type: 'warning', amountMicros: reservedCostMicros,
            detail: { step: input.step, scope: warning.scope, committedMicros: warning.committedMicros,
              effectiveCeilingMicros: warning.effectiveCeilingMicros },
          });
        }
        return { status: 'reserved', duplicate: false, reservation: current, warning: warnings.length > 0, warnings };
      });
    },

    async settleStep(input: {
      run: RunIdentity;
      stepNumber: number;
      step: Step;
      actualCostMicros: number;
      terminalOutcome: 'succeeded' | 'failed';
    }): Promise<SettleStepResult> {
      const actualCostMicros = micros(input.actualCostMicros, 'actualCostMicros');
      return transact(pool, async (client) => {
        const taskAccount = taskAccountId(input.run.jiraKey);
        const chain = await chainForTask(client, taskAccount);
        const locked = await client.query<ReservationRow>(
          `SELECT * FROM step_budget_reservations
           WHERE jira_key = $1 AND run = $2 AND step_number = $3 FOR UPDATE`,
          [input.run.jiraKey, input.run.run, input.stepNumber],
        );
        const row = locked.rows[0];
        if (!row) throw new Error(`No budget reservation found for step ${input.stepNumber}`);
        const estimate = numberValue(row.estimated_cost_micros);
        const reserved = numberValue(row.reserved_cost_micros);
        const release = Math.max(0, reserved - actualCostMicros);
        if (row.status === 'settled') {
          return {
            status: 'duplicate', duplicate: true, reservation: reservation(row),
            actualCostMicros: numberValue(row.actual_cost_micros), releasedCostMicros: Math.max(0, reserved - numberValue(row.actual_cost_micros)),
          };
        }

        const settled = await client.query<ReservationRow>(
          `UPDATE step_budget_reservations
           SET actual_cost_micros = $4, status = 'settled', terminal_outcome = $5, settled_at = clock_timestamp()
           WHERE jira_key = $1 AND run = $2 AND step_number = $3
           RETURNING *`,
          [input.run.jiraKey, input.run.run, input.stepNumber, actualCostMicros, input.terminalOutcome],
        );
        for (const accountRow of chain) {
          await client.query(
            `UPDATE budget_accounts
             SET reserved_micros = reserved_micros - $2, spent_micros = spent_micros + $3
             WHERE account_id = $1`,
            [accountRow.account_id, reserved, actualCostMicros],
          );
        }
        const current = reservation(settled.rows[0]);
        await insertEvent(client, {
          accountId: taskAccount, reservationId: current.reservationId, jiraKey: input.run.jiraKey,
          run: input.run.run, stepNumber: input.stepNumber, type: 'settlement', amountMicros: actualCostMicros,
          detail: { step: input.step, terminalOutcome: input.terminalOutcome, estimatedCostMicros: estimate,
            reservedCostMicros: reserved, releasedCostMicros: release },
        });
        if (release > 0) {
          await insertEvent(client, {
            accountId: taskAccount, reservationId: current.reservationId, jiraKey: input.run.jiraKey,
            run: input.run.run, stepNumber: input.stepNumber, type: 'release', amountMicros: release,
            detail: { step: input.step, terminalOutcome: input.terminalOutcome },
          });
        }
        return {
          status: 'settled', duplicate: false, reservation: current,
          actualCostMicros, releasedCostMicros: release,
        };
      });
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
        const expected = await ensureHierarchy(client, input.budget, input.jiraKey);
        await lockChain(client, expected);
        const decisionId = input.decisionId ?? randomUUID();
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
          `SELECT * FROM step_budget_reservations WHERE jira_key = $1 ORDER BY run, step_number`,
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
      return {
        jiraKey,
        task,
        parents,
        reservations: reservationRows.rows.map(reservation),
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
