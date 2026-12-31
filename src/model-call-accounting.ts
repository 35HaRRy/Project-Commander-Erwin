import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { activityInfo } from '@temporalio/activity';
import type { Pool } from 'pg';
import { pgBudgetStore } from './budget-store';
import type { RunIdentity, Step, TokenPrice, TokenUsage } from './contracts';
import { resolveModelCost } from './model-cost';

interface ModelScope {
  pool: Pool;
  run: RunIdentity;
  stepNumber: number;
  activityStepNumber: number;
  activityId: string;
  reservationId: string | null;
}
const scopes = new AsyncLocalStorage<ModelScope>();
const modelActivities = new Set(['produceTaskPlan', 'implementNativeChange', 'writeAcceptanceTests', 'verifyNativeChange', 'reviewNativeChange',
  'correctHumanRejectedNativeChange', 'correctMergeQueueConflict']);

export function withModelCallAccounting<T extends Record<string, unknown>>(activities: T, pool: Pool,
  readInfo: () => Pick<ReturnType<typeof activityInfo>, 'activityId'> = activityInfo): T {
  return Object.fromEntries(Object.entries(activities).map(([name, fn]) => {
    if (!modelActivities.has(name) || typeof fn !== 'function') return [name, fn];
    return [name, async (...args: unknown[]) => {
      const run = args[0] as RunIdentity;
      const activityStepNumber = name === 'correctMergeQueueConflict' ? 9 : args[1] as number;
      const activityId = readInfo().activityId;
      // Verification/review refreshes after human or merge corrections keep their original
      // evidence step number but incur cost under the one still-active enclosing reservation.
      const reservations = await pool.query<{reservation_id: string; step_number: number; status: 'reserved' | 'settled'}>(
        `SELECT reservation_id, step_number, status FROM step_budget_reservations
          WHERE jira_key = $1 AND run = $2
          ORDER BY (status = 'reserved') DESC, (step_number = $3) DESC, created_at DESC, attempt DESC LIMIT 2`,
        [run.jiraKey, run.run, activityStepNumber]);
      const active = reservations.rows.filter(row => row.status === 'reserved');
      const reservation = active.find(row => row.step_number === activityStepNumber) ?? (active.length === 1 ? active[0] : undefined);
      if (active.length > 1 && !reservation) throw new Error('Multiple budget reservations make model-call accounting ambiguous');
      const bound = reservation ?? reservations.rows[0];
      return scopes.run({ pool, run, stepNumber: bound?.step_number ?? activityStepNumber, activityStepNumber,
        activityId, reservationId: bound?.reservation_id ?? null }, () => Reflect.apply(fn, activities, args));
    }];
  })) as T;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function terminalTokenUsage(result: unknown): TokenUsage | undefined {
  const usage = object(object(result)?.usage);
  if (!usage) return;
  const { inputTokens, outputTokens } = usage;
  if (typeof inputTokens === 'number' && Number.isSafeInteger(inputTokens) && inputTokens >= 0 && inputTokens <= 1_000_000_000_000
    && typeof outputTokens === 'number' && Number.isSafeInteger(outputTokens) && outputTokens >= 0 && outputTokens <= 1_000_000_000_000) {
    return { inputTokens, outputTokens };
  }
}

/** Direct prompt result accounting. ACP usage_update samples are cumulative and are never added.
 * A durable unknown record is created before dispatch so a process crash cannot erase usage.
 */
export async function beginModelCall(role: string | undefined, adapter: string | undefined, model: string | undefined, billingMode?: 'subscription' | 'api') {
  const scope = scopes.getStore();
  if (!scope || !role || !['planner', 'implementer', 'reviewer', 'test-writer'].includes(role)) return;
  const { pool, run, stepNumber, activityStepNumber, activityId, reservationId } = scope;
  if (!reservationId) return; // Legacy, historically unbudgeted activity.
  const callId = randomUUID();
  const startedAt = Date.now();
  // Only exact, already verified model prices are accepted. Never turn a missing price into a guessed price.
  const prices = await pool.query<{ input_rate: string, output_rate: string }>(
    `SELECT input_price_micro_usd_per_million AS input_rate, output_price_micro_usd_per_million AS output_rate
       FROM provider_routing_models WHERE adapter = $1 AND model = $2 AND pricing_verified
       AND pricing_verified_at IS NOT NULL AND input_price_micro_usd_per_million IS NOT NULL
       AND output_price_micro_usd_per_million IS NOT NULL`, [adapter ?? '', model ?? ''],
  );
  const price: TokenPrice | undefined = prices.rows.length === 1 ? {
    inputMicrosPerMillionTokens: Number(prices.rows[0].input_rate),
    outputMicrosPerMillionTokens: Number(prices.rows[0].output_rate),
  } : undefined;
  const { rows } = await pool.query<{ reservation_id: string }>(
    `INSERT INTO model_call_costs (call_id, reservation_id, execution_id, activity_id, role, billing_mode, adapter, model, input_rate, output_rate, activity_step_number)
       SELECT $1, reservation_id, $2, $3, $4, COALESCE($6, billing_mode), $7, $8, $9, $10, $11 FROM step_budget_reservations
       WHERE reservation_id = $5 AND status = 'reserved'
       RETURNING reservation_id`,
    [callId, run.executionId, activityId, role, reservationId, billingMode ?? null, adapter ?? null, model ?? null, price?.inputMicrosPerMillionTokens ?? null, price?.outputMicrosPerMillionTokens ?? null, activityStepNumber],
  );
  if (!rows[0]) throw new Error('Model prompt cannot dispatch after its bound step reservation settled');
  return async (result: unknown, localEstimate?: TokenUsage) => {
    const evidence = resolveModelCost({ reservationMicros: 0, usage: terminalTokenUsage(result), localEstimate, price });
    const updated = await pool.query(
      `UPDATE model_call_costs SET cost_source = $2, cost_micros = $3, input_tokens = $4,
         output_tokens = $5, duration_ms = $6, finished_at = clock_timestamp()
       WHERE call_id = $1 AND finished_at IS NULL
       AND array_position(ARRAY['reservation','local-estimate','actual-tokens','provider-cost'], cost_source)
         <= array_position(ARRAY['reservation','local-estimate','actual-tokens','provider-cost'], $2::text)`,
      [callId, evidence.source, evidence.costMicros, evidence.usage?.inputTokens ?? null,
        evidence.usage?.outputTokens ?? null, Date.now() - startedAt],
    );
    if (!updated.rowCount) return;
    // A cancelled/failed activity may finish reporting after its step was settled. Take a row lock
    // to observe an in-progress settlement's committed state before deciding whether to reconcile.
    const current = await pool.query<{status: string; attempt: number; step: Step; terminal_outcome: 'succeeded' | 'failed'}>(
      'SELECT status, attempt, step, terminal_outcome FROM step_budget_reservations WHERE reservation_id = $1 FOR UPDATE',
      [reservationId],
    );
    const row = current.rows[0];
    if (row?.status === 'settled') {
      await pgBudgetStore(pool).settleStep({run, stepNumber, step: row.step, attempt: row.attempt, actualCostMicros: 0,
        terminalOutcome: row.terminal_outcome, useModelCalls: true, recomputeModelCalls: true});
    }
  };
}
