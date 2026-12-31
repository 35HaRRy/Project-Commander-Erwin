import type { Pool } from 'pg';
import { jiraTaskReference, pgTaskIdentityStore } from './task-tracker';
import type { RunIdentity, RunKey } from './contracts';

export async function findJiraExecution(pool: Pool, key: RunKey): Promise<string | undefined> {
  const { rows } = await pool.query<{ execution_id: string }>(
    'SELECT execution_id FROM jira_runs WHERE jira_key = $1 AND run = $2', [key.jiraKey, key.run],
  );
  return rows[0]?.execution_id;
}

export interface JiraRunStore {
  claim(run: RunIdentity): Promise<boolean>;
  observeIdentity?(reference: string, externalId?: string): Promise<void>;
  release(run: RunIdentity): Promise<void>;
  reserveComment(run: RunIdentity): Promise<boolean>;
  releaseComment(run: RunIdentity): Promise<void>;
}

export function jiraRunStore(pool: Pool): JiraRunStore {
  const keys = (run: RunIdentity) => [run.jiraKey, run.run, run.executionId];
  return {
    async observeIdentity(reference, externalId) { await pgTaskIdentityStore(pool).ensure(jiraTaskReference(reference), externalId); },
    async claim(run) {
      const insert = (guardLifecycle: boolean) => pool.query(
        guardLifecycle
          ? `INSERT INTO jira_runs (jira_key, run, execution_id)
             SELECT $1, $2, $3
             WHERE NOT EXISTS (
               SELECT 1 FROM project_lifecycle
               WHERE project_key = split_part($1, '-', 1)
                 AND (lifecycle_status <> 'ready' OR NOT intake_enabled
                   OR COALESCE(readiness->>'canAcceptWork', 'false') <> 'true')
             )
             ON CONFLICT DO NOTHING`
          : 'INSERT INTO jira_runs (jira_key, run, execution_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        keys(run),
      );
      try {
        await insert(true);
      } catch (error) {
        if ((error as { code?: string }).code !== '42P01') throw error;
        await insert(false);
      }
      return (await findJiraExecution(pool, run)) === run.executionId;
    },
    async release(run) {
      await pool.query(
        'DELETE FROM jira_runs WHERE jira_key = $1 AND run = $2 AND execution_id = $3',
        keys(run),
      );
    },
    async reserveComment(run) {
      const { rowCount } = await pool.query(
        `UPDATE jira_runs SET comment_reserved = true
         WHERE jira_key = $1 AND run = $2 AND execution_id = $3 AND NOT comment_reserved`, keys(run),
      );
      return rowCount === 1;
    },
    async releaseComment(run) {
      await pool.query(
        'UPDATE jira_runs SET comment_reserved = false WHERE jira_key = $1 AND run = $2 AND execution_id = $3',
        keys(run),
      );
    },
  };
}
