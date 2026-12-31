import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export type DeliveryState = 'pending' | 'delivering' | 'delivered' | 'uncertain' | 'cancelled';
export type DeliveryOutcome = 'delivered' | 'rejected' | 'delivery-uncertain';

export interface NotificationReference {
  notificationId: string;
  eventKey: string;
  state: DeliveryState;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  deliveredAt: string | null;
  reconciledBy: string | null;
  reconciledAt: string | null;
  reconciliationReason: string | null;
}

export interface ClaimedNotification {
  notificationId: string;
  claimToken: string;
  payload: Record<string, unknown>;
}

export interface BackgroundNotificationStore {
  reserve(input: { eventKey: string; kind: string; scopeKey: string; payload: Record<string, unknown> }): Promise<string>;
  claim(kind: string, now: Date, notificationId?: string): Promise<ClaimedNotification | null>;
  expireClaims(kind: string, now: Date): Promise<void>;
  cancelPending(kind: string, eventKeyPrefix: string): Promise<void>;
  settle(notificationId: string, claimToken: string, outcome: DeliveryOutcome, now: Date): Promise<boolean>;
  list(kind: string, scopeKey: string): Promise<NotificationReference[]>;
  reconcile(input: {
    kind: string; scopeKey: string; notificationId: string; delivered: boolean; cancelIfUndelivered?: boolean; actor: string; reason: string;
  }): Promise<boolean>;
}

type Queryable = Pick<Pool | PoolClient, 'query'>;
const retryMs = 30_000;
const claimMs = 120_000;

/** A definitive rejection means the transport confirms no visible message was
 * created. Unknown/network failures are deliberately NOT classified as rejected. */
export class NotificationRejected extends Error {}

export function pgBackgroundNotifications(db: Queryable): BackgroundNotificationStore {
  return {
    async reserve({ eventKey, kind, scopeKey, payload }) {
      const { rows } = await db.query<{ notification_id: string }>(
        `INSERT INTO background_notifications (event_key, kind, scope_key, payload)
         VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (event_key) DO NOTHING RETURNING notification_id`,
        [eventKey, kind, scopeKey, JSON.stringify(payload)],
      );
      if (rows[0]) return rows[0].notification_id;
      const found = await db.query<{ notification_id: string }>(
        'SELECT notification_id FROM background_notifications WHERE event_key = $1 AND kind = $2 AND scope_key = $3',
        [eventKey, kind, scopeKey],
      );
      if (!found.rows[0]) throw new Error('Notification event identity conflicts with another scope');
      return found.rows[0].notification_id;
    },
    async claim(kind, now, notificationId) {
      const token = randomUUID();
      const { rows } = await db.query<{ notification_id: string; payload: Record<string, unknown> }>(
        `WITH next_notification AS (
           SELECT notification_id FROM background_notifications
           WHERE kind = $1 AND state = 'pending' AND (attempts = 0 OR available_at <= $2)
             AND ($3::uuid IS NULL OR notification_id = $3)
           ORDER BY available_at, created_at, notification_id
           LIMIT 1 FOR UPDATE SKIP LOCKED
         )
         UPDATE background_notifications n
         SET state = 'delivering', claim_token = $4, claimed_until = $5,
             attempts = attempts + 1, updated_at = $2
         FROM next_notification
         WHERE n.notification_id = next_notification.notification_id
         RETURNING n.notification_id, n.payload`,
        [kind, now, notificationId ?? null, token, new Date(now.getTime() + claimMs)],
      );
      return rows[0] ? { notificationId: rows[0].notification_id, claimToken: token, payload: rows[0].payload } : null;
    },
    async expireClaims(kind, now) {
      // A killed worker may have sent the message before dying. Keep its claim
      // token so a late definite acknowledgement can still settle that attempt.
      await db.query(
        `UPDATE background_notifications
         SET state = 'uncertain', last_error = 'worker-interrupted', updated_at = $2
         WHERE kind = $1 AND state = 'delivering' AND claimed_until <= $2`,
        [kind, now],
      );
    },
    async cancelPending(kind, eventKeyPrefix) {
      await db.query(
        `UPDATE background_notifications
         SET cancel_if_unsent = true,
             state = CASE WHEN state = 'pending' THEN 'cancelled' ELSE state END,
             updated_at = clock_timestamp()
         WHERE kind = $1 AND left(event_key, length($2::text)) = $2::text AND state IN ('pending','delivering','uncertain')`,
        [kind, eventKeyPrefix],
      );
    },
    async settle(notificationId, claimToken, outcome, now) {
      const state = outcome === 'rejected' ? 'pending' : outcome === 'delivered' ? 'delivered' : 'uncertain';
      const { rowCount } = await db.query(
        `UPDATE background_notifications
         SET state = CASE WHEN $3 = 'pending' AND cancel_if_unsent THEN 'cancelled' ELSE $3 END,
             last_error = $4, claimed_until = NULL, claim_token = NULL,
             available_at = $5::timestamptz(3), updated_at = $6::timestamptz(3),
             delivered_at = CASE WHEN $3 = 'delivered' THEN $6::timestamptz(3) ELSE NULL::timestamptz(3) END
         WHERE notification_id = $1 AND claim_token = $2 AND state IN ('delivering','uncertain')`,
        [notificationId, claimToken, state, outcome === 'delivered' ? null : outcome,
          new Date(now.getTime() + retryMs), now],
      );
      return rowCount === 1;
    },
    async list(kind, scopeKey) {
      const { rows } = await db.query<NotificationReference>(
        `SELECT notification_id AS "notificationId", event_key AS "eventKey", state, attempts,
                last_error AS "lastError", created_at::text AS "createdAt", updated_at::text AS "updatedAt",
                delivered_at::text AS "deliveredAt", reconciled_by AS "reconciledBy", reconciled_at::text AS "reconciledAt",
                reconciliation_reason AS "reconciliationReason"
         FROM background_notifications WHERE kind = $1 AND scope_key = $2 ORDER BY created_at, notification_id`,
        [kind, scopeKey],
      );
      return rows;
    },
    async reconcile({ kind, scopeKey, notificationId, delivered, cancelIfUndelivered, actor, reason }) {
      const { rowCount } = await db.query(
        `UPDATE background_notifications
         SET state = CASE WHEN $4 = 'pending' AND cancel_if_unsent THEN 'cancelled' ELSE $4 END,
             last_error = NULL, claim_token = NULL, claimed_until = NULL,
             available_at = clock_timestamp(), updated_at = clock_timestamp(),
             delivered_at = CASE WHEN $4 = 'delivered' THEN clock_timestamp() ELSE NULL END,
             reconciled_by = $5, reconciled_at = clock_timestamp(), reconciliation_reason = $6
         WHERE kind = $1 AND scope_key = $2 AND notification_id = $3 AND state = 'uncertain'
           AND (claimed_until IS NULL OR claimed_until <= clock_timestamp())`,
        [kind, scopeKey, notificationId, delivered ? 'delivered' : cancelIfUndelivered ? 'cancelled' : 'pending', actor, reason],
      );
      return rowCount === 1;
    },
  };
}

/** Claim is committed BEFORE external I/O. Only the winning claimant sends.
 * Definitive non-delivery is retried, ambiguous sends are retained for operator
 * reconciliation to avoid a second visible message. */
export async function deliverBackgroundNotification(options: {
  store: BackgroundNotificationStore;
  kind: string;
  notificationId?: string;
  send: (notification: ClaimedNotification) => Promise<void>;
  now?: () => Date;
}): Promise<DeliveryOutcome | 'none'> {
  const now = options.now ?? (() => new Date());
  const claim = await options.store.claim(options.kind, now(), options.notificationId);
  if (!claim) return 'none';
  let outcome: DeliveryOutcome = 'delivered';
  try {
    await options.send(claim);
  } catch (error) {
    outcome = error instanceof NotificationRejected ? 'rejected' : 'delivery-uncertain';
  }
  await options.store.settle(claim.notificationId, claim.claimToken, outcome, now());
  return outcome;
}
