import type { Pool, PoolClient } from 'pg';
import { projectKeyFromJiraKey } from './auth';
import type { RunKey } from './contracts';
import { combineModelPolicies, type ModelPolicy, type ModelPolicySource } from './provider-policy';

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export async function readProjectPolicySources(db: Queryable, projectKey: string): Promise<ModelPolicySource[]> {
  const { rows } = await db.query<{ policy: ModelPolicySource | null }>(
    `SELECT project_policy AS policy FROM agent_assignment_versions
      WHERE scope_type = 'project' AND project_key = $1 AND status = 'active'
     UNION ALL
     SELECT settings AS policy FROM project_lifecycle WHERE project_key = $1`,
    [projectKey],
  );
  return rows.flatMap(({ policy }) => (policy
    ? [{ confidential: policy.confidential, permittedProviders: policy.permittedProviders }]
    : []));
}

export async function resolveProjectPolicy(
  db: Queryable,
  projectKey: string,
  requested?: ModelPolicySource | null,
): Promise<ModelPolicy> {
  return combineModelPolicies([...await readProjectPolicySources(db, projectKey), requested]);
}

async function readRunPolicyPin(db: Queryable, run: RunKey): Promise<ModelPolicy | null> {
  const { rows } = await db.query<{ policy_missing: boolean; confidential: boolean; permitted_providers: string[] }>(
    'SELECT policy_missing, confidential, permitted_providers FROM run_policy_pins WHERE jira_key = $1 AND run = $2',
    [run.jiraKey, run.run],
  );
  return rows[0]
    ? { missing: rows[0].policy_missing, confidential: rows[0].confidential, permittedProviders: rows[0].permitted_providers }
    : null;
}

/** Records the policy the Run was admitted under. The first pin wins. */
export async function pinRunPolicy(db: Queryable, run: RunKey, policy: ModelPolicy): Promise<void> {
  await db.query(
    `INSERT INTO run_policy_pins (jira_key, run, project_key, policy_missing, confidential, permitted_providers)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (jira_key, run) DO NOTHING`,
    [run.jiraKey, run.run, projectKeyFromJiraKey(run.jiraKey), policy.missing, policy.confidential, policy.permittedProviders],
  );
}

/** The admitted policy tightened by any restriction added since. A later change never loosens a Run. */
export async function resolveRunPolicy(db: Queryable, run: RunKey, requested?: ModelPolicySource | null): Promise<ModelPolicy> {
  const pinned = await readRunPolicyPin(db, run);
  const current = await readProjectPolicySources(db, projectKeyFromJiraKey(run.jiraKey));
  return combineModelPolicies([pinned, ...current, requested]);
}
