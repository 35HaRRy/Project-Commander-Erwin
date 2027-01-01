import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { resolveSchedulerLimits, type SchedulerConfigEntry } from './task-scheduler';
import { appsPolicyFields, parseAppsPolicy, resolveAppsPolicy, type AppsPolicy } from './apps-defaults';

type Queryable = Pick<PoolClient, 'query'> | Pick<Pool, 'query'>;
export const appsPolicyLock = "hashtext('erwin-apps-policy-v1')";

export class AppsPolicyError extends Error {
  constructor(message: string, public readonly statusCode = 400) { super(message); }
}
export interface AppsVersion {
  revision: string;
  scopeKey: string;
  policy: AppsPolicy;
  actor: string;
  restoredFrom: string | null;
  operation: 'change' | 'restore-version' | 'restore-defaults';
  createdAt: string;
}
interface VersionRow {
  revision: string;
  scope_key: string;
  policy: unknown;
  actor: string;
  restored_from: string | null;
  operation: AppsVersion['operation'];
  created_at: Date;
}
export type AppsCandidate = { policy: AppsPolicy } | { restoreVersion: string } | { restoreDefaults: true };

function canonicalPolicy(raw: unknown): AppsPolicy {
  const parsed = parseAppsPolicy(raw);
  return Object.fromEntries(appsPolicyFields.filter(key => parsed[key] !== undefined).map(key => [key, parsed[key]]));
}
function version(row: VersionRow): AppsVersion {
  return {
    revision: String(row.revision), scopeKey: row.scope_key, policy: canonicalPolicy(row.policy),
    actor: row.actor, restoredFrom: row.restored_from == null ? null : String(row.restored_from), operation: row.operation,
    createdAt: row.created_at.toISOString(),
  };
}
async function active(db: Queryable, keys?: string[]) {
  const { rows } = await db.query<VersionRow>(
    `SELECT DISTINCT ON (scope_key) * FROM apps_policy_versions
       ${keys ? 'WHERE scope_key = ANY($1::text[])' : ''}
       ORDER BY scope_key, revision DESC`, keys ? [keys] : [],
  );
  return new Map(rows.map(row => [row.scope_key, version(row)]));
}
function effective(current: Map<string, AppsVersion>, key: string) {
  return resolveAppsPolicy(current.get('')?.policy, key ? current.get(key)?.policy : undefined);
}

/** Call inside the admission transaction, before locking budget rows or
 * claiming scheduler work. Settings writes take the matching exclusive lock. */
export async function readAppsPolicies(db: PoolClient, keys: readonly string[]) {
  await db.query(`SELECT pg_advisory_xact_lock_shared(${appsPolicyLock})`);
  const current = await active(db, ['', ...new Set(keys)]);
  return new Map([...new Set(keys)].map(key => [key, effective(current, key)]));
}
export async function readEffectiveAppsPolicy(db: Queryable, key: string) {
  return effective(await active(db, ['', key]), key);
}

function validateKey(key: string) {
  if (key !== '' && !/^[A-Z][A-Z0-9_]{0,39}$/.test(key)) throw new AppsPolicyError('Invalid Project key.');
}
async function projects(db: Queryable) {
  const { rows } = await db.query<{project_key: string}>('SELECT project_key FROM project_lifecycle ORDER BY project_key');
  return rows.map(row => row.project_key);
}
async function knownProject(db: Queryable, key: string) {
  validateKey(key);
  if (key && !(await db.query('SELECT 1 FROM project_lifecycle WHERE project_key = $1', [key])).rowCount) {
    throw new AppsPolicyError('Project not found.', 404);
  }
}


export interface ExistingAppsControls {
  globalWip: number;
  projectWip: number;
  monthlyBudgetCeilingMicros: number | null;
  taskBudgetDefaultMicros: number | null;
}
/** No account identities, balances or historical secrets are returned. These
 * live controls remain separate from Apps versions and still enforce limits. */
async function existingControls(db: Queryable, scopes: string[]) {
  const { rows: schedulerRows } = await db.query<SchedulerConfigEntry>(
    'SELECT scope, scope_key AS key, concurrency_limit AS limit FROM task_scheduler_config',
  );
  const limits = resolveSchedulerLimits(schedulerRows);
  const { rows: budgets } = await db.query<{account_id:string; ceiling_micros:string; task_default_micros:string|null}>(
    "SELECT account_id,ceiling_micros,task_default_micros FROM budget_accounts WHERE scope='project' AND account_id=ANY($1::text[])",
    [scopes.filter(Boolean).map(key => 'project:' + key)],
  );
  return new Map(scopes.map(key => {
    const budget = budgets.find(row => row.account_id === 'project:' + key);
    const result: ExistingAppsControls = {
      globalWip: limits.globalLimit, projectWip: limits.projectLimits[key] ?? limits.defaultProjectLimit,
      monthlyBudgetCeilingMicros: budget ? Number(budget.ceiling_micros) : null,
      taskBudgetDefaultMicros: budget?.task_default_micros != null ? Number(budget.task_default_micros) : null,
    };
    return [key, result];
  }));
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
async function previewInside(db: Queryable, key: string, candidate: AppsCandidate, actor: string) {
  if (!actor.trim() || actor.length > 500) throw new AppsPolicyError('Verified actor required.');
  const all = key ? await active(db, ['', key]) : await active(db);
  await knownProject(db, key);
  let restoredFrom: string | null = null;
  let policy: AppsPolicy;
  let operation: AppsVersion['operation'] = 'change';
  if ('restoreVersion' in candidate) {
    if (!/^[1-9][0-9]{0,18}$/.test(candidate.restoreVersion) || BigInt(candidate.restoreVersion) > 9_223_372_036_854_775_807n) throw new AppsPolicyError('Invalid restore revision.');
    const { rows } = await db.query<VersionRow>(
      'SELECT * FROM apps_policy_versions WHERE scope_key=$1 AND revision=$2', [key, candidate.restoreVersion]);
    if (!rows[0]) throw new AppsPolicyError('Restore revision not found.', 404);
    const restored = version(rows[0]);
    restoredFrom = restored.revision;
    policy = restored.policy;
    operation = 'restore-version';
  } else if ('restoreDefaults' in candidate) {
    if (candidate.restoreDefaults !== true) throw new AppsPolicyError('Invalid default restore.');
    policy = {};
    operation = 'restore-defaults';
  } else {
    policy = canonicalPolicy(candidate.policy);
  }
  if (operation !== 'change') {
    // Restoring an old version cannot remove an explicit cap of zero.
    const before = all.get(key)?.policy;
    for (const field of appsPolicyFields) {
      if (before?.[field] === 0 && field !== 'priorityFloor' && policy[field] !== 0) {
        throw new AppsPolicyError('Restore would remove an active zero cap; use an explicitly reviewed change instead.', 409);
      }
    }
  }
  const proposed = new Map(all);
  proposed.set(key, {
    revision: 'preview', scopeKey: key, policy, actor: '', restoredFrom, operation, createdAt: '',
  });
  const affected = key ? [key] : [...new Set(['', ...await projects(db), ...all.keys()])].sort();
  const existing = await existingControls(db, affected);
  const impacts = affected.map(scopeKey => ({
    scopeKey, before: effective(all, scopeKey), after: effective(proposed, scopeKey),
    existing: existing.get(scopeKey)!,
  }));
  const revision = digest({
    key, actor, policy, restoredFrom, operation, revisions: [...all.entries()].map(([scope, row]) => [scope, row.revision]).sort(), affected, existing: [...existing],
  });
  return { revision, policy, restoredFrom, operation, impacts, confirmationRequired: true as const };
}

async function transaction<T>(pool: Pool, exclusive: boolean, body: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock${exclusive ? '' : '_shared'}(${appsPolicyLock})`);
    const result = await body(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally { client.release(); }
}

export function pgAppsDefaultsStore(pool: Pool) {
  return {
    async read(scopeKey: string) {
      return transaction(pool, false, async client => {
        await knownProject(client, scopeKey);
        const current = await active(client, ['', scopeKey]);
        const { rows } = await client.query<VersionRow>(
          'SELECT * FROM apps_policy_versions WHERE scope_key=$1 ORDER BY revision DESC LIMIT 30', [scopeKey],
        );
        return { scopeKey, globalRevision: current.get('')?.revision ?? null, revision: current.get(scopeKey)?.revision ?? null,
          policy: current.get(scopeKey)?.policy ?? {}, effective: effective(current, scopeKey),
          existing: (await existingControls(client, [scopeKey])).get(scopeKey)!, history: rows.map(version) };
      });
    },
    async preview(scopeKey: string, candidate: AppsCandidate, actor: string) {
      return transaction(pool, false, client => previewInside(client, scopeKey, candidate, actor));
    },
    async apply(scopeKey: string, candidate: AppsCandidate, approval: { revision: string; confirmed: boolean; actor: string }) {
      if (approval.confirmed !== true || !/^[a-f0-9]{64}$/.test(approval.revision) || !approval.actor.trim() || approval.actor.length > 500) {
        throw new AppsPolicyError('Exact preview and verified confirmation are required.');
      }
      return transaction(pool, true, async client => {
        const reviewed = await previewInside(client, scopeKey, candidate, approval.actor);
        if (reviewed.revision !== approval.revision) throw new AppsPolicyError('Apps policy changed. Preview the current impact again.', 409);
        const { rows } = await client.query<VersionRow>(
          'INSERT INTO apps_policy_versions(scope_key,policy,actor,restored_from,operation) VALUES($1,$2,$3,$4,$5) RETURNING *',
          [scopeKey, JSON.stringify(reviewed.policy), approval.actor, reviewed.restoredFrom, reviewed.operation],
        );
        return { version: version(rows[0]), impacts: reviewed.impacts };
      });
    },
  };
}
export type AppsDefaultsStore = ReturnType<typeof pgAppsDefaultsStore>;
