import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { resolveModelCost, type ModelCostSource } from './model-cost';
import { BudgetInputError, simulationPrice } from './budget';
import { pgBudgetStore, type ReserveStepResult, type SettleStepResult } from './budget-store';
import type { SimulationBudget, Step, TokenPrice, TokenUsage } from './contracts';
import {
  bufferReserveMicros,
  chargeApiEquivalentUsage,
  currentUtcPeriodMonth,
  DEFAULT_SHARED_BUFFER_PERCENT,
  isBufferReached,
  isWarningReached,
  newWorkLimitMicros,
  validateBillingMode,
  validateBufferPercent,
  validatePeriodMonth,
  type BudgetBillingMode,
} from './shared-budget';

interface AccountRow {
  account_id: string;
  scope: 'global' | 'project' | 'task';
  parent_account_id: string | null;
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

interface ResetRow {
  reset_id: string;
  global_account_id: string;
  closed_period: string;
  next_period: string;
  trigger: string;
  actor: string;
  accounts_reset: number;
  preserved_reserved_micros: string | number;
  reset_at: Date;
}

interface SnapshotRow {
  snapshot_id: string | number;
  reset_id: string;
  account_id: string;
  scope: 'global' | 'project' | 'task';
  period_month: string;
  initial_ceiling_micros: string | number;
  ceiling_micros: string | number;
  buffer_percent: number;
  spent_micros: string | number;
  subscription_spent_micros: string | number;
  api_spent_micros: string | number;
  reserved_micros: string | number;
  peak_committed_micros: string | number;
  warning_count: number;
  block_count: number;
  recorded_at: Date;
}

export interface SharedBudgetAccountSummary {
  accountId: string;
  scope: 'global' | 'project' | 'task';
  parentAccountId: string | null;
  initialCeilingMicros: number;
  ceilingMicros: number;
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
  exhausted: boolean;
  newTasksAllowed: boolean;
}

export interface MonthlyBudgetResetRecord {
  resetId: string;
  globalAccountId: string;
  closedPeriod: string;
  nextPeriod: string;
  trigger: string;
  actor: string;
  accountsReset: number;
  preservedReservedMicros: number;
  resetAt: string;
}

export interface PeriodUsageSnapshot {
  snapshotId: number;
  resetId: string;
  accountId: string;
  scope: 'global' | 'project' | 'task';
  periodMonth: string;
  initialCeilingMicros: number;
  ceilingMicros: number;
  bufferPercent: number;
  spentMicros: number;
  subscriptionSpentMicros: number;
  apiSpentMicros: number;
  reservedMicros: number;
  peakCommittedMicros: number;
  warningCount: number;
  blockCount: number;
  recordedAt: string;
}

export interface SharedBudgetOverview {
  global: SharedBudgetAccountSummary;
  projects: SharedBudgetAccountSummary[];
  resets: MonthlyBudgetResetRecord[];
  tuningSnapshots: PeriodUsageSnapshot[];
}

export interface MonthlyResetResult {
  status: 'reset' | 'duplicate';
  duplicate: boolean;
  reset: MonthlyBudgetResetRecord;
  snapshots: PeriodUsageSnapshot[];
}

const accountColumns = `account_id, scope, parent_account_id, initial_ceiling_micros, ceiling_micros,
  buffer_percent, step_ceiling_micros, current_period, reserved_micros, spent_micros,
  subscription_spent_micros, api_spent_micros, peak_committed_micros, last_reset_at`;

const accountIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,127}$/;

function num(value: string | number | null): number {
  return Number(value ?? 0);
}

function validateAccountId(value: string, name: string): string {
  if (!accountIdPattern.test(value)) throw new BudgetInputError(`${name} has an invalid budget account ID`);
  return value;
}

function validateMicros(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000_000_000_000) {
    throw new BudgetInputError(`${name} must be a safe non-negative integer micro-USD amount`);
  }
  return value;
}

function summarizeAccount(row: AccountRow, globalBlockedForNewTasks = false): SharedBudgetAccountSummary {
  const initialCeilingMicros = num(row.initial_ceiling_micros);
  const ceilingMicros = num(row.ceiling_micros);
  const bufferPercent = Number(row.buffer_percent ?? 0);
  const reserve = bufferReserveMicros(ceilingMicros, bufferPercent);
  const newWorkLimit = newWorkLimitMicros(ceilingMicros, bufferPercent);
  const reservedMicros = num(row.reserved_micros);
  const spentMicros = num(row.spent_micros);
  const committedMicros = reservedMicros + spentMicros;
  const warning = isWarningReached(committedMicros, ceilingMicros);
  const bufferReached = bufferPercent > 0 && committedMicros >= newWorkLimit;
  const exhausted = ceilingMicros === 0 || committedMicros >= ceilingMicros;
  const selfAllowsNewTasks = !exhausted && !bufferReached;
  return {
    accountId: row.account_id,
    scope: row.scope,
    parentAccountId: row.parent_account_id,
    initialCeilingMicros,
    ceilingMicros,
    bufferPercent,
    bufferReserveMicros: reserve,
    newWorkLimitMicros: newWorkLimit,
    stepCeilingMicros: row.step_ceiling_micros === null ? null : num(row.step_ceiling_micros),
    currentPeriod: row.current_period,
    reservedMicros,
    spentMicros,
    subscriptionSpentMicros: num(row.subscription_spent_micros),
    apiSpentMicros: num(row.api_spent_micros),
    committedMicros,
    availableMicros: Math.max(0, ceilingMicros - committedMicros),
    peakCommittedMicros: num(row.peak_committed_micros),
    lastResetAt: row.last_reset_at?.toISOString() ?? null,
    warning,
    bufferReached: isBufferReached(committedMicros, ceilingMicros, bufferPercent) || bufferReached,
    exhausted,
    newTasksAllowed: row.scope === 'global' ? selfAllowsNewTasks : (!globalBlockedForNewTasks && selfAllowsNewTasks),
  };
}

function mapReset(row: ResetRow): MonthlyBudgetResetRecord {
  return {
    resetId: row.reset_id,
    globalAccountId: row.global_account_id,
    closedPeriod: row.closed_period,
    nextPeriod: row.next_period,
    trigger: row.trigger,
    actor: row.actor,
    accountsReset: row.accounts_reset,
    preservedReservedMicros: num(row.preserved_reserved_micros),
    resetAt: row.reset_at.toISOString(),
  };
}

function mapSnapshot(row: SnapshotRow): PeriodUsageSnapshot {
  return {
    snapshotId: num(row.snapshot_id),
    resetId: row.reset_id,
    accountId: row.account_id,
    scope: row.scope,
    periodMonth: row.period_month,
    initialCeilingMicros: num(row.initial_ceiling_micros),
    ceilingMicros: num(row.ceiling_micros),
    bufferPercent: Number(row.buffer_percent),
    spentMicros: num(row.spent_micros),
    subscriptionSpentMicros: num(row.subscription_spent_micros),
    apiSpentMicros: num(row.api_spent_micros),
    reservedMicros: num(row.reserved_micros),
    peakCommittedMicros: num(row.peak_committed_micros),
    warningCount: Number(row.warning_count),
    blockCount: Number(row.block_count),
    recordedAt: row.recorded_at.toISOString(),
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

export function pgSharedBudgetStore(pool: Pool) {
  const baseStore = pgBudgetStore(pool);

  return {
    async configureAccount(input: {
      accountId: string;
      scope: 'global' | 'project';
      parentAccountId?: string | null;
      ceilingMicros: number;
      bufferPercent?: number;
      stepCeilingMicros?: number | null;
      currentPeriod?: string;
      actor?: string;
    }): Promise<SharedBudgetAccountSummary> {
      const accountIdValue = validateAccountId(input.accountId, 'accountId');
      const ceilingMicros = validateMicros(input.ceilingMicros, 'ceilingMicros');
      const bufferPercent = validateBufferPercent(input.bufferPercent ?? DEFAULT_SHARED_BUFFER_PERCENT);
      const stepCeilingMicros = input.stepCeilingMicros === undefined || input.stepCeilingMicros === null
        ? null
        : validateMicros(input.stepCeilingMicros, 'stepCeilingMicros');
      const currentPeriod = input.currentPeriod ? validatePeriodMonth(input.currentPeriod) : currentUtcPeriodMonth();
      const parentAccountId = input.scope === 'global'
        ? null
        : validateAccountId(input.parentAccountId ?? '', 'parentAccountId');
      const actor = input.actor?.trim() || 'operator';

      if (input.scope === 'global' && input.parentAccountId) {
        throw new BudgetInputError('Global budget accounts cannot have a parentAccountId');
      }

      return transact(pool, async (client) => {
        if (parentAccountId) {
          const parent = await client.query<AccountRow>(
            `SELECT ${accountColumns} FROM budget_accounts WHERE account_id = $1 FOR UPDATE`,
            [parentAccountId],
          );
          if (!parent.rows[0] || parent.rows[0].scope !== 'global') {
            throw new BudgetInputError(`Global parent account not found: ${parentAccountId}`);
          }
        }
        const existing = await client.query<AccountRow>(
          `SELECT ${accountColumns} FROM budget_accounts WHERE account_id = $1 FOR UPDATE`,
          [accountIdValue],
        );
        let row: AccountRow;
        if (!existing.rows[0]) {
          const inserted = await client.query<AccountRow>(
            `INSERT INTO budget_accounts
               (account_id, scope, parent_account_id, initial_ceiling_micros, ceiling_micros,
                buffer_percent, step_ceiling_micros, current_period)
             VALUES ($1, $2, $3, $4, $4, $5, $6, $7)
             RETURNING ${accountColumns}`,
            [accountIdValue, input.scope, parentAccountId, ceilingMicros, bufferPercent, stepCeilingMicros, currentPeriod],
          );
          row = inserted.rows[0];
        } else {
          if (existing.rows[0].scope !== input.scope || existing.rows[0].parent_account_id !== parentAccountId) {
            throw new BudgetInputError(`Budget account ${accountIdValue} already exists with a different scope or parent`);
          }
          const updated = await client.query<AccountRow>(
            `UPDATE budget_accounts
             SET ceiling_micros = $2,
                 buffer_percent = $3,
                 step_ceiling_micros = $4
             WHERE account_id = $1
             RETURNING ${accountColumns}`,
            [accountIdValue, ceilingMicros, bufferPercent, stepCeilingMicros],
          );
          row = updated.rows[0];
        }
        await client.query(
          `INSERT INTO budget_events (account_id, event_type, amount_micros, detail)
           VALUES ($1, 'account-configured', $2, $3::jsonb)`,
          [accountIdValue, ceilingMicros, JSON.stringify({
            scope: input.scope,
            parentAccountId,
            initialCeilingMicros: num(row.initial_ceiling_micros),
            ceilingMicros,
            bufferPercent,
            stepCeilingMicros,
            currentPeriod: row.current_period,
            actor,
          })],
        );
        return summarizeAccount(row);
      });
    },

    async reserveStep(input: {
      jiraKey: string;
      run: number;
      stepNumber: number;
      step: Step;
      globalAccountId: string;
      projectAccountId: string;
      taskCeilingMicros?: number;
      stepCeilingMicros?: number;
      billingMode?: BudgetBillingMode;
      provider?: string;
      model?: string;
      estimatedCostMicros?: number;
      usage?: TokenUsage;
      price?: TokenPrice;
    }): Promise<ReserveStepResult> {
      const billingMode = validateBillingMode(input.billingMode);
      const effectivePrice = input.price ?? simulationPrice;
      const charge = input.usage
        ? chargeApiEquivalentUsage({
            billingMode,
            usage: input.usage,
            price: effectivePrice,
            provider: input.provider,
            model: input.model,
          })
        : null;
      const estimatedCostMicros = charge
        ? charge.costMicros
        : validateMicros(input.estimatedCostMicros ?? -1, 'estimatedCostMicros');
      const budget: SimulationBudget = {
        globalAccountId: input.globalAccountId,
        projectAccountId: input.projectAccountId,
        ...(input.taskCeilingMicros !== undefined ? { taskCeilingMicros: input.taskCeilingMicros } : {}),
        ...(input.stepCeilingMicros !== undefined ? { stepCeilingMicros: input.stepCeilingMicros } : {}),
        billingMode,
      };
      return baseStore.reserveStep({
        run: {
          jiraKey: input.jiraKey,
          run: input.run,
          workflowId: `lead/${input.jiraKey}/${input.run}`,
          executionId: randomUUID(),
        },
        stepNumber: input.stepNumber,
        step: input.step,
        estimatedCostMicros,
        reservedCostMicros: estimatedCostMicros,
        billingMode,
        provider: input.provider,
        model: input.model,
        inputTokens: charge?.inputTokens,
        outputTokens: charge?.outputTokens,
        inputPriceMicrosPerMillionTokens: input.price ? effectivePrice.inputMicrosPerMillionTokens : undefined,
        outputPriceMicrosPerMillionTokens: input.price ? effectivePrice.outputMicrosPerMillionTokens : undefined,
        stepCeilingMicros: input.stepCeilingMicros,
        budget,
      });
    },

    async settleReservation(input: {
      reservationId: string;
      evidenceSource?: ModelCostSource;
      evidenceActor?: string;
      actualCostMicros?: number;
      usage?: TokenUsage;
      price?: TokenPrice;
      terminalOutcome?: 'succeeded' | 'failed';
    }): Promise<SettleStepResult | null> {
      const found = await pool.query<{
        jira_key: string;
        run: number;
        step_number: number;
        attempt: number;
        step: Step;
        billing_mode: BudgetBillingMode;
        reserved_cost_micros: string | number;
        input_price_micros_per_million: string | number | null;
        output_price_micros_per_million: string | number | null;
      }>(
        `SELECT jira_key, run, step_number, attempt, step, billing_mode, reserved_cost_micros,
                input_price_micros_per_million, output_price_micros_per_million
         FROM step_budget_reservations WHERE reservation_id = $1`,
        [input.reservationId],
      );
      const row = found.rows[0];
      if (!row) return null;
      const storedPrice: TokenPrice | undefined =
        row.input_price_micros_per_million !== null && row.output_price_micros_per_million !== null
          ? {
              inputMicrosPerMillionTokens: num(row.input_price_micros_per_million),
              outputMicrosPerMillionTokens: num(row.output_price_micros_per_million),
            }
          : undefined;
      const charge = input.usage
        ? chargeApiEquivalentUsage({
            billingMode: row.billing_mode,
            usage: input.usage,
            price: input.price ?? storedPrice ?? simulationPrice,
          })
        : null;
      const explicitEvidence = input.evidenceSource === undefined ? undefined : resolveModelCost({
        reservationMicros: num(row.reserved_cost_micros),
        verifiedCostMicros: input.evidenceSource === 'provider-cost'
          ? validateMicros(input.actualCostMicros ?? -1, 'actualCostMicros') : undefined,
        usage: input.evidenceSource === 'actual-tokens' || input.evidenceSource === 'provider-cost' ? input.usage : undefined,
        localEstimate: input.evidenceSource === 'local-estimate' ? input.usage : undefined,
        price: storedPrice ?? input.price,
      });
      if (explicitEvidence && explicitEvidence.source !== input.evidenceSource) {
        throw new BudgetInputError('The declared evidence source requires its corresponding usage and applicable price');
      }
      const actualCostMicros = explicitEvidence?.costMicros ?? (charge
        ? charge.costMicros
        : validateMicros(input.actualCostMicros ?? -1, 'actualCostMicros'));
      return baseStore.settleStep({
        run: {
          jiraKey: row.jira_key,
          run: row.run,
          workflowId: `lead/${row.jira_key}/${row.run}`,
          executionId: randomUUID(),
        },
        stepNumber: row.step_number,
        attempt: row.attempt,
        step: row.step,
        actualCostMicros, costSource: explicitEvidence?.source, evidenceActor: input.evidenceActor,
        terminalOutcome: input.terminalOutcome ?? 'succeeded',
        inputTokens: explicitEvidence ? explicitEvidence.usage?.inputTokens : charge?.inputTokens,
        outputTokens: explicitEvidence ? explicitEvidence.usage?.outputTokens : charge?.outputTokens,
      });
    },

    async reconcileModelCall(input: {
      reservationId: string;
      callId: string;
      evidenceSource: 'provider-cost' | 'actual-tokens' | 'local-estimate';
      evidenceActor?: string;
      actualCostMicros?: number;
      usage?: TokenUsage;
    }): Promise<SettleStepResult | null> {
      const found = await pool.query<{
        jira_key: string; run: number; step_number: number; attempt: number; step: Step;
        input_rate: string | null; output_rate: string | null; terminal_outcome: 'succeeded' | 'failed';
      }>(`SELECT reservation.jira_key, reservation.run, reservation.step_number, reservation.attempt, reservation.step,
          reservation.terminal_outcome, call.input_rate, call.output_rate
         FROM model_call_costs call JOIN step_budget_reservations reservation USING (reservation_id)
         WHERE call.call_id = $1 AND reservation.reservation_id = $2 AND reservation.status = 'settled'`,
        [input.callId, input.reservationId]);
      const row = found.rows[0];
      if (!row) return null;
      const price = row.input_rate !== null && row.output_rate !== null ? {
        inputMicrosPerMillionTokens: Number(row.input_rate), outputMicrosPerMillionTokens: Number(row.output_rate),
      } : undefined;
      const evidence = resolveModelCost({reservationMicros: 0, price,
        verifiedCostMicros: input.evidenceSource === 'provider-cost' ? validateMicros(input.actualCostMicros ?? -1, 'actualCostMicros') : undefined,
        usage: input.evidenceSource !== 'local-estimate' ? input.usage : undefined,
        localEstimate: input.evidenceSource === 'local-estimate' ? input.usage : undefined,
      });
      if (evidence.source !== input.evidenceSource) throw new BudgetInputError('Evidence does not match the pinned price and source');
      return baseStore.settleStep({
        run: {jiraKey: row.jira_key, run: row.run, workflowId: `lead/${row.jira_key}/${row.run}`, executionId: randomUUID()},
        stepNumber: row.step_number, step: row.step, attempt: row.attempt, actualCostMicros: 0, terminalOutcome: row.terminal_outcome,
        useModelCalls: true, callEvidence: {callId: input.callId, evidence}, evidenceActor: input.evidenceActor,
      });
    },

    async resetMonthlyBudget(input: {
      globalAccountId: string;
      nextPeriod: string;
      trigger?: string;
      actor?: string;
    }): Promise<MonthlyResetResult> {
      const globalAccountId = validateAccountId(input.globalAccountId, 'globalAccountId');
      const targetPeriod = validatePeriodMonth(input.nextPeriod);
      const trigger = input.trigger?.trim() || 'manual';
      const actor = input.actor?.trim() || 'operator';

      return transact(pool, async (client) => {
        const globalQuery = await client.query<AccountRow>(
          `SELECT ${accountColumns} FROM budget_accounts WHERE account_id = $1 FOR UPDATE`,
          [globalAccountId],
        );
        const globalRow = globalQuery.rows[0];
        if (!globalRow || globalRow.scope !== 'global') {
          throw new BudgetInputError(`Global budget account not found: ${globalAccountId}`);
        }
        const closedPeriod = globalRow.current_period;

        const existingReset = await client.query<ResetRow>(
          `SELECT * FROM budget_monthly_resets WHERE global_account_id = $1 AND next_period = $2`,
          [globalAccountId, targetPeriod],
        );
        if (existingReset.rows[0]) {
          const existingSnapshots = await client.query<SnapshotRow>(
            `SELECT * FROM budget_period_usage_snapshots WHERE reset_id = $1 ORDER BY scope, account_id`,
            [existingReset.rows[0].reset_id],
          );
          return {
            status: 'duplicate',
            duplicate: true,
            reset: mapReset(existingReset.rows[0]),
            snapshots: existingSnapshots.rows.map(mapSnapshot),
          };
        }

        if (targetPeriod <= closedPeriod) {
          throw new BudgetInputError(`nextPeriod (${targetPeriod}) must be later than current_period (${closedPeriod})`);
        }

        const projectQuery = await client.query<AccountRow>(
          `SELECT ${accountColumns} FROM budget_accounts
           WHERE parent_account_id = $1 AND scope = 'project'
           ORDER BY account_id ASC FOR UPDATE`,
          [globalAccountId],
        );
        const accounts = [globalRow, ...projectQuery.rows];
        const resetId = randomUUID();
        const preservedReservedMicros = num(globalRow.reserved_micros);

        const insertedReset = await client.query<ResetRow>(
          `INSERT INTO budget_monthly_resets
             (reset_id, global_account_id, closed_period, next_period, trigger, actor,
              accounts_reset, preserved_reserved_micros)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (global_account_id, next_period) DO NOTHING
           RETURNING *`,
          [resetId, globalAccountId, closedPeriod, targetPeriod, trigger, actor,
            accounts.length, preservedReservedMicros],
        );

        if (!insertedReset.rows[0]) {
          const raced = await client.query<ResetRow>(
            `SELECT * FROM budget_monthly_resets WHERE global_account_id = $1 AND next_period = $2`,
            [globalAccountId, targetPeriod],
          );
          const racedSnapshots = await client.query<SnapshotRow>(
            `SELECT * FROM budget_period_usage_snapshots WHERE reset_id = $1 ORDER BY scope, account_id`,
            [raced.rows[0].reset_id],
          );
          return {
            status: 'duplicate',
            duplicate: true,
            reset: mapReset(raced.rows[0]),
            snapshots: racedSnapshots.rows.map(mapSnapshot),
          };
        }

        const snapshots: PeriodUsageSnapshot[] = [];
        for (const row of accounts) {
          const counts = await client.query<{ warnings: string; blocks: string }>(
            `SELECT
               COUNT(*) FILTER (WHERE event_type = 'warning') AS warnings,
               COUNT(*) FILTER (WHERE event_type IN ('parent-ceiling-blocked', 'buffer-blocked', 'step-ceiling-blocked')) AS blocks
             FROM budget_events
             WHERE account_id = $1 AND ($2::timestamptz IS NULL OR occurred_at >= $2)`,
            [row.account_id, row.last_reset_at],
          );
          const warningCount = Number(counts.rows[0]?.warnings ?? 0);
          const blockCount = Number(counts.rows[0]?.blocks ?? 0);

          const snap = await client.query<SnapshotRow>(
            `INSERT INTO budget_period_usage_snapshots
               (reset_id, account_id, scope, period_month, initial_ceiling_micros, ceiling_micros,
                buffer_percent, spent_micros, subscription_spent_micros, api_spent_micros,
                reserved_micros, peak_committed_micros, warning_count, block_count)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
             ON CONFLICT (account_id, period_month) DO NOTHING
             RETURNING *`,
            [resetId, row.account_id, row.scope, closedPeriod, num(row.initial_ceiling_micros),
              num(row.ceiling_micros), Number(row.buffer_percent), num(row.spent_micros),
              num(row.subscription_spent_micros), num(row.api_spent_micros), num(row.reserved_micros),
              num(row.peak_committed_micros), warningCount, blockCount],
          );
          if (snap.rows[0]) snapshots.push(mapSnapshot(snap.rows[0]));

          await client.query(
            `UPDATE budget_accounts
             SET spent_micros = 0,
                 subscription_spent_micros = 0,
                 api_spent_micros = 0,
                 peak_committed_micros = reserved_micros,
                 current_period = $2,
                 last_reset_at = clock_timestamp()
             WHERE account_id = $1`,
            [row.account_id, targetPeriod],
          );
          await client.query(
            `INSERT INTO budget_events (account_id, event_type, amount_micros, detail)
             VALUES ($1, 'monthly-reset', $2, $3::jsonb)`,
            [row.account_id, num(row.spent_micros), JSON.stringify({
              resetId,
              closedPeriod,
              nextPeriod: targetPeriod,
              trigger,
              actor,
              preservedReservedMicros: num(row.reserved_micros),
              initialCeilingMicros: num(row.initial_ceiling_micros),
              ceilingMicros: num(row.ceiling_micros),
            })],
          );
        }

        return {
          status: 'reset',
          duplicate: false,
          reset: mapReset(insertedReset.rows[0]),
          snapshots,
        };
      });
    },

    async readOverview(globalAccountIdInput: string): Promise<SharedBudgetOverview | null> {
      const globalAccountId = validateAccountId(globalAccountIdInput, 'globalAccountId');
      const globalQuery = await pool.query<AccountRow>(
        `SELECT ${accountColumns} FROM budget_accounts WHERE account_id = $1 AND scope = 'global'`,
        [globalAccountId],
      );
      const globalRow = globalQuery.rows[0];
      if (!globalRow) return null;

      const projectQuery = await pool.query<AccountRow>(
        `SELECT ${accountColumns} FROM budget_accounts
         WHERE parent_account_id = $1 AND scope = 'project'
         ORDER BY account_id ASC`,
        [globalAccountId],
      );
      const accountIds = [globalRow.account_id, ...projectQuery.rows.map((row) => row.account_id)];

      const [resetsQuery, snapshotsQuery] = await Promise.all([
        pool.query<ResetRow>(
          `SELECT * FROM budget_monthly_resets
           WHERE global_account_id = $1
           ORDER BY reset_at DESC, next_period DESC`,
          [globalAccountId],
        ),
        pool.query<SnapshotRow>(
          `SELECT * FROM budget_period_usage_snapshots
           WHERE account_id = ANY($1::text[])
           ORDER BY period_month DESC, scope ASC, account_id ASC`,
          [accountIds],
        ),
      ]);

      const globalSummary = summarizeAccount(globalRow);
      return {
        global: globalSummary,
        projects: projectQuery.rows.map((row) => summarizeAccount(row, !globalSummary.newTasksAllowed)),
        resets: resetsQuery.rows.map(mapReset),
        tuningSnapshots: snapshotsQuery.rows.map(mapSnapshot),
      };
    },
  };
}
