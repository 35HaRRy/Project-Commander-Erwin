import type { FastifyRequest } from 'fastify';

export const localPublicOrigin = 'http://127.0.0.1:3000';

/** The origin is configuration, not a URL inferred from Host, Forwarded or an incoming request.
 * Production Caddy listens on standard HTTPS and must be given a DNS host eligible for TLS.
 * A local/test loopback origin may use HTTP and an explicit port. */
export function configuredPublicOrigin(value: string | undefined, production = false): string {
  const raw = value ?? (production ? '' : localPublicOrigin);
  const url = URL.parse(raw);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url?.hostname ?? '');
  const dnsName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
  const isDnsHost = !!url && dnsName.test(url.hostname) && /[a-z]/.test(url.hostname.split('.').at(-1) ?? '');
  if (!url || url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || (raw !== url.origin && (production || raw !== url.origin + '/'))
    || (production ? url.protocol !== 'https:' || !isDnsHost || !!url.port || loopback
      : url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw new Error('PC_ERWIN_PUBLIC_API_URL must be a canonical HTTPS DNS origin (standard port in production); HTTP is only for local loopback. No path, credentials, query or fragment.');
  }
  return url.origin;
}

export function canonicalBrowserTransport(request: FastifyRequest, publicOrigin: string): boolean {
  const url = new URL(publicOrigin);
  // Fastify derives protocol and host only from the real socket or a configured trusted peer.
  // Reject ambiguous chains even if the last value would otherwise match the expected origin.
  const forwardedProto = request.headers['x-forwarded-proto'];
  const forwardedHost = request.headers['x-forwarded-host'];
  return request.protocol === url.protocol.slice(0, -1) && request.host === url.host
    && (forwardedProto === undefined || forwardedProto === url.protocol.slice(0, -1))
    && (forwardedHost === undefined || forwardedHost === url.host);
}

/** No trace token, credentials, or caller-selected base URL. Authorization occurs on the
 * Task detail API after the browser signs in. */
export function taskDetailUrl(publicOrigin: string, key: { jiraKey: string; run: number }): string {
  const origin = configuredPublicOrigin(publicOrigin);
  if (!/^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$/.test(key.jiraKey)
    || !Number.isSafeInteger(key.run) || key.run < 1 || key.run > 2_147_483_647) {
    throw new Error('Invalid Task detail identity');
  }
  return origin + '/dashboard/tasks/' + encodeURIComponent(key.jiraKey) + '/' + key.run;
}
