import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const authRoles = ['viewer', 'operator', 'admin', 'owner'] as const;
export type AuthRole = (typeof authRoles)[number];

export const authProviders = ['github', 'google'] as const;
export type AuthProvider = (typeof authProviders)[number];

export const serviceScopes = [
  'api:read',
  'api:write',
  'maintenance:read',
  'maintenance:write',
  'backup-alert:deliver',
  'control:kill-switch',
  'auth:admin',
] as const;
export type ServiceScope = (typeof serviceScopes)[number];

export const SESSION_COOKIE_NAME = 'erwin_session';
export const SESSION_IDLE_TIMEOUT_MS = 60 * 60 * 1000;
export const SESSION_MAX_LIFETIME_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_FRESH_AUTH_WINDOW_MS = 15 * 60 * 1000;
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

const roleRank: Record<AuthRole, number> = {
  viewer: 1,
  operator: 2,
  admin: 3,
  owner: 4,
};

export interface AuthUserRecord {
  userId: string;
  email: string;
  displayName: string;
  status: 'active' | 'disabled';
  globalRole: AuthRole | null;
  projectRoles: Record<string, AuthRole>;
  githubUserId: string | null;
  githubLogin: string | null;
  googleSub: string | null;
  slackTeamId: string | null;
  slackUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AuthSessionRecord {
  sessionId: string;
  userId: string;
  provider: AuthProvider;
  csrfToken: string;
  createdAt: string;
  authenticatedAt: string;
  lastActiveAt: string;
  expiresAt: string;
  revokedAt: string | null;
  userAgent?: string | null;
  ipAddress?: string | null;
}

export interface ServiceTokenRecord {
  tokenId: string;
  name: string;
  role: AuthRole;
  scopes: ServiceScope[];
  projectKeys: string[] | null;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

export interface UserPrincipal {
  kind: 'user';
  userId: string;
  email: string;
  displayName: string;
  actor: string;
  globalRole: AuthRole | null;
  projectRoles: Record<string, AuthRole>;
  sessionId: string;
  csrfToken?: string;
  authenticatedAt: string;
  expiresAt?: string;
  lastActiveAt?: string;
}

export interface ServicePrincipal {
  kind: 'service';
  tokenId: string;
  name: string;
  actor: string;
  role: AuthRole;
  scopes: ServiceScope[];
  projectKeys: string[] | null;
  expiresAt?: string | null;
}

export type AuthPrincipal = UserPrincipal | ServicePrincipal;

export interface EnvServiceTokenEntry {
  tokenHash: string;
  principal: ServicePrincipal;
}

export function isAuthRole(value: unknown): value is AuthRole {
  return typeof value === 'string' && (authRoles as readonly string[]).includes(value);
}

export function isServiceScope(value: unknown): value is ServiceScope {
  return typeof value === 'string' && (serviceScopes as readonly string[]).includes(value);
}

export function roleAtLeast(actual: AuthRole | null, required: AuthRole): boolean {
  return actual !== null && roleRank[actual] >= roleRank[required];
}

function maxRole(a: AuthRole | null, b: AuthRole | null): AuthRole | null {
  if (!a) return b;
  if (!b) return a;
  return roleRank[a] >= roleRank[b] ? a : b;
}

export function projectKeyFromJiraKey(jiraKey: string): string {
  return jiraKey.split('-', 1)[0];
}

export function effectiveRole(principal: AuthPrincipal, projectKey?: string | null): AuthRole | null {
  if (principal.kind === 'service') {
    if (!projectKey) {
      return principal.projectKeys === null ? principal.role : null;
    }
    if (principal.projectKeys === null || principal.projectKeys.includes(projectKey)) {
      return principal.role;
    }
    return null;
  }
  if (!projectKey) {
    return principal.globalRole;
  }
  const projectRole = principal.projectRoles[projectKey] ?? null;
  return maxRole(principal.globalRole, projectRole);
}

export function hasProjectPermission(
  principal: AuthPrincipal,
  requiredRole: AuthRole,
  projectKey?: string | null,
): boolean {
  return roleAtLeast(effectiveRole(principal, projectKey), requiredRole);
}

export function hasAnyProjectPermission(principal: AuthPrincipal, requiredRole: AuthRole): boolean {
  if (principal.kind === 'service') {
    return roleAtLeast(principal.role, requiredRole);
  }
  if (roleAtLeast(principal.globalRole, requiredRole)) return true;
  return Object.values(principal.projectRoles).some((role) => roleAtLeast(role, requiredRole));
}

export function hasGlobalPermission(principal: AuthPrincipal, requiredRole: AuthRole): boolean {
  if (principal.kind === 'service') {
    return principal.projectKeys === null && roleAtLeast(principal.role, requiredRole);
  }
  return roleAtLeast(principal.globalRole, requiredRole);
}

export function authorizedProjectSet(principal: AuthPrincipal, minimumRole: AuthRole = 'viewer'): 'all' | Set<string> {
  if (principal.kind === 'service') {
    if (!roleAtLeast(principal.role, minimumRole)) return new Set();
    return principal.projectKeys === null ? 'all' : new Set(principal.projectKeys);
  }
  if (roleAtLeast(principal.globalRole, minimumRole)) return 'all';
  const projects = new Set<string>();
  for (const [projectKey, role] of Object.entries(principal.projectRoles)) {
    if (roleAtLeast(role, minimumRole)) projects.add(projectKey);
  }
  return projects;
}

export function canGrantRole(
  principal: AuthPrincipal,
  targetRole: AuthRole,
  projectKey: string | null,
): boolean {
  if (targetRole === 'owner') {
    if (projectKey === null) return hasGlobalPermission(principal, 'owner');
    return hasProjectPermission(principal, 'owner', projectKey);
  }
  if (projectKey === null) {
    return hasGlobalPermission(principal, 'admin');
  }
  return hasProjectPermission(principal, 'admin', projectKey);
}

export function hasScope(principal: AuthPrincipal, scope: ServiceScope): boolean {
  if (principal.kind === 'user') return true;
  return principal.scopes.includes(scope);
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generateOpaqueToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function constantTimeEqual(actual: string | undefined | null, expected: string | undefined | null): boolean {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !actual || !expected) return false;
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function constantTimeHashEqual(rawCandidate: string | undefined | null, expectedHexHash: string): boolean {
  if (typeof rawCandidate !== 'string' || !rawCandidate || !/^[a-f0-9]{64}$/.test(expectedHexHash)) return false;
  const actualHash = Buffer.from(hashToken(rawCandidate), 'hex');
  const expectedHash = Buffer.from(expectedHexHash, 'hex');
  return actualHash.length === expectedHash.length && timingSafeEqual(actualHash, expectedHash);
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) cookies[key] = decodeURIComponent(value);
  }
  return cookies;
}

export function formatSessionCookie(
  token: string,
  options: { secure: boolean; maxAgeSeconds?: number },
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${options.maxAgeSeconds ?? Math.floor(SESSION_MAX_LIFETIME_MS / 1000)}`,
  ];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

export function formatClearSessionCookie(secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function isSessionActive(
  session: Pick<AuthSessionRecord, 'lastActiveAt' | 'expiresAt' | 'revokedAt'>,
  nowMs: number,
  idleTimeoutMs = SESSION_IDLE_TIMEOUT_MS,
): boolean {
  if (session.revokedAt) return false;
  const expiresMs = Date.parse(session.expiresAt);
  const lastActiveMs = Date.parse(session.lastActiveAt);
  if (!Number.isFinite(expiresMs) || !Number.isFinite(lastActiveMs)) return false;
  if (nowMs > expiresMs) return false;
  if (nowMs - lastActiveMs > idleTimeoutMs) return false;
  return true;
}

export function isSessionFresh(
  authenticatedAt: string,
  nowMs: number,
  freshWindowMs = DEFAULT_FRESH_AUTH_WINDOW_MS,
): boolean {
  const authMs = Date.parse(authenticatedAt);
  if (!Number.isFinite(authMs)) return false;
  return nowMs - authMs <= freshWindowMs;
}

export function sessionIdleExpiresAt(lastActiveAt: string, expiresAt: string, idleTimeoutMs = SESSION_IDLE_TIMEOUT_MS): string {
  const idleMs = Date.parse(lastActiveAt) + idleTimeoutMs;
  const maxMs = Date.parse(expiresAt);
  return new Date(Math.min(idleMs, maxMs)).toISOString();
}

export function extractBearerToken(authorization: string | undefined): string | null {
  if (typeof authorization !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  return match ? match[1] : null;
}

export function parseEnvServiceTokens(rawJson: string | undefined): ServicePrincipal[] {
  return parseEnvServiceTokenEntries(rawJson).map((entry) => entry.principal);
}

export function parseEnvServiceTokenEntries(rawJson: string | undefined): EnvServiceTokenEntry[] {
  if (!rawJson?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('ERWIN_SERVICE_TOKENS must be a valid JSON array.');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('ERWIN_SERVICE_TOKENS must be a JSON array.');
  }
  const entries: EnvServiceTokenEntry[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Each ERWIN_SERVICE_TOKENS entry must be an object.');
    }
    const candidate = item as Record<string, unknown>;
    const id = typeof candidate.id === 'string' && candidate.id.trim() ? candidate.id.trim() : null;
    const name = typeof candidate.name === 'string' && candidate.name.trim() ? candidate.name.trim() : id;
    const token = typeof candidate.token === 'string' && candidate.token.trim().length >= 8 ? candidate.token.trim() : null;
    const role = isAuthRole(candidate.role) ? candidate.role : null;
    const scopes = Array.isArray(candidate.scopes) && candidate.scopes.length > 0 && candidate.scopes.every(isServiceScope)
      ? candidate.scopes
      : null;
    const projectKeys = candidate.projectKeys === undefined || candidate.projectKeys === null
      ? null
      : Array.isArray(candidate.projectKeys) && candidate.projectKeys.every((key) => typeof key === 'string' && /^[A-Z][A-Z0-9_]{0,39}$/.test(key))
        ? candidate.projectKeys
        : undefined;
    if (!id || !name || !token || !role || !scopes || projectKeys === undefined) {
      throw new Error(`Invalid ERWIN_SERVICE_TOKENS entry for ${id ?? 'unknown'}.`);
    }
    entries.push({
      tokenHash: hashToken(token),
      principal: {
        kind: 'service',
        tokenId: id,
        name,
        actor: `service:${name}`,
        role,
        scopes,
        projectKeys,
        expiresAt: typeof candidate.expiresAt === 'string' ? candidate.expiresAt : null,
      },
    });
  }
  return entries;
}

export function matchEnvServiceToken(
  rawToken: string,
  entries: readonly EnvServiceTokenEntry[],
  nowMs: number,
): ServicePrincipal | null {
  for (const entry of entries) {
    if (constantTimeHashEqual(rawToken, entry.tokenHash)) {
      if (entry.principal.expiresAt && nowMs > Date.parse(entry.principal.expiresAt)) {
        return null;
      }
      return entry.principal;
    }
  }
  return null;
}
