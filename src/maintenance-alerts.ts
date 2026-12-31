import type { Pool } from 'pg';
import { pgBackgroundNotifications } from './background-notifications';

export const backupAlertKind = 'backup-health';
export const backupAlertIntervalMs = 30 * 60 * 1000;
export const maxBackupAgeMs = 26 * 60 * 60 * 1000;
const scope = 'installation';

interface HealthBackup {
  backup_id: string;
  completed_at: Date;
}
export function backupHealthEvent(last: HealthBackup | undefined, now: Date): string | undefined {
  return !last || now.getTime() - last.completed_at.getTime() >= maxBackupAgeMs
    ? 'backup-stale:' + (last?.backup_id ?? 'never') : undefined;
}

/** Repository #126 durable notification reservation is shared across replicas.
 * No credentials, row content, source paths, or raw provider errors are stored. */
export async function scanBackupHealth(pool: Pool, now = new Date()) {
  const store = pgBackgroundNotifications(pool);
  const latest = (await pool.query<HealthBackup>(`SELECT backup_id, completed_at FROM maintenance_backup_runs
    WHERE status = 'succeeded' AND details->>'format' = 'encrypted-jsonl-v2' ORDER BY completed_at DESC LIMIT 1`)).rows[0];
  const stale = backupHealthEvent(latest, now);
  if (stale) await store.reserve({ eventKey: stale, kind: backupAlertKind, scopeKey: scope, payload: { type: 'stale' } });
  if (!stale) await store.cancelPending(backupAlertKind, 'backup-stale:');
  const failures = await pool.query<{ backup_id: string; status: string }>(`SELECT backup_id,status FROM maintenance_backup_runs
    WHERE (status = 'failed' OR details->'storage'->>'offsite' = 'failed') AND completed_at >= $1 ORDER BY completed_at DESC LIMIT 100`,
  [new Date(now.getTime() - 48 * 60 * 60 * 1000)]);
  for (const failure of failures.rows) await store.reserve({ eventKey: 'backup-failed:' + failure.backup_id,
    kind: backupAlertKind, scopeKey: scope, payload: { type: failure.status === 'failed' ? 'failed' : 'offsite-failed' } });
  await store.expireClaims(backupAlertKind, now);
  return { stale: Boolean(stale), failed: failures.rows.length, notificationsConfigured: false };
}
