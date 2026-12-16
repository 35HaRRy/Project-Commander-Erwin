import type { Pool } from 'pg';
import type { RunIdentity } from './contracts';

type PilotRecord = {
  version: number;
  project: {
    jira: { baseUrl: string; projectKey: string; cloudId?: string | null };
    deploy?: { enabled: boolean; target: string | null };
  };
  readiness: { canAcceptWork: boolean };
};

interface ProjectSettingsRow {
  settings: {
    jira?: { baseUrl?: string; projectKey?: string };
    deploy?: { enabled?: boolean; target?: string | null };
  };
  lifecycle_status?: string;
  intake_enabled?: boolean;
  readiness?: { canAcceptWork?: boolean; jiraCloudId?: unknown };
}

export function createProjectAdmissionReader(
  pool: Pick<Pool, 'query'>,
  readLegacyPilot: () => Promise<unknown>,
): (run?: RunIdentity) => Promise<unknown> {
  return async (run?: RunIdentity) => {
    const projectKey = run?.jiraKey.split('-')[0];
    if (projectKey) {
      try {
        const { rows } = await pool.query<ProjectSettingsRow>(
          `SELECT settings, lifecycle_status, intake_enabled, readiness FROM project_lifecycle
           WHERE project_key = $1`,
          [projectKey],
        );
        if (rows[0]) {
          const row = rows[0];
          const admitted = row.lifecycle_status === 'ready' && row.intake_enabled === true
            && row.readiness?.canAcceptWork === true;
          if (!admitted) return null;
          const jira = row.settings?.jira;
          if (!jira?.baseUrl || jira.projectKey !== projectKey) return null;
          const cloudId = typeof row.readiness?.jiraCloudId === 'string' ? row.readiness.jiraCloudId : null;
          const record: PilotRecord = {
            version: 1,
            project: {
              jira: { baseUrl: jira.baseUrl, projectKey, cloudId },
              ...(row.settings?.deploy && typeof row.settings.deploy.enabled === 'boolean'
                ? { deploy: { enabled: row.settings.deploy.enabled, target: row.settings.deploy.target ?? null } }
                : {}),
            },
            readiness: { canAcceptWork: true },
          };
          return record;
        }
      } catch (error) {
        if ((error as { code?: string }).code !== '42P01') throw error;
      }
    }
    return readLegacyPilot();
  };
}
