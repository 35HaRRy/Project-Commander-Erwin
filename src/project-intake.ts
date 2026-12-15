import type { Pool } from 'pg';
import type { RunIdentity } from './contracts';

type PilotRecord = {
  version: number;
  project: { jira: { baseUrl: string; projectKey: string } };
  readiness: { canAcceptWork: boolean };
};

interface ProjectSettingsRow {
  settings: {
    jira?: { baseUrl?: string; projectKey?: string };
  };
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
          `SELECT settings FROM project_lifecycle
           WHERE project_key = $1 AND lifecycle_status = 'ready' AND intake_enabled
             AND COALESCE(readiness->>'canAcceptWork', 'false') = 'true'`,
          [projectKey],
        );
        if (rows[0]) {
          const jira = rows[0].settings?.jira;
          if (!jira?.baseUrl || jira.projectKey !== projectKey) return null;
          const record: PilotRecord = {
            version: 1,
            project: { jira: { baseUrl: jira.baseUrl, projectKey } },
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
