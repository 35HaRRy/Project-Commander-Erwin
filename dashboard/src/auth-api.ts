export interface DashboardAuthProvider {
  id: 'github' | 'google';
  name: string;
  enabled: boolean;
}

export interface DashboardAuthProvidersResponse {
  providers: DashboardAuthProvider[];
  publicRegistrationEnabled: boolean;
  emergencyLoginEnabled: boolean;
}

export interface DashboardAuthSession {
  kind: 'user';
  sessionId: string;
  csrfToken: string | null;
  authenticatedAt: string;
  freshUntil: string;
  isFresh: boolean;
  expiresAt: string | null;
  idleExpiresAt: string | null;
  user: {
    userId: string;
    email: string;
    displayName: string;
    globalRole: string | null;
    projectRoles: Record<string, string>;
  };
}

export interface ActiveSessionSummary {
  sessionId: string;
  provider: 'github' | 'google';
  createdAt: string;
  authenticatedAt: string;
  lastActiveAt: string;
  expiresAt: string;
  idleExpiresAt: string;
  userAgent: string | null;
  ipAddress: string | null;
  isCurrent: boolean;
}

let cachedCsrfToken: string | null = null;
let cachedIdentity: { sessionId: string; userId: string } | null = null;

export function setCachedCsrfToken(token: string | null): void {
  cachedCsrfToken = token;
  cachedIdentity = null;
}

export type AuthSessionProbe =
  | { status: 'authenticated'; session: DashboardAuthSession }
  | { status: 'unauthenticated' }
  | { status: 'unmounted' };

export async function probeAuthSession(): Promise<AuthSessionProbe> {
  const response = await fetch('/api/auth/session', { credentials: 'same-origin', cache: 'no-store' });
  if (response.status === 401) {
    setCachedCsrfToken(null);
    return { status: 'unauthenticated' };
  }
  if (response.status === 404) {
    setCachedCsrfToken(null);
    return { status: 'unmounted' };
  }
  const body = await response.json().catch(() => ({})) as Partial<DashboardAuthSession> & { message?: string };
  if (!response.ok) {
    throw new Error(typeof body.message === 'string' ? body.message : `Session check failed with HTTP ${response.status}`);
  }
  setCachedCsrfToken(null);
  if (body.kind === 'user' && typeof body.csrfToken === 'string'
      && typeof body.sessionId === 'string' && typeof body.user?.userId === 'string') {
    cachedCsrfToken = body.csrfToken;
    cachedIdentity = { sessionId: body.sessionId, userId: body.user.userId };
  }
  return body.kind === 'user'
    ? { status: 'authenticated', session: body as DashboardAuthSession }
    : { status: 'unauthenticated' };
}

export async function readAuthSession(): Promise<DashboardAuthSession | null> {
  const probe = await probeAuthSession();
  return probe.status === 'authenticated' ? probe.session : null;
}

export async function getCsrfToken(): Promise<string | null> {
  if (cachedCsrfToken) return cachedCsrfToken;
  const session = await readAuthSession();
  return session?.csrfToken ?? null;
}

/** Capture the exact session binding of the token sent with a decision. */
export function currentCsrfBinding(token: string | null) {
  return token && token === cachedCsrfToken && cachedIdentity ? { ...cachedIdentity } : null;
}

/** No decision may be retried in a different session or as another user. */
export async function refreshSameSessionCsrf(binding: { sessionId: string; userId: string } | null): Promise<string | null> {
  if (!binding) return null;
  setCachedCsrfToken(null);
  const session = await readAuthSession();
  if (!session || session.sessionId !== binding.sessionId || session.user.userId !== binding.userId) {
    setCachedCsrfToken(null);
    return null;
  }
  return session.csrfToken;
}

export async function readAuthProviders(): Promise<DashboardAuthProvidersResponse> {
  const response = await fetch('/api/auth/providers', { credentials: 'same-origin' });
  const body = await response.json().catch(() => ({})) as DashboardAuthProvidersResponse & { message?: string };
  if (!response.ok) {
    throw new Error(typeof body.message === 'string' ? body.message : `Failed to load providers (HTTP ${response.status})`);
  }
  return body;
}

export async function listActiveSessions(): Promise<ActiveSessionSummary[]> {
  const response = await fetch('/api/auth/sessions', { credentials: 'same-origin' });
  const body = await response.json().catch(() => ({})) as { sessions?: ActiveSessionSummary[]; message?: string };
  if (!response.ok) {
    throw new Error(typeof body.message === 'string' ? body.message : `Failed to load active sessions (HTTP ${response.status})`);
  }
  return body.sessions ?? [];
}

export async function revokeActiveSession(sessionId: string): Promise<void> {
  const csrf = await getCsrfToken();
  const response = await fetch(`/api/auth/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: csrf ? { 'x-csrf-token': csrf } : {},
  });
  const body = await response.json().catch(() => ({})) as { message?: string };
  if (!response.ok) {
    throw new Error(typeof body.message === 'string' ? body.message : `Failed to revoke session (HTTP ${response.status})`);
  }
}

export async function signOut(): Promise<void> {
  const csrf = await getCsrfToken();
  const response = await fetch('/api/auth/logout', {
    method: 'POST',
    credentials: 'same-origin',
    headers: csrf ? { 'x-csrf-token': csrf } : {},
  });
  setCachedCsrfToken(null);
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { message?: string };
    throw new Error(typeof body.message === 'string' ? body.message : `Sign-out failed (HTTP ${response.status})`);
  }
}
