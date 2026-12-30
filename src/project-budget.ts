import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { defaultBudgetInput } from './budget.js';
import type { ProjectLifecycleSettings } from './project-lifecycle.js';
import { DEFAULT_SHARED_BUFFER_PERCENT } from './shared-budget.js';

type Budget = ProjectLifecycleSettings['budget'];

function representableMicros(usd: number) {
  const value = Math.round(usd * 1_000_000);
  if (value <= 0 || value > 1_000_000_000_000_000 || value / 1_000_000 !== usd) {
    return null;
  }
  return value;
}

export type BudgetDecision = { choice: 'keep' | 'registered'; revision: string };
type Operation = { kind: 'onboard'; previous?: Budget } | { kind: 'review'; decision?: BudgetDecision };

export async function syncProjectBudget(client: PoolClient, key: string, budget: Budget, operation: Operation) {
  const monthly = representableMicros(budget.monthlyUsd);
  const perTask = representableMicros(budget.perTaskUsd);
  const invalid = monthly === null || perTask === null;
  if (invalid && (operation.kind === 'onboard' || operation.decision)) {
    throw new Error('Project budget must be representable in positive whole micro-USD; correct registration before applying limits.');
  }
  const id = 'project:' + key;
  const defaults = defaultBudgetInput();
  const parent = defaults.globalAccountId;
  const decision = operation.kind === 'review' ? operation.decision : undefined;
  if ((operation.kind === 'onboard' && !operation.previous) || decision?.choice === 'registered') {
    await client.query(
      `INSERT INTO budget_accounts (account_id, scope, initial_ceiling_micros, ceiling_micros)
       VALUES ($1, 'global', $2, $2) ON CONFLICT DO NOTHING`,
      [parent, defaults.globalCeilingMicros],
    );
  }
  // Reservations and manual configuration take these same locks root-to-leaf.
  const global = await client.query(
    "SELECT scope, current_period FROM budget_accounts WHERE account_id = $1 FOR UPDATE", [parent],
  );
  if (global.rows[0] && global.rows[0].scope !== 'global') throw new Error('Invalid global budget account.');
  const project = await client.query(
    'SELECT scope, parent_account_id, ceiling_micros, task_default_micros FROM budget_accounts WHERE account_id = $1 FOR UPDATE',
    [id],
  );
  const current = project.rows[0];
  if (current && (current.scope !== 'project' || current.parent_account_id !== parent)) {
    throw new Error('Project budget has a different scope or parent.');
  }
  const tasks = await client.query(
    `SELECT account_id, ceiling_micros FROM budget_accounts
     WHERE parent_account_id = $1 AND scope = 'task'
     ORDER BY account_id FOR UPDATE`, [id],
  );
  const snapshot = {
    projectKey: key,
    registered: { monthlyMicros: monthly, perTaskMicros: perTask, ...(invalid ? { originalUsd: budget } : {}) },
    current: current ? {
      monthlyMicros: Number(current.ceiling_micros),
      perTaskMicros: Number(current.task_default_micros ?? defaults.taskCeilingMicros),
      legacy: current.task_default_micros === null,
    } : null,
    differingTasks: tasks.rows.filter(row => Number(row.ceiling_micros) !== perTask)
      .map(row => ({ accountId: row.account_id, ceilingMicros: Number(row.ceiling_micros) })),
  };
  const fingerprint = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  const kept = current && (await client.query(
    `SELECT 1 FROM budget_events WHERE account_id = $1 AND event_type = 'account-configured'
     AND detail->>'choice' = 'keep' AND detail->>'revision' = $2 LIMIT 1`, [id, fingerprint],
  )).rowCount;
  const revision = kept ? 'kept-' + fingerprint : fingerprint;
  const report = { ...snapshot, revision };
  if (invalid) return { ...report, status: 'invalid-registered' };
  if (snapshot.current && !snapshot.current.legacy && snapshot.current.monthlyMicros === monthly
    && snapshot.current.perTaskMicros === perTask && !snapshot.differingTasks.length) {
    return { ...report, status: 'synchronized' };
  }

  if (operation.kind === 'review') {
    if (kept && (!decision || decision.choice === 'keep')) return { ...report, status: 'kept' };
    if (!decision) return { ...report, status: 'review-required' };
    if (decision.revision !== revision) throw new Error('Stale Project budget report; review the current limits again.');
    if (decision.choice === 'keep') {
      if (!current) throw new Error('No existing Project budget to keep.');
      await client.query(
        `INSERT INTO budget_events (account_id, event_type, amount_micros, detail)
         VALUES ($1, 'account-configured', $2, $3)`,
        [id, current.ceiling_micros, decision],
      );
      return { ...report, status: 'kept' };
    }
    if (decision.choice !== 'registered') throw new Error('Invalid Project budget choice.');
  } else if (operation.previous || current) {
    const previous = operation.previous;
    if (!current || !previous || representableMicros(previous.monthlyUsd) === null
      || representableMicros(previous.perTaskUsd) === null
      || Number(current.ceiling_micros) !== representableMicros(previous.monthlyUsd)
      || Number(current.task_default_micros) !== representableMicros(previous.perTaskUsd)
      || tasks.rows.some(row => Number(row.ceiling_micros) !== representableMicros(previous.perTaskUsd))) {
      return { ...report, status: 'review-required' };
    }
  }

  if (!current) {
    await client.query(
      `INSERT INTO budget_accounts
         (account_id, scope, parent_account_id, initial_ceiling_micros, ceiling_micros,
          task_default_micros, buffer_percent, current_period)
       VALUES ($1, 'project', $2, $3, $3, $4, $5, $6)`,
      [id, parent, monthly, perTask, DEFAULT_SHARED_BUFFER_PERCENT, global.rows[0].current_period],
    );
  } else {
    await client.query(
      'UPDATE budget_accounts SET ceiling_micros = $2, task_default_micros = $3 WHERE account_id = $1',
      [id, monthly, perTask],
    );
    await client.query(
      `UPDATE budget_accounts SET ceiling_micros = $2
       WHERE parent_account_id = $1 AND scope = 'task' AND ceiling_micros <> $2`,
      [id, perTask],
    );
  }
  await client.query(
    `INSERT INTO budget_events (account_id, event_type, amount_micros, detail)
     VALUES ($1, 'account-configured', $2, $3)`,
    [id, monthly, { source: operation.kind, ...decision, taskDefaultMicros: perTask }],
  );
  return { ...report, status: 'applied' };
}
