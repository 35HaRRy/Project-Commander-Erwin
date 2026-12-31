import type { Pool, PoolClient } from 'pg';
import { pgBackgroundNotifications } from './background-notifications';
import type {
  StuckWorkDiagnosticLinks,
  StuckWorkIncident,
  StuckWorkIncidentKey,
  StuckWorkReason,
  StuckWorkStatus,
} from './stuck-work';
import type { StuckWorkStore, StuckWorkWaitLookup } from './stuck-work-monitor';

interface IncidentRow {
  incident_id: string;
  jira_key: string;
  run: number;
  workflow_id: string;
  execution_id: string;
  step: string;
  activity_id: string;
  activity_type: string;
  status: StuckWorkStatus;
  reason: StuckWorkReason;
  last_heartbeat_at: Date | null;
  activity_started_at: Date;
  heartbeat_age_ms: string | number;
  elapsed_ms: string | number;
  first_detected_at: Date;
  last_evaluated_at: Date;
  last_alerted_at: Date | null;
  alert_count: number;
  suppressed_count: number;
  recovered_at: Date | null;
  recovery_detail: string | null;
  diagnostic_links: StuckWorkDiagnosticLinks;
  detail: string;
  created_at: Date;
  updated_at: Date;
}

function mapRow(row: IncidentRow): StuckWorkIncident {
  return {
    incidentId: row.incident_id,
    jiraKey: row.jira_key,
    run: row.run,
    workflowId: row.workflow_id,
    executionId: row.execution_id,
    step: row.step,
    activityId: row.activity_id,
    activityType: row.activity_type,
    status: row.status,
    reason: row.reason,
    lastHeartbeatAt: row.last_heartbeat_at ? row.last_heartbeat_at.toISOString() : null,
    activityStartedAt: row.activity_started_at.toISOString(),
    heartbeatAgeMs: Number(row.heartbeat_age_ms),
    elapsedMs: Number(row.elapsed_ms),
    firstDetectedAt: row.first_detected_at.toISOString(),
    lastEvaluatedAt: row.last_evaluated_at.toISOString(),
    lastAlertedAt: row.last_alerted_at ? row.last_alerted_at.toISOString() : null,
    alertCount: row.alert_count,
    suppressedCount: row.suppressed_count,
    recoveredAt: row.recovered_at ? row.recovered_at.toISOString() : null,
    recoveryDetail: row.recovery_detail,
    diagnosticLinks: row.diagnostic_links ?? {},
    detail: row.detail,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function pgStuckWorkStore(pool: Pool): StuckWorkStore {
  function scoped(db: Pool | PoolClient, locked = false): StuckWorkStore {
    return {
      notifications: pgBackgroundNotifications(db),
      async withObservationLock(key, work) {
        if (locked) throw new Error('Stuck-work observation locks cannot be nested');
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const lockKey = JSON.stringify(['stuck-work', key.jiraKey, key.run, key.workflowId, key.executionId, key.step, key.activityId]);
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);
          const result = await work(scoped(client, true));
          await client.query('COMMIT');
          return result;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally {
          client.release();
        }
      },
      async findActiveIncident(key: StuckWorkIncidentKey): Promise<StuckWorkIncident | null> {
        const { rows } = await db.query<IncidentRow>(
          `SELECT * FROM stuck_work_incidents
           WHERE jira_key = $1 AND run = $2 AND workflow_id = $3 AND execution_id = $4 AND step = $5 AND activity_id = $6
             AND status = 'alerting'
           LIMIT 1`,
          [key.jiraKey, key.run, key.workflowId, key.executionId, key.step, key.activityId],
        );
        return rows[0] ? mapRow(rows[0]) : null;
      },

      async openOrUpdateAlertingIncident(input) {
        const { rows } = await db.query<IncidentRow>(
          `INSERT INTO stuck_work_incidents (
             jira_key, run, workflow_id, execution_id, step, activity_id, activity_type,
             status, reason, last_heartbeat_at, activity_started_at,
             heartbeat_age_ms, elapsed_ms, first_detected_at, last_evaluated_at,
             last_alerted_at, alert_count, suppressed_count, diagnostic_links, detail,
             created_at, updated_at
           )
           VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             'alerting', $8, $9::timestamptz(3), $10::timestamptz(3),
             $11, $12, $13::timestamptz(3), $13::timestamptz(3),
             $14::timestamptz(3), 1, 0, $15::jsonb, $16,
             $13::timestamptz(3), $13::timestamptz(3)
           )
           ON CONFLICT (jira_key, run, workflow_id, execution_id, step, activity_id) WHERE status = 'alerting'
           DO UPDATE SET
             activity_type = EXCLUDED.activity_type,
             reason = EXCLUDED.reason,
             last_heartbeat_at = EXCLUDED.last_heartbeat_at,
             heartbeat_age_ms = EXCLUDED.heartbeat_age_ms,
             elapsed_ms = EXCLUDED.elapsed_ms,
             last_evaluated_at = EXCLUDED.last_evaluated_at,
             last_alerted_at = EXCLUDED.last_alerted_at,
             alert_count = stuck_work_incidents.alert_count + 1,
             diagnostic_links = EXCLUDED.diagnostic_links,
             detail = EXCLUDED.detail,
             updated_at = EXCLUDED.updated_at
           RETURNING *`,
          [
            input.jiraKey,
            input.run,
            input.workflowId,
            input.executionId,
            input.step,
            input.activityId,
            input.activityType,
            input.reason,
            input.lastHeartbeatAt,
            input.activityStartedAt,
            input.heartbeatAgeMs,
            input.elapsedMs,
            input.evaluatedAt,
            input.alertedAt,
            JSON.stringify(input.diagnosticLinks),
            input.detail.slice(0, 4000),
          ],
        );
        return mapRow(rows[0]);
      },

      async incrementSuppressed(incidentId, evaluatedAt, heartbeatAgeMs, elapsedMs) {
        const { rows } = await db.query<IncidentRow>(
          `UPDATE stuck_work_incidents
           SET suppressed_count = suppressed_count + 1,
               heartbeat_age_ms = $2,
               elapsed_ms = $3,
               last_evaluated_at = $4::timestamptz(3),
               updated_at = $4::timestamptz(3)
           WHERE incident_id = $1 AND status = 'alerting'
           RETURNING *`,
          [incidentId, heartbeatAgeMs, elapsedMs, evaluatedAt],
        );
        if (!rows[0]) throw new Error(`Active stuck-work incident ${incidentId} not found.`);
        return mapRow(rows[0]);
      },

      async markRecovered(incidentId, recoveredAt, recoveryDetail) {
        const { rows } = await db.query<IncidentRow>(
          `UPDATE stuck_work_incidents
           SET status = 'recovered',
               recovered_at = $2::timestamptz(3),
               recovery_detail = $3,
               last_evaluated_at = $2::timestamptz(3),
               updated_at = $2::timestamptz(3)
           WHERE incident_id = $1 AND status = 'alerting'
           RETURNING *`,
          [incidentId, recoveredAt, recoveryDetail.slice(0, 2000)],
        );
        if (!rows[0]) {
          const existing = await db.query<IncidentRow>('SELECT * FROM stuck_work_incidents WHERE incident_id = $1', [incidentId]);
          if (existing.rows[0]) return mapRow(existing.rows[0]);
          throw new Error('Stuck-work incident not found.');
        }
        return mapRow(rows[0]);
      },

      async listByRun({ jiraKey, run }) {
        const { rows } = await db.query<IncidentRow>(
          `SELECT * FROM stuck_work_incidents
           WHERE jira_key = $1 AND run = $2
           ORDER BY updated_at DESC, created_at DESC`,
          [jiraKey, run],
        );
        return rows.map(mapRow);
      },

      async listActive(limit = 50, offset = 0) {
        const { rows } = await db.query<IncidentRow>(
          `SELECT * FROM stuck_work_incidents
           WHERE status = 'alerting'
           ORDER BY updated_at DESC
           LIMIT $1 OFFSET $2`,
          [limit, offset],
        );
        return rows.map(mapRow);
      },

      async listRecent(limit = 50, offset = 0, status?: StuckWorkStatus) {
        if (status) {
          const { rows } = await db.query<IncidentRow>(
            `SELECT * FROM stuck_work_incidents
             WHERE status = $1
             ORDER BY updated_at DESC
             LIMIT $2 OFFSET $3`,
            [status, limit, offset],
          );
          return rows.map(mapRow);
        }
        const { rows } = await db.query<IncidentRow>(
          `SELECT * FROM stuck_work_incidents
           ORDER BY updated_at DESC
           LIMIT $1 OFFSET $2`,
          [limit, offset],
        );
        return rows.map(mapRow);
      },
    };
  }
  return scoped(pool);
}

export function pgStuckWorkWaitLookup(pool: Pool): StuckWorkWaitLookup {
  return async ({ jiraKey, run, executionId }) => {
    const humanWait = await pool.query<{ gate: string }>(
      `WITH latest_request AS (
         SELECT execution_id, gate, revision, decision_round, requested_at
         FROM human_decision_requests
         WHERE jira_key = $1
           AND run = $2
           AND execution_id::text = $3
         ORDER BY requested_at DESC
         LIMIT 1
       )
       SELECT request.gate
       FROM latest_request request
       WHERE NOT EXISTS (
         SELECT 1
         FROM human_decisions decision
         WHERE decision.execution_id = request.execution_id
           AND decision.gate = request.gate
           AND decision.revision = request.revision
           AND decision.decision_round = request.decision_round
       )
       AND NOT EXISTS (
         SELECT 1
         FROM lead_events event
         WHERE event.jira_key = $1
           AND event.run = $2
           AND event.execution_id = request.execution_id
           AND event.occurred_at > request.requested_at
       )`,
      [jiraKey, run, executionId],
    );
    if (humanWait.rows[0]) {
      return {
        waitKind: 'awaiting-human',
        waitReason: `Pending human decision gate (${humanWait.rows[0].gate}).`,
      };
    }

    const quotaWait = await pool.query<{
      decision_status: string;
      lifecycle_status: string;
      requested_provider: string;
    }>(
      `SELECT decision_status, lifecycle_status, requested_provider
       FROM provider_capacity_steps
       WHERE jira_key = $1
         AND run = $2
       ORDER BY started_at DESC
       LIMIT 1`,
      [jiraKey, run],
    );
    const latestQuota = quotaWait.rows[0];
    if (
      latestQuota
      && (latestQuota.lifecycle_status === 'running' || latestQuota.lifecycle_status === 'blocked')
      && (
        latestQuota.decision_status === 'wait'
        || latestQuota.decision_status === 'paused-for-pace-decision'
        || latestQuota.decision_status === 'postponed-low-priority'
        || latestQuota.decision_status === 'stopped-by-pace-decision'
      )
    ) {
      return {
        waitKind: 'waiting-quota',
        waitReason: `Provider capacity ${latestQuota.decision_status} (${latestQuota.requested_provider}).`,
      };
    }

    return { waitKind: 'none' };
  };
}
