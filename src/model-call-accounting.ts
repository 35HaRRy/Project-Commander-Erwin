import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { activityInfo } from '@temporalio/activity';
import type { Pool } from 'pg';
import type { RunIdentity, TokenPrice, TokenUsage } from './contracts';
import { resolveModelCost } from './model-cost';

interface ModelScope {
  pool: Pool;
  run: RunIdentity;
  stepNumber: number;
  activityId: string;
}
const scopes = new AsyncLocalStorage<ModelScope>();
const modelActivities = new Set(['produceTaskPlan', 'implementNativeChange', 'writeAcceptanceTests', 'verifyNativeChange', 'reviewNativeChange']);

export function withModelCallAccounting<T extends Record<string, unknown>>(activities: T, pool: Pool): T {
  return Object.fromEntries(Object.entries(activities).map(([name, fn]) => {
    if (!modelActivities.has(name) || typeof fn !== 'function') return [name, fn];
    return [name, async (...args: unknown[]) => {
      const run = args[0] as RunIdentity;
      const stepNumber = args[1] as number;
      const activityId = activityInfo().activityId;
      return scopes.run({ pool, run, stepNumber, activityId }, () => Reflect.apply(fn, activities, args));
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
  const { pool, run, stepNumber, activityId } = scope;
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
    `INSERT INTO model_call_costs (call_id, reservation_id, execution_id, activity_id, role, billing_mode, adapter, model, input_rate, output_rate)
       SELECT $1, reservation_id, $2, $3, $4, COALESCE($8, billing_mode), $9, $10, $11, $12 FROM step_budget_reservations
       WHERE jira_key = $5 AND run = $6 AND step_number = $7 AND status = 'reserved'
       ORDER BY attempt DESC LIMIT 1
       RETURNING reservation_id`,
    [callId, run.executionId, activityId, role, run.jiraKey, run.run, stepNumber, billingMode ?? null, adapter ?? null, model ?? null, price?.inputMicrosPerMillionTokens ?? null, price?.outputMicrosPerMillionTokens ?? null],
  );
  // Historic runs before budgeted execution have no reservation.
  if (!rows[0]) return;
  return async (result: unknown, localEstimate?: TokenUsage) => {
    const evidence = resolveModelCost({ reservationMicros: 0, usage: terminalTokenUsage(result), localEstimate, price });
    await pool.query(
      `UPDATE model_call_costs SET cost_source = $2, cost_micros = $3, input_tokens = $4,
         output_tokens = $5, duration_ms = $6, finished_at = clock_timestamp()
       WHERE call_id = $1 AND finished_at IS NULL`,
      [callId, evidence.source, evidence.costMicros, evidence.usage?.inputTokens ?? null,
        evidence.usage?.outputTokens ?? null, Date.now() - startedAt],
    );
  };
}
