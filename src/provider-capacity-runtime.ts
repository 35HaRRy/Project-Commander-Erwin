import type { TokenPrice } from './contracts.js';

export interface CapacityAccountBinding {
  accountAlias: string;
  accountId: string;
  connectionRevision: string;
  validationId: string;
}
const minute = 60_000;
export type ReadingFreshnessState = 'current' | 'refresh-required' | 'estimate-warning' | 'unavailable';
export interface ReadingFreshness {
  state: ReadingFreshnessState;
  ageMs: number | null;
  refreshRequired: boolean;
  warning: boolean;
}

/** Only successful authoritative receipts timestamp readings; no dashboard or attempted refresh renews them. */
export function readingFreshness(lastReading: Date | null, now: Date, reliableLocalUsage: boolean): ReadingFreshness {
  const age = lastReading ? now.getTime() - lastReading.getTime() : Infinity;
  if (!Number.isFinite(age) || age < 0) return { state: reliableLocalUsage ? 'estimate-warning' : 'unavailable', ageMs: null, refreshRequired: true, warning: true };
  if (age < 5 * minute) return { state: 'current', ageMs: age, refreshRequired: false, warning: false };
  if (age < 15 * minute) return { state: 'refresh-required', ageMs: age, refreshRequired: true, warning: false };
  return { state: age >= 60 * minute && !reliableLocalUsage ? 'unavailable' : 'estimate-warning', ageMs: age, refreshRequired: true, warning: true };
}

export interface QuotaReceipt {
  fiveHourLimitTokens: number;
  fiveHourRemainingTokens: number;
  fiveHourResetAt: string;
  weeklyLimitTokens: number;
  weeklyRemainingTokens: number;
  weeklyResetAt: string;
  recordedAt: string;
}
function quantity(value: string | null): number | null {
  if (!value || !/^\d{1,13}$/.test(value)) return null;
  const amount = Number(value);
  return Number.isSafeInteger(amount) && amount <= 1_000_000_000_000 ? amount : null;
}
function timestamp(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** A host-configured account quota relay normalizes *verified account windows* into these
 * headers. Ordinary API request/minute limits and ACP context usage are not subscription quotas. */
export function parseQuotaReceiptHeaders(headers: Headers, now: Date): QuotaReceipt | null {
  const fiveHourLimitTokens = quantity(headers.get('x-erwin-quota-5h-limit'));
  const fiveHourRemainingTokens = quantity(headers.get('x-erwin-quota-5h-remaining'));
  const weeklyLimitTokens = quantity(headers.get('x-erwin-quota-week-limit'));
  const weeklyRemainingTokens = quantity(headers.get('x-erwin-quota-week-remaining'));
  const fiveHourReset = timestamp(headers.get('x-erwin-quota-5h-reset'));
  const weeklyReset = timestamp(headers.get('x-erwin-quota-week-reset'));
  const observed = timestamp(headers.get('x-erwin-quota-observed-at'));
  if (fiveHourLimitTokens === null || fiveHourRemainingTokens === null || weeklyLimitTokens === null || weeklyRemainingTokens === null
    || fiveHourReset === null || weeklyReset === null || observed === null || fiveHourRemainingTokens > fiveHourLimitTokens
    || weeklyRemainingTokens > weeklyLimitTokens || observed > +now || +now - observed > 5 * minute
    || fiveHourReset <= +now || weeklyReset <= +now || fiveHourReset - observed > 5 * 60 * minute
    || weeklyReset - observed > 7 * 24 * 60 * minute) return null;
  return { fiveHourLimitTokens, fiveHourRemainingTokens, weeklyLimitTokens, weeklyRemainingTokens,
    fiveHourResetAt: new Date(fiveHourReset).toISOString(), weeklyResetAt: new Date(weeklyReset).toISOString(), recordedAt: new Date(observed).toISOString() };
}

/** Only fixed host configuration may supply the URL. Never use a provider/model/task-controlled URL. */
export async function refreshQuotaReading(value: string, now: Date, options: { allowLoopback?: boolean; fetcher?: typeof fetch; clock?: () => Date } = {}): Promise<QuotaReceipt | null> {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  const loopback = options.allowLoopback && url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !loopback) || url.username || url.password || url.search || url.hash) return null;
  try {
    const response = await (options.fetcher ?? fetch)(url, { method: 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5_000) });
    try { return response.ok ? parseQuotaReceiptHeaders(response.headers, options.clock?.() ?? now) : null; }
    finally { await response.body?.cancel().catch(() => undefined); }
  } catch { return null; }
}

/** Use the cheapest verified directional price to upper-bound planned tokens from the approved step budget. */
export function estimateCapacityTokens(reservedMicros: number, price?: TokenPrice): number | null {
  const leastPrice = Math.min(price?.inputMicrosPerMillionTokens ?? 0, price?.outputMicrosPerMillionTokens ?? 0);
  if (!Number.isSafeInteger(reservedMicros) || reservedMicros <= 0 || !Number.isSafeInteger(leastPrice) || leastPrice <= 0) return null;
  const numerator = BigInt(reservedMicros) * 1_000_000n;
  const result = (numerator + BigInt(leastPrice) - 1n) / BigInt(leastPrice);
  return result <= 1_000_000_000_000n ? Number(result) : null;
}

/** Generic ACP error text/codes, safety refusals and capability mismatches cannot prove quota exhaustion.
 * A verified adapter can relay an explicit structured account-window reset; never retain error payloads. */
export function quotaLimitError(error: unknown, now: Date): { scope: 'five-hour' | 'weekly'; resetAt: string } | null {
  if (typeof error !== 'object' || !error) return null;
  const data = (error as { data?: unknown }).data;
  if (typeof data !== 'object' || !data) return null;
  const receipt = data as Record<string, unknown>;
  if (receipt.type !== 'rate_limit_error' || receipt.status !== 429 || (receipt.scope !== 'five-hour' && receipt.scope !== 'weekly')) return null;
  const reset = timestamp(receipt.resetAt);
  const max = receipt.scope === 'five-hour' ? 5 * 60 * minute : 7 * 24 * 60 * minute;
  if (reset === null || reset <= +now || reset - +now > max) return null;
  return { scope: receipt.scope, resetAt: new Date(reset).toISOString() };
}

/** An authoritative account-window limit receipt overrides a local token-estimate
 * reset; a conflicting still-active authoritative hold or a later verified quota
 * reading remains conservative. Do not mistake a local estimate for a receipt. */
export function authoritativeLimitReset(source:'token-estimate'|'provider-reading',existing:Date,fullUntil:Date|null,reported:Date,now:Date):Date {
  const trustedPrior=fullUntil && +fullUntil>+now ? +fullUntil : -Infinity;
  return new Date(Math.max(+reported,trustedPrior,source==='provider-reading'?+existing:-Infinity));
}
