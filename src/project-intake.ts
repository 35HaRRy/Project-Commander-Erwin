import type { Pool } from 'pg';
import type { RunIdentity } from './contracts';

type PilotRecord = {
  version: number;
  project: {
    jira: { baseUrl: string; projectKey: string; cloudId?: string | null; triggerLabel?: string };
    deploy?: { enabled: boolean; target: string | null };
  };
  readiness: { canAcceptWork: boolean };
};

interface ProjectSettingsRow {
  settings: {
    jira?: { baseUrl?: string; projectKey?: string; triggerLabel?: string };
    deploy?: { enabled?: boolean; target?: string | null };
  };
  lifecycle_status?: string;
  intake_enabled?: boolean;
  readiness?: { canAcceptWork?: boolean; jiraCloudId?: unknown };
}

type LifecycleLookup =
  | { status: 'missing' }
  | { status: 'invalid' }
  | { status: 'found'; record: PilotRecord; admitted: boolean };

async function lifecycleLookup(pool: Pick<Pool, 'query'>, projectKey?: string): Promise<LifecycleLookup> {
  if (!projectKey) return { status: 'missing' };
  let rows: ProjectSettingsRow[];
  try {
    ({ rows } = await pool.query<ProjectSettingsRow>(
      `SELECT settings, lifecycle_status, intake_enabled, readiness FROM project_lifecycle
       WHERE project_key = $1`,
      [projectKey],
    ));
  } catch (error) {
    if ((error as { code?: string }).code === '42P01') return { status: 'missing' };
    throw error;
  }
  const row = rows[0];
  if (!row) return { status: 'missing' };
  const jira = row.settings?.jira;
  if (!jira?.baseUrl || jira.projectKey !== projectKey) return { status: 'invalid' };
  const cloudId = typeof row.readiness?.jiraCloudId === 'string' ? row.readiness.jiraCloudId : null;
  return {
    status: 'found',
    admitted: row.lifecycle_status === 'ready' && row.intake_enabled === true
      && row.readiness?.canAcceptWork === true,
    record: {
      version: 1,
      project: {
        jira: { baseUrl: jira.baseUrl, projectKey, cloudId, ...(jira.triggerLabel ? { triggerLabel: jira.triggerLabel } : {}) },
        ...(row.settings?.deploy && typeof row.settings.deploy.enabled === 'boolean'
          ? { deploy: { enabled: row.settings.deploy.enabled, target: row.settings.deploy.target ?? null } }
          : {}),
      },
      readiness: { canAcceptWork: row.readiness?.canAcceptWork === true },
    },
  };
}

export function createProjectAdmissionReader(
  pool: Pick<Pool, 'query'>,
  readLegacyPilot: () => Promise<unknown>,
): (run?: RunIdentity) => Promise<unknown> {
  return async (run?: RunIdentity) => {
    const lifecycle = await lifecycleLookup(pool, run?.jiraKey.split('-')[0]);
    if (lifecycle.status === 'found') return lifecycle.admitted ? lifecycle.record : null;
    if (lifecycle.status === 'invalid') return null;
    return readLegacyPilot();
  };
}

export function createProjectRoutingReader(
  pool: Pick<Pool, 'query'>,
  readLegacyPilot: () => Promise<unknown>,
): (run?: RunIdentity) => Promise<unknown> {
  return async (run?: RunIdentity) => {
    const lifecycle = await lifecycleLookup(pool, run?.jiraKey.split('-')[0]);
    if (lifecycle.status === 'found') return lifecycle.record;
    if (lifecycle.status === 'invalid') return null;
    return readLegacyPilot();
  };
}
