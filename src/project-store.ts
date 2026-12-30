import { syncProjectBudget, type BudgetDecision } from './project-budget.js';
import type { Pool, PoolClient } from 'pg';
import {
  assertProjectIsolation,
  parseProjectLifecycleSettings,
  type OffboardingMode,
  type ProjectLifecycleRecord,
  type ProjectLifecycleStatus,
  type ProjectLifecycleStore,
} from './project-lifecycle.js';

interface ProjectLifecycleRow {
  project_key: string;
  repository: string;
  lifecycle_status: ProjectLifecycleStatus;
  intake_enabled: boolean;
  settings: unknown;
  workspace_root: string;
  credential_namespace: string;
  onboarding_pr: unknown;
  readiness: unknown;
  offboarding: unknown;
}

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

function record(row: ProjectLifecycleRow): ProjectLifecycleRecord {
  const settings = parseProjectLifecycleSettings(row.settings);
  return {
    projectKey: row.project_key,
    repository: row.repository,
    status: row.lifecycle_status,
    intakeEnabled: row.intake_enabled,
    settings,
    workspaceRoot: row.workspace_root,
    credentialNamespace: row.credential_namespace,
    onboardingPr: row.onboarding_pr ?? null,
    readiness: row.readiness ?? null,
    offboarding: row.offboarding && typeof row.offboarding === 'object' && !Array.isArray(row.offboarding)
      ? row.offboarding as ProjectLifecycleRecord['offboarding']
      : null,
  };
}

async function allRecords(db: Queryable): Promise<ProjectLifecycleRecord[]> {
  const { rows } = await db.query<ProjectLifecycleRow>('SELECT * FROM project_lifecycle');
  return rows.map(record);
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

async function readForUpdate(client: PoolClient, projectKey: string): Promise<ProjectLifecycleRecord | null> {
  const { rows } = await client.query<ProjectLifecycleRow>(
    'SELECT * FROM project_lifecycle WHERE project_key = $1 FOR UPDATE',
    [projectKey],
  );
  return rows[0] ? record(rows[0]) : null;
}

function conflict(error: unknown): never {
  if ((error as { code?: string }).code === '23505') {
    const isolation = new Error('Project isolation conflict: repository, workspace root or credential namespace is already in use') as Error & { code?: string };
    isolation.code = 'ProjectIsolationConflict';
    throw isolation;
  }
  throw error;
}

export function pgProjectLifecycleStore(pool: Pool): ProjectLifecycleStore {
  return {
    async beginOnboarding(project) {
      const parsed = parseProjectLifecycleSettings(project);
      const projectKey = parsed.jira.projectKey;
      return transact(pool, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [projectKey]);
        await client.query("SELECT pg_advisory_xact_lock(hashtext('project-lifecycle-isolation'))");
        const existing = await readForUpdate(client, projectKey);
        if (existing && ['offboarding', 'retired'].includes(existing.status)) {
          const error = new Error(`Project ${projectKey} is ${existing.status}; onboarding cannot reuse its identity.`) as Error & { code?: string };
          error.code = 'ProjectLifecycleConflict';
          throw error;
        }
        assertProjectIsolation(await allRecords(client), parsed);
        await syncProjectBudget(client, projectKey, parsed.budget, { kind: 'onboard', previous: existing?.settings.budget });
        const values = [
          projectKey,
          parsed.repository,
          JSON.stringify(parsed),
          parsed.operations.workspaceRoot,
          parsed.operations.credentialNamespace,
        ];
        try {
          if (!existing) {
            const inserted = await client.query<ProjectLifecycleRow>(
              `INSERT INTO project_lifecycle
                 (project_key, repository, lifecycle_status, intake_enabled, settings, workspace_root, credential_namespace)
               VALUES ($1, $2, 'scaffolding', false, $3::jsonb, $4, $5) RETURNING *`,
              values,
            );
            return { record: record(inserted.rows[0]), created: true };
          }
          const updated = await client.query<ProjectLifecycleRow>(
            `UPDATE project_lifecycle
             SET repository = $2, settings = $3::jsonb, workspace_root = $4, credential_namespace = $5,
               lifecycle_status = 'scaffolding', intake_enabled = false, updated_at = clock_timestamp()
             WHERE project_key = $1 RETURNING *`,
            values,
          );
          return { record: record(updated.rows[0]), created: false };
        } catch (error) {
          conflict(error);
        }
      });
    },

    async completeOnboarding(projectKey, update) {
      if (update.status && update.intakeEnabled !== (update.status === 'ready')) {
        throw new Error('Project intake may be enabled only in the ready state.');
      }
      const { rows } = await pool.query<ProjectLifecycleRow>(
        `UPDATE project_lifecycle
         SET lifecycle_status = $2, intake_enabled = $3, onboarding_pr = $4::jsonb, readiness = $5::jsonb,
           updated_at = clock_timestamp()
         WHERE project_key = $1 AND lifecycle_status NOT IN ('offboarding', 'retired') RETURNING *`,
        [projectKey, update.status, update.intakeEnabled,
          JSON.stringify(update.onboardingPr ?? null), JSON.stringify(update.readiness ?? null)],
      );
      if (!rows[0]) throw new Error(`Project ${projectKey} is not registered or is already offboarding.`);
      return record(rows[0]);
    },

    async beginOffboarding(projectKey, actor, mode: OffboardingMode) {
      return transact(pool, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [projectKey]);
        const existing = await readForUpdate(client, projectKey);
        if (!existing) throw new Error(`Project ${projectKey} is not registered.`);
        if (existing.status === 'retired' || existing.status === 'offboarding') {
          return { record: existing, started: false };
        }
        const offboarding = {
          actor,
          mode,
          requestedAt: new Date().toISOString(),
          activeRuns: [],
          cancellationRequests: [],
        };
        const updated = await client.query<ProjectLifecycleRow>(
          `UPDATE project_lifecycle
           SET lifecycle_status = 'offboarding', intake_enabled = false, offboarding = $2::jsonb,
             updated_at = clock_timestamp()
           WHERE project_key = $1 RETURNING *`,
          [projectKey, JSON.stringify(offboarding)],
        );
        return { record: record(updated.rows[0]), started: true };
      });
    },

    async recordOffboarding(projectKey, update) {
      const { rows } = await pool.query<ProjectLifecycleRow>(
        `UPDATE project_lifecycle
         SET offboarding = COALESCE(offboarding, '{}'::jsonb) || $2::jsonb, updated_at = clock_timestamp()
         WHERE project_key = $1 RETURNING *`,
        [projectKey, JSON.stringify(update)],
      );
      if (!rows[0]) throw new Error(`Project ${projectKey} is not registered.`);
      return record(rows[0]);
    },

    async completeOffboarding(projectKey, update) {
      const { rows } = await pool.query<ProjectLifecycleRow>(
        `UPDATE project_lifecycle
         SET lifecycle_status = 'retired', intake_enabled = false,
           offboarding = COALESCE(offboarding, '{}'::jsonb) || $2::jsonb, updated_at = clock_timestamp()
         WHERE project_key = $1 RETURNING *`,
        [projectKey, JSON.stringify(update)],
      );
      if (!rows[0]) throw new Error(`Project ${projectKey} is not registered.`);
      return record(rows[0]);
    },
  };
}

export function reconcileProjectBudget(pool: Pool, key: string, decision?: BudgetDecision) {
  return transact(pool, async (client) => {
    const project = await readForUpdate(client, key);
    if (!project) throw new Error(`Project ${key} is not registered.`);
    return syncProjectBudget(client, key, project.settings.budget, { kind: 'review', decision });
  });
}
