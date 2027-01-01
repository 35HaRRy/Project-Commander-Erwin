import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';

export type WebhookProvider = 'jira' | 'slack';
declare const verifiedDelivery: unique symbol;

/** An identity derived solely from signature-authenticated bytes, never a caller-supplied delivery header.
 * Future event ingestion (#188) can share this receipt boundary rather than trusting matching payload fields.
 */
export interface VerifiedWebhookDelivery {
  readonly provider: WebhookProvider;
  readonly digest: string;
  readonly [verifiedDelivery]: true;
}

function identity(provider: WebhookProvider, bytes: Buffer): VerifiedWebhookDelivery {
  const digest = createHash('sha256').update(`pc-erwin.webhook.v1:${provider}:`).update(bytes).digest('hex');
  return { provider, digest } as VerifiedWebhookDelivery;
}

export function verifyJiraDelivery(body: unknown, signature: unknown, secret: string | undefined): VerifiedWebhookDelivery | null {
  if (!secret?.trim() || !Buffer.isBuffer(body) || typeof signature !== 'string'
    || !/^sha256=[a-f\d]{64}$/i.test(signature)
    || !timingSafeEqual(Buffer.from(signature.slice(7), 'hex'), createHmac('sha256', secret).update(body).digest())) return null;
  return identity('jira', body);
}

export function verifySlackDelivery(body: unknown, signature: unknown, timestamp: unknown, secret: string | undefined, now: number): VerifiedWebhookDelivery | null {
  if (!secret?.trim() || !Buffer.isBuffer(body) || typeof timestamp !== 'string' || !/^\d{10}$/.test(timestamp)
    || !Number.isFinite(now) || Math.abs(now / 1000 - Number(timestamp)) > 300
    || typeof signature !== 'string' || !/^v0=[a-f\d]{64}$/.test(signature)
    || !timingSafeEqual(Buffer.from(signature.slice(3), 'hex'),
      createHmac('sha256', secret).update(`v0:${timestamp}:`).update(body).digest())) return null;
  // Verify the signed timestamp but fingerprint the authenticated body, so a provider
  // retry re-signed with a fresh timestamp cannot re-dispatch the same interaction.
  return identity('slack', body);
}

export type WebhookClaim =
  | { status: 'claimed'; token: string; attempt: number }
  | { status: 'busy' } | { status: 'replay' };

export interface WebhookDeliveryStore {
  claim(delivery: VerifiedWebhookDelivery): Promise<WebhookClaim>;
  settle(delivery: VerifiedWebhookDelivery, token: string, status: 'completed' | 'failed'): Promise<void>;
}

/** PostgreSQL is the production authority for all API replicas. A crashed/unknown attempt stays
 * processing: never re-admit ambiguous side effects based on a clock/lease alone. An explicit
 * failed handler may retry using existing idempotent Jira/Slack command handlers; completion
 * cannot be changed by an old claim token.
 */
export function pgWebhookDeliveryStore(pool: Pool): WebhookDeliveryStore {
  return {
    async claim(delivery) {
      const token = randomUUID();
      const { rows } = await pool.query<{ attempt: number }>(
        `INSERT INTO verified_webhook_deliveries (provider, delivery_digest, claim_token, status, attempt)
         VALUES ($1, $2, $3, 'processing', 1)
         ON CONFLICT (provider, delivery_digest) DO UPDATE
         SET claim_token = EXCLUDED.claim_token, status = 'processing',
             attempt = verified_webhook_deliveries.attempt + 1, updated_at = clock_timestamp()
         WHERE verified_webhook_deliveries.status = 'failed'
         RETURNING attempt`,
        [delivery.provider, delivery.digest, token],
      );
      if (rows[0]) return { status: 'claimed', token, attempt: rows[0].attempt };
      const state = await pool.query<{ status: string }>(
        'SELECT status FROM verified_webhook_deliveries WHERE provider = $1 AND delivery_digest = $2',
        [delivery.provider, delivery.digest],
      );
      return { status: state.rows[0]?.status === 'completed' ? 'replay' : 'busy' };
    },
    async settle(delivery, token, status) {
      const result = await pool.query(
        `UPDATE verified_webhook_deliveries SET status = $4, updated_at = clock_timestamp()
         WHERE provider = $1 AND delivery_digest = $2 AND claim_token = $3 AND status = 'processing'`,
        [delivery.provider, delivery.digest, token, status],
      );
      if (result.rowCount !== 1) throw new Error('Webhook receipt claim no longer active');
    },
  };
}

/** Explicit fixture-only store. The application always supplies a PostgreSQL store. */
export function fixtureWebhookDeliveryStore(): WebhookDeliveryStore {
  const rows = new Map<string, { token: string; attempt: number; status: 'processing' | 'completed' | 'failed' }>();
  const key = (delivery: VerifiedWebhookDelivery) => `${delivery.provider}:${delivery.digest}`;
  return {
    async claim(delivery) {
      const previous = rows.get(key(delivery));
      if (previous?.status === 'completed') return { status: 'replay' };
      if (previous?.status === 'processing') return { status: 'busy' };
      const row = { token: randomUUID(), attempt: (previous?.attempt ?? 0) + 1, status: 'processing' as const };
      rows.set(key(delivery), row);
      return { status: 'claimed', token: row.token, attempt: row.attempt };
    },
    async settle(delivery, token, status) {
      const row = rows.get(key(delivery));
      if (!row || row.token !== token || row.status !== 'processing') throw new Error('Webhook receipt claim no longer active');
      row.status = status;
    },
  };
}

export type IngressOutcome = 'invalid-signature' | 'invalid-payload' | 'unauthorized' | 'throttled' | 'busy' | 'replay' | 'accepted' | 'retried' | 'failed';
export interface WebhookAuditContext {
  jiraKey?: string;
  run?: number;
  executionId?: string;
}
export interface IngressAuditEvent extends WebhookAuditContext {
  endpoint: 'jira' | 'slack' | 'auth' | 'read' | 'write';
  outcome: IngressOutcome;
  digest?: string;
  attempt?: number;
  durationMs?: number;
}
export type IngressAudit = (event: IngressAuditEvent) => void;
export function auditIngress(audit: IngressAudit | undefined, event: IngressAuditEvent): void {
  try { audit?.(event); } catch { /* observation cannot change dispatch outcome */ }
}

export type WebhookResult<T> = { status: 'handled'; result: T } | { status: 'busy' } | { status: 'replay' };

/** The response is sent only after the receipt settles; failed settlement leaves processing
 * quarantined and must not be converted into a retryable handler failure. */
export async function processVerifiedDelivery<T>(
  store: WebhookDeliveryStore, delivery: VerifiedWebhookDelivery, context: WebhookAuditContext,
  audit: IngressAudit | undefined, work: () => Promise<T>,
  outcome: (result: T) => IngressOutcome = () => 'accepted',
): Promise<WebhookResult<T>> {
  const started = Date.now();
  const report = (outcome: IngressOutcome, attempt?: number) => auditIngress(audit, {
    endpoint: delivery.provider, outcome, digest: delivery.digest, ...context, attempt, durationMs: Date.now() - started,
  });
  let claim: WebhookClaim;
  try { claim = await store.claim(delivery); }
  catch (error) { report('failed'); throw error; }
  if (claim.status !== 'claimed') { report(claim.status); return { status: claim.status }; }
  if (claim.attempt > 1) report('retried', claim.attempt);
  let result: T;
  try { result = await work(); }
  catch (error) {
    report('failed', claim.attempt);
    await store.settle(delivery, claim.token, 'failed');
    throw error;
  }
  try { await store.settle(delivery, claim.token, 'completed'); }
  catch (error) { report('failed', claim.attempt); throw error; }
  report(outcome(result), claim.attempt);
  return { status: 'handled', result };
}
