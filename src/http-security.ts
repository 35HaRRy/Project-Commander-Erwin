import { isIP } from 'node:net';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { auditIngress, type IngressAudit } from './webhook-delivery';

export function allowUnsignedJiraEditsForTest(env: NodeJS.ProcessEnv): boolean {
  const mode = env.ERWIN_DEPLOYMENT_MODE?.trim().toLowerCase();
  return (mode === 'test' || mode === 'development')
    && env.ERWIN_ALLOW_UNSIGNED_JIRA_EDITS === 'true' && !env.JIRA_WEBHOOK_SECRET?.trim();
}

/** No blanket trust: accept only an explicit list of proxy addresses/CIDRs, never a
 * request's own Forwarded header or a hop count chosen by an external caller. */
export function trustedHttpProxies(env: NodeJS.ProcessEnv): false | string[] {
  const configured = env.ERWIN_TRUSTED_HTTP_PROXIES?.trim();
  if (!configured) return false;
  const proxies = configured.split(',').map(v => v.trim());
  for (const entry of proxies) {
    const [ip, prefix, ...extra] = entry.split('/');
    const family = isIP(ip);
    if (!family || extra.length || (prefix !== undefined
      && (!/^\d+$/.test(prefix) || Number(prefix) < 1 || Number(prefix) > (family === 4 ? 32 : 128)))) {
      throw new Error('ERWIN_TRUSTED_HTTP_PROXIES must list explicit trusted proxy IP addresses or non-global CIDRs');
    }
  }
  return proxies;
}

// JS is never inline/eval-enabled. The dashboard intentionally uses dynamic style attributes
// (health bars and budget graphs), so allow inline styles, not inline scripts.
const contentSecurityPolicy = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:", "font-src 'self' data:", "connect-src 'self'",
  "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'", "form-action 'self'",
].join('; ') + ';';

type RateGroup = 'jira' | 'slack' | 'auth' | 'read' | 'write';
const defaults: Record<RateGroup, number> = { jira: 240, slack: 120, auth: 60, read: 1800, write: 600 };
const windowMs = 60_000;
const maxClients = 4096;
interface Bucket { tokens: number; updatedAt: number }

function rateGroup(request: FastifyRequest): RateGroup | null {
  // Use Fastify's matched route, not attacker-chosen query strings/encoding/IDs.
  const path = request.routeOptions.url ?? request.url.split('?', 1)[0];
  if (path === '/webhooks/jira') return 'jira';
  if (path === '/webhooks/slack/decisions') return 'slack';
  if (path.startsWith('/api/auth/')) return 'auth';
  if (request.method === 'GET' || request.method === 'HEAD') {
    if (path === '/health/live' || path === '/maintenance/health/live' || path === '/dashboard' || path.startsWith('/dashboard/')) return null;
    return 'read';
  }
  return 'write';
}

interface HttpSecurityOptions {
  now?: () => number;
  limits?: Partial<Record<RateGroup, number>>;
  audit?: IngressAudit;
}

/** Bounded per-instance ingress limiter, before JSON/form parsing or DB/auth/dispatch work.
 * Limits are separate by endpoint class, keyed by the verified proxy/client address;
 * total class capacity prevents unbounded rotating-IP traffic. */
export function registerHttpSecurity(app: FastifyInstance, options: HttpSecurityOptions = {}): void {
  const limits = { ...defaults, ...options.limits };
  const now = options.now ?? (() => performance.now());
  const clients = new Map<string, Bucket>();
  const aggregate = new Map<RateGroup, Bucket>();
  const refill = (bucket: Bucket, max: number, timestamp: number) => {
    bucket.tokens = Math.min(max, bucket.tokens + Math.max(0, timestamp - bucket.updatedAt) * max / windowMs);
    bucket.updatedAt = timestamp;
    return bucket;
  };
  function take(group: RateGroup, ip: string, timestamp: number): number {
    const limit = limits[group];
    const globalLimit = limit * 8;
    const global = refill(aggregate.get(group) ?? { tokens: globalLimit, updatedAt: timestamp }, globalLimit, timestamp);
    aggregate.set(group, global);
    const key = `${group}:${ip}`;
    let client = clients.get(key);
    if (!client) {
      if (clients.size >= maxClients) {
        for (const [id, bucket] of clients) {
          if (timestamp - bucket.updatedAt >= windowMs) clients.delete(id);
        }
      }
      if (clients.size >= maxClients) return 60;
      client = { tokens: limit, updatedAt: timestamp };
      clients.set(key, client);
    }
    refill(client, limit, timestamp);
    if (client.tokens < 1 || global.tokens < 1) {
      return Math.max(1, Math.ceil(Math.max((1 - client.tokens) / limit, (1 - global.tokens) / globalLimit) * windowMs / 1000));
    }
    client.tokens--;
    global.tokens--;
    return 0;
  }
  app.addHook('onRequest', async (request, reply) => {
    reply.header('content-security-policy', contentSecurityPolicy)
      .header('x-frame-options', 'DENY')
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer');
    // Fastify honors X-Forwarded-Proto only from a trusted peer (configured above).
    if (request.protocol === 'https') reply.header('strict-transport-security', 'max-age=31536000');
    const group = rateGroup(request);
    if (!group) return;
    const retryAfter = take(group, request.ip || 'unknown', now());
    if (retryAfter) {
      auditIngress(options.audit, { endpoint: group, outcome: 'throttled' });
      return reply.code(429).header('retry-after', String(retryAfter)).send({ message: 'Too many requests' });
    }
  });
}
