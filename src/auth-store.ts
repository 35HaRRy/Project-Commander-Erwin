import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import {
  OAUTH_STATE_TTL_MS,
  SESSION_IDLE_TIMEOUT_MS,
  SESSION_MAX_LIFETIME_MS,
  constantTimeHashEqual,
  generateOpaqueToken,
  hashToken,
  isSessionActive,
  type AuthProvider,
  type AuthRole,
  type AuthSessionRecord,
  type AuthUserRecord,
  type ServicePrincipal,
  type ServiceScope,
  type ServiceTokenRecord,
} from './auth';

export interface CreateUserInput {
  userId?: string;
  email: string;
  displayName: string;
  status?: 'active' | 'disabled';
  globalRole?: AuthRole | null;
  projectRoles?: Record<string, AuthRole>;
  githubUserId?: string | null;
  githubLogin?: string | null;
  googleSub?: string | null;
  slackTeamId?: string | null;
  slackUserId?: string | null;
  grantedBy?: string;
}

export interface OAuthStateRecord {
  provider: AuthProvider;
  redirectTo: string;
  codeVerifier: string;
  reauthSessionId: string | null;
  expiresAt: string;
}

export interface CreatedSessionResult {
  session: AuthSessionRecord;
  rawToken: string;
}

export interface ActiveSessionLookup {
  session: AuthSessionRecord;
  user: AuthUserRecord;
}

export interface CreateServiceTokenInput {
  tokenId?: string;
  name: string;
  role: AuthRole;
  scopes: ServiceScope[];
  projectKeys?: string[] | null;
  createdBy: string;
  expiresAt?: string | null;
}

export interface AuthStore {
  createUser(input: CreateUserInput): Promise<AuthUserRecord>;
  getUserById(userId: string): Promise<AuthUserRecord | null>;
  getUserByEmail(email: string): Promise<AuthUserRecord | null>;
  findUserByProvider(
    provider: AuthProvider,
    providerUserId: string,
    email: string,
    verifiedEmails?: readonly string[],
  ): Promise<AuthUserRecord | null>;
  findUserBySlack(teamId: string, slackUserId: string): Promise<AuthUserRecord | null>;
  linkProviderIdentity(userId: string, provider: AuthProvider, providerUserId: string, login?: string): Promise<AuthUserRecord>;
  listUsers(): Promise<AuthUserRecord[]>;
  updateUserRoles(input: {
    userId: string;
    globalRole?: AuthRole | null;
    projectRoles?: Record<string, AuthRole | null>;
    grantedBy: string;
  }): Promise<AuthUserRecord | null>;
  disableUser(userId: string, actor: string): Promise<AuthUserRecord | null>;
  createSession(input: {
    userId: string;
    provider: AuthProvider;
    userAgent?: string | null;
    ipAddress?: string | null;
  }): Promise<CreatedSessionResult>;
  readActiveSessionByToken(rawToken: string, options?: { touch?: boolean }): Promise<ActiveSessionLookup | null>;
  refreshSessionAuth(sessionId: string, expectedUserId: string): Promise<AuthSessionRecord | null>;
  listUserSessions(userId: string): Promise<AuthSessionRecord[]>;
  revokeSession(sessionId: string, options?: { userId?: string }): Promise<boolean>;
  revokeAllUserSessions(userId: string): Promise<number>;
  createOAuthState(input: {
    provider: AuthProvider;
    redirectTo: string;
    codeVerifier: string;
    reauthSessionId?: string | null;
  }): Promise<{ state: string; expiresAt: string }>;
  consumeOAuthState(provider: AuthProvider, state: string): Promise<OAuthStateRecord | null>;
  createServiceToken(input: CreateServiceTokenInput): Promise<{ record: ServiceTokenRecord; rawToken: string }>;
  authenticateServiceToken(rawToken: string): Promise<ServicePrincipal | null>;
  listServiceTokens(): Promise<ServiceTokenRecord[]>;
  revokeServiceToken(tokenId: string): Promise<boolean>;
  recordAuditEvent(input: {
    actor: string;
    action: string;
    targetType: string;
    targetId: string;
    detail?: Record<string, unknown>;
  }): Promise<void>;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,39}$/;

function assertValidProjectKeys(projectRoles: Record<string, AuthRole | null> | undefined): void {
  if (!projectRoles) return;
  for (const projectKey of Object.keys(projectRoles)) {
    if (!PROJECT_KEY_PATTERN.test(projectKey)) {
      throw new Error(`Invalid project key: ${projectKey}`);
    }
  }
}

interface UserRow {
  user_id: string;
  email: string;
  display_name: string;
  status: 'active' | 'disabled';
  global_role: AuthRole | null;
  github_user_id: string | null;
  github_login: string | null;
  google_sub: string | null;
  slack_team_id: string | null;
  slack_user_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ProjectRoleRow {
  user_id: string;
  project_key: string;
  role: AuthRole;
}

interface SessionRow {
  session_id: string;
  token_hash: string;
  csrf_token: string;
  user_id: string;
  provider: AuthProvider;
  created_at: Date | string;
  authenticated_at: Date | string;
  last_active_at: Date | string;
  expires_at: Date | string;
  revoked_at: Date | string | null;
  user_agent: string | null;
  ip_address: string | null;
}

interface ServiceTokenRow {
  token_id: string;
  name: string;
  token_hash: string;
  role: AuthRole;
  scopes: ServiceScope[];
  project_keys: string[] | null;
  created_by: string;
  created_at: Date | string;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
  last_used_at: Date | string | null;
}

function mapSessionRow(row: SessionRow): AuthSessionRecord {
  return {
    sessionId: row.session_id,
    userId: row.user_id,
    provider: row.provider,
    csrfToken: row.csrf_token,
    createdAt: iso(row.created_at),
    authenticatedAt: iso(row.authenticated_at),
    lastActiveAt: iso(row.last_active_at),
    expiresAt: iso(row.expires_at),
    revokedAt: row.revoked_at ? iso(row.revoked_at) : null,
    userAgent: row.user_agent,
    ipAddress: row.ip_address,
  };
}

function mapUserRow(row: UserRow, projectRoles: Record<string, AuthRole>): AuthUserRecord {
  return {
    userId: row.user_id,
    email: row.email,
    displayName: row.display_name,
    status: row.status,
    globalRole: row.global_role,
    projectRoles,
    githubUserId: row.github_user_id,
    githubLogin: row.github_login,
    googleSub: row.google_sub,
    slackTeamId: row.slack_team_id,
    slackUserId: row.slack_user_id,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapServiceTokenRow(row: ServiceTokenRow): ServiceTokenRecord {
  return {
    tokenId: row.token_id,
    name: row.name,
    role: row.role,
    scopes: row.scopes,
    projectKeys: row.project_keys,
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
    expiresAt: row.expires_at ? iso(row.expires_at) : null,
    revokedAt: row.revoked_at ? iso(row.revoked_at) : null,
    lastUsedAt: row.last_used_at ? iso(row.last_used_at) : null,
  };
}

export function pgAuthStore(pool: Pool, now: () => Date = () => new Date()): AuthStore {
  async function loadProjectRoles(userIds: string[]): Promise<Map<string, Record<string, AuthRole>>> {
    const map = new Map<string, Record<string, AuthRole>>();
    if (userIds.length === 0) return map;
    const { rows } = await pool.query<ProjectRoleRow>(
      'SELECT user_id, project_key, role FROM auth_project_roles WHERE user_id = ANY($1::text[])',
      [userIds],
    );
    for (const row of rows) {
      const existing = map.get(row.user_id) ?? {};
      existing[row.project_key] = row.role;
      map.set(row.user_id, existing);
    }
    return map;
  }

  async function hydrateUser(row: UserRow | undefined): Promise<AuthUserRecord | null> {
    if (!row) return null;
    const rolesMap = await loadProjectRoles([row.user_id]);
    return mapUserRow(row, rolesMap.get(row.user_id) ?? {});
  }

  return {
    async createUser(input) {
      assertValidProjectKeys(input.projectRoles);
      const userId = input.userId?.trim() || `user-${randomUUID()}`;
      const email = normalizeEmail(input.email);
      const status = input.status ?? 'active';
      const current = now();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query<UserRow>(
          `INSERT INTO auth_users
             (user_id, email, display_name, status, global_role, github_user_id, github_login, google_sub, slack_team_id, slack_user_id, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
           RETURNING *`,
          [
            userId,
            email,
            input.displayName.trim(),
            status,
            input.globalRole ?? null,
            input.githubUserId ?? null,
            input.githubLogin ?? null,
            input.googleSub ?? null,
            input.slackTeamId ?? null,
            input.slackUserId ?? null,
            current,
          ],
        );
        const projectRoles: Record<string, AuthRole> = {};
        if (input.projectRoles) {
          for (const [projectKey, role] of Object.entries(input.projectRoles)) {
            await client.query(
              `INSERT INTO auth_project_roles (user_id, project_key, role, granted_by, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $5)
               ON CONFLICT (user_id, project_key) DO UPDATE SET role = EXCLUDED.role, granted_by = EXCLUDED.granted_by, updated_at = EXCLUDED.updated_at`,
              [userId, projectKey, role, input.grantedBy ?? 'system', current],
            );
            projectRoles[projectKey] = role;
          }
        }
        await client.query('COMMIT');
        return mapUserRow(rows[0], projectRoles);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    async getUserById(userId) {
      const { rows } = await pool.query<UserRow>('SELECT * FROM auth_users WHERE user_id = $1', [userId]);
      return hydrateUser(rows[0]);
    },

    async getUserByEmail(email) {
      const { rows } = await pool.query<UserRow>('SELECT * FROM auth_users WHERE email = $1', [normalizeEmail(email)]);
      return hydrateUser(rows[0]);
    },

    async findUserByProvider(provider, providerUserId, email, verifiedEmails) {
      const column = provider === 'github' ? 'github_user_id' : 'google_sub';
      const byProvider = await pool.query<UserRow>(`SELECT * FROM auth_users WHERE ${column} = $1`, [providerUserId]);
      if (byProvider.rows[0]) return hydrateUser(byProvider.rows[0]);
      const candidates = [...new Set([email, ...(verifiedEmails ?? [])].map(normalizeEmail).filter(Boolean))];
      for (const candidate of candidates) {
        const byEmail = await pool.query<UserRow>(
          `SELECT * FROM auth_users WHERE email = $1 AND ${column} IS NULL`,
          [candidate],
        );
        if (byEmail.rows[0]) return hydrateUser(byEmail.rows[0]);
      }
      return null;
    },

    async findUserBySlack(teamId, slackUserId) {
      const { rows } = await pool.query<UserRow>(
        'SELECT * FROM auth_users WHERE slack_team_id = $1 AND slack_user_id = $2',
        [teamId, slackUserId],
      );
      return hydrateUser(rows[0]);
    },

    async linkProviderIdentity(userId, provider, providerUserId, login) {
      const current = now();
      const query = provider === 'github'
        ? 'UPDATE auth_users SET github_user_id = $2, github_login = COALESCE($3, github_login), updated_at = $4 WHERE user_id = $1 RETURNING *'
        : 'UPDATE auth_users SET google_sub = $2, updated_at = $4 WHERE user_id = $1 RETURNING *';
      const { rows } = await pool.query<UserRow>(query, [userId, providerUserId, login ?? null, current]);
      const user = await hydrateUser(rows[0]);
      if (!user) throw new Error(`User ${userId} not found`);
      return user;
    },

    async listUsers() {
      const { rows } = await pool.query<UserRow>('SELECT * FROM auth_users ORDER BY email ASC');
      const rolesMap = await loadProjectRoles(rows.map((row) => row.user_id));
      return rows.map((row) => mapUserRow(row, rolesMap.get(row.user_id) ?? {}));
    },

    async updateUserRoles(input) {
      assertValidProjectKeys(input.projectRoles);
      const current = now();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        if (input.globalRole !== undefined) {
          const updated = await client.query<UserRow>(
            'UPDATE auth_users SET global_role = $2, updated_at = $3 WHERE user_id = $1 RETURNING *',
            [input.userId, input.globalRole, current],
          );
          if (!updated.rows[0]) {
            await client.query('ROLLBACK');
            return null;
          }
        } else {
          const exists = await client.query<UserRow>('SELECT * FROM auth_users WHERE user_id = $1', [input.userId]);
          if (!exists.rows[0]) {
            await client.query('ROLLBACK');
            return null;
          }
        }
        if (input.projectRoles) {
          for (const [projectKey, role] of Object.entries(input.projectRoles)) {
            if (role === null) {
              await client.query('DELETE FROM auth_project_roles WHERE user_id = $1 AND project_key = $2', [input.userId, projectKey]);
            } else {
              await client.query(
                `INSERT INTO auth_project_roles (user_id, project_key, role, granted_by, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, $5, $5)
                 ON CONFLICT (user_id, project_key) DO UPDATE SET role = EXCLUDED.role, granted_by = EXCLUDED.granted_by, updated_at = EXCLUDED.updated_at`,
                [input.userId, projectKey, role, input.grantedBy, current],
              );
            }
          }
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      return this.getUserById(input.userId);
    },

    async disableUser(userId, actor) {
      const current = now();
      const { rows } = await pool.query<UserRow>(
        `UPDATE auth_users SET status = 'disabled', updated_at = $2 WHERE user_id = $1 RETURNING *`,
        [userId, current],
      );
      if (!rows[0]) return null;
      await pool.query('UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, $2) WHERE user_id = $1', [userId, current]);
      await this.recordAuditEvent({
        actor,
        action: 'user.disabled',
        targetType: 'user',
        targetId: userId,
      });
      return hydrateUser(rows[0]);
    },

    async createSession(input) {
      const current = now();
      const sessionId = randomUUID();
      const rawToken = generateOpaqueToken(32);
      const tokenHash = hashToken(rawToken);
      const csrfToken = generateOpaqueToken(32);
      const expiresAt = new Date(current.getTime() + SESSION_MAX_LIFETIME_MS);
      const { rows } = await pool.query<SessionRow>(
        `INSERT INTO auth_sessions
           (session_id, token_hash, csrf_token, user_id, provider, created_at, authenticated_at, last_active_at, expires_at, user_agent, ip_address)
         VALUES ($1, $2, $3, $4, $5, $6, $6, $6, $7, $8, $9)
         RETURNING *`,
        [
          sessionId,
          tokenHash,
          csrfToken,
          input.userId,
          input.provider,
          current,
          expiresAt,
          input.userAgent?.slice(0, 300) ?? null,
          input.ipAddress?.slice(0, 100) ?? null,
        ],
      );
      return { session: mapSessionRow(rows[0]), rawToken };
    },

    async readActiveSessionByToken(rawToken, options) {
      const tokenHash = hashToken(rawToken);
      const { rows } = await pool.query<SessionRow>('SELECT * FROM auth_sessions WHERE token_hash = $1', [tokenHash]);
      const row = rows[0];
      if (!row || !constantTimeHashEqual(rawToken, row.token_hash)) return null;
      const current = now();
      const session = mapSessionRow(row);
      if (!isSessionActive(session, current.getTime(), SESSION_IDLE_TIMEOUT_MS)) return null;
      const user = await this.getUserById(session.userId);
      if (!user || user.status !== 'active') return null;
      if (options?.touch !== false) {
        await pool.query('UPDATE auth_sessions SET last_active_at = $2 WHERE session_id = $1', [session.sessionId, current]);
        session.lastActiveAt = current.toISOString();
      }
      return { session, user };
    },

    async refreshSessionAuth(sessionId, expectedUserId) {
      const current = now();
      const { rows } = await pool.query<SessionRow>(
        `UPDATE auth_sessions
         SET authenticated_at = $2, last_active_at = $2
         WHERE session_id = $1 AND user_id = $3 AND revoked_at IS NULL AND expires_at > $2
         RETURNING *`,
        [sessionId, current, expectedUserId],
      );
      return rows[0] ? mapSessionRow(rows[0]) : null;
    },

    async listUserSessions(userId) {
      const current = now();
      const { rows } = await pool.query<SessionRow>(
        'SELECT * FROM auth_sessions WHERE user_id = $1 AND revoked_at IS NULL ORDER BY last_active_at DESC',
        [userId],
      );
      return rows.map(mapSessionRow).filter((session) => isSessionActive(session, current.getTime()));
    },

    async revokeSession(sessionId, options) {
      const current = now();
      const result = options?.userId
        ? await pool.query(
          'UPDATE auth_sessions SET revoked_at = $3 WHERE session_id = $1 AND user_id = $2 AND revoked_at IS NULL',
          [sessionId, options.userId, current],
        )
        : await pool.query(
          'UPDATE auth_sessions SET revoked_at = $2 WHERE session_id = $1 AND revoked_at IS NULL',
          [sessionId, current],
        );
      return (result.rowCount ?? 0) > 0;
    },

    async revokeAllUserSessions(userId) {
      const current = now();
      const result = await pool.query(
        'UPDATE auth_sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL',
        [userId, current],
      );
      return result.rowCount ?? 0;
    },

    async createOAuthState(input) {
      const current = now();
      const state = generateOpaqueToken(32);
      const stateHash = hashToken(state);
      const expiresAt = new Date(current.getTime() + OAUTH_STATE_TTL_MS);
      await pool.query(
        `INSERT INTO auth_oauth_states (state_hash, provider, redirect_to, code_verifier, reauth_session_id, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [stateHash, input.provider, input.redirectTo, input.codeVerifier, input.reauthSessionId ?? null, current, expiresAt],
      );
      return { state, expiresAt: expiresAt.toISOString() };
    },

    async consumeOAuthState(provider, state) {
      const current = now();
      const stateHash = hashToken(state);
      const { rows } = await pool.query<{
        provider: AuthProvider;
        redirect_to: string;
        code_verifier: string;
        reauth_session_id: string | null;
        expires_at: Date | string;
      }>(
        `UPDATE auth_oauth_states
         SET consumed_at = $3
         WHERE state_hash = $1 AND provider = $2 AND consumed_at IS NULL AND expires_at > $3
         RETURNING provider, redirect_to, code_verifier, reauth_session_id, expires_at`,
        [stateHash, provider, current],
      );
      const row = rows[0];
      if (!row) return null;
      return {
        provider: row.provider,
        redirectTo: row.redirect_to,
        codeVerifier: row.code_verifier,
        reauthSessionId: row.reauth_session_id,
        expiresAt: iso(row.expires_at),
      };
    },

    async createServiceToken(input) {
      const current = now();
      const tokenId = input.tokenId?.trim() || `svc-${randomUUID()}`;
      const rawToken = `erwin_svc_${generateOpaqueToken(32)}`;
      const tokenHash = hashToken(rawToken);
      const { rows } = await pool.query<ServiceTokenRow>(
        `INSERT INTO auth_service_tokens
           (token_id, name, token_hash, role, scopes, project_keys, created_by, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5::text[], $6::text[], $7, $8, $9)
         RETURNING *`,
        [
          tokenId,
          input.name.trim(),
          tokenHash,
          input.role,
          input.scopes,
          input.projectKeys ?? null,
          input.createdBy,
          current,
          input.expiresAt ? new Date(input.expiresAt) : null,
        ],
      );
      return { record: mapServiceTokenRow(rows[0]), rawToken };
    },

    async authenticateServiceToken(rawToken) {
      const tokenHash = hashToken(rawToken);
      const { rows } = await pool.query<ServiceTokenRow>(
        'SELECT * FROM auth_service_tokens WHERE token_hash = $1 AND revoked_at IS NULL',
        [tokenHash],
      );
      const row = rows[0];
      if (!row || !constantTimeHashEqual(rawToken, row.token_hash)) return null;
      const current = now();
      if (row.expires_at && current.getTime() > new Date(row.expires_at).getTime()) return null;
      await pool.query('UPDATE auth_service_tokens SET last_used_at = $2 WHERE token_id = $1', [row.token_id, current]).catch(() => undefined);
      return {
        kind: 'service',
        tokenId: row.token_id,
        name: row.name,
        actor: `service:${row.name}`,
        role: row.role,
        scopes: row.scopes,
        projectKeys: row.project_keys,
        expiresAt: row.expires_at ? iso(row.expires_at) : null,
      };
    },

    async listServiceTokens() {
      const { rows } = await pool.query<ServiceTokenRow>('SELECT * FROM auth_service_tokens ORDER BY created_at DESC');
      return rows.map(mapServiceTokenRow);
    },

    async revokeServiceToken(tokenId) {
      const current = now();
      const result = await pool.query(
        'UPDATE auth_service_tokens SET revoked_at = $2 WHERE token_id = $1 AND revoked_at IS NULL',
        [tokenId, current],
      );
      return (result.rowCount ?? 0) > 0;
    },

    async recordAuditEvent(input) {
      await pool.query(
        `INSERT INTO auth_audit_events (actor, action, target_type, target_id, detail, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
        [input.actor, input.action, input.targetType, input.targetId, JSON.stringify(input.detail ?? {}), now()],
      );
    },
  };
}

export function createInMemoryAuthStore(now: () => Date = () => new Date()): AuthStore {
  const users = new Map<string, AuthUserRecord>();
  const sessions = new Map<string, { tokenHash: string; record: AuthSessionRecord }>();
  const oauthStates = new Map<string, { record: OAuthStateRecord; consumed: boolean }>();
  const serviceTokens = new Map<string, { tokenHash: string; record: ServiceTokenRecord }>();
  const auditEvents: Array<Record<string, unknown>> = [];

  function cloneUser(user: AuthUserRecord): AuthUserRecord {
    return { ...user, projectRoles: { ...user.projectRoles } };
  }

  return {
    async createUser(input) {
      assertValidProjectKeys(input.projectRoles);
      const current = now().toISOString();
      const userId = input.userId?.trim() || `user-${randomUUID()}`;
      const record: AuthUserRecord = {
        userId,
        email: normalizeEmail(input.email),
        displayName: input.displayName.trim(),
        status: input.status ?? 'active',
        globalRole: input.globalRole ?? null,
        projectRoles: { ...(input.projectRoles ?? {}) },
        githubUserId: input.githubUserId ?? null,
        githubLogin: input.githubLogin ?? null,
        googleSub: input.googleSub ?? null,
        slackTeamId: input.slackTeamId ?? null,
        slackUserId: input.slackUserId ?? null,
        createdAt: current,
        updatedAt: current,
      };
      users.set(userId, record);
      return cloneUser(record);
    },

    async getUserById(userId) {
      const found = users.get(userId);
      return found ? cloneUser(found) : null;
    },

    async getUserByEmail(email) {
      const normalized = normalizeEmail(email);
      for (const user of users.values()) {
        if (user.email === normalized) return cloneUser(user);
      }
      return null;
    },

    async findUserByProvider(provider, providerUserId, email, verifiedEmails) {
      for (const user of users.values()) {
        if (provider === 'github' && user.githubUserId === providerUserId) return cloneUser(user);
        if (provider === 'google' && user.googleSub === providerUserId) return cloneUser(user);
      }
      const candidates = [...new Set([email, ...(verifiedEmails ?? [])].map(normalizeEmail).filter(Boolean))];
      for (const candidate of candidates) {
        const found = await this.getUserByEmail(candidate);
        if (!found) continue;
        const alreadyLinked = provider === 'github' ? found.githubUserId : found.googleSub;
        if (!alreadyLinked) return found;
      }
      return null;
    },

    async findUserBySlack(teamId, slackUserId) {
      for (const user of users.values()) {
        if (user.slackTeamId === teamId && user.slackUserId === slackUserId) return cloneUser(user);
      }
      return null;
    },

    async linkProviderIdentity(userId, provider, providerUserId, login) {
      const user = users.get(userId);
      if (!user) throw new Error(`User ${userId} not found`);
      if (provider === 'github') {
        user.githubUserId = providerUserId;
        if (login) user.githubLogin = login;
      } else {
        user.googleSub = providerUserId;
      }
      user.updatedAt = now().toISOString();
      return cloneUser(user);
    },

    async listUsers() {
      return [...users.values()].sort((a, b) => a.email.localeCompare(b.email)).map(cloneUser);
    },

    async updateUserRoles(input) {
      assertValidProjectKeys(input.projectRoles);
      const user = users.get(input.userId);
      if (!user) return null;
      if (input.globalRole !== undefined) user.globalRole = input.globalRole;
      if (input.projectRoles) {
        for (const [projectKey, role] of Object.entries(input.projectRoles)) {
          if (role === null) delete user.projectRoles[projectKey];
          else user.projectRoles[projectKey] = role;
        }
      }
      user.updatedAt = now().toISOString();
      return cloneUser(user);
    },

    async disableUser(userId, actor) {
      const user = users.get(userId);
      if (!user) return null;
      user.status = 'disabled';
      user.updatedAt = now().toISOString();
      await this.revokeAllUserSessions(userId);
      await this.recordAuditEvent({ actor, action: 'user.disabled', targetType: 'user', targetId: userId });
      return cloneUser(user);
    },

    async createSession(input) {
      const current = now();
      const sessionId = randomUUID();
      const rawToken = generateOpaqueToken(32);
      const tokenHash = hashToken(rawToken);
      const csrfToken = generateOpaqueToken(32);
      const record: AuthSessionRecord = {
        sessionId,
        userId: input.userId,
        provider: input.provider,
        csrfToken,
        createdAt: current.toISOString(),
        authenticatedAt: current.toISOString(),
        lastActiveAt: current.toISOString(),
        expiresAt: new Date(current.getTime() + SESSION_MAX_LIFETIME_MS).toISOString(),
        revokedAt: null,
        userAgent: input.userAgent ?? null,
        ipAddress: input.ipAddress ?? null,
      };
      sessions.set(sessionId, { tokenHash, record });
      return { session: { ...record }, rawToken };
    },

    async readActiveSessionByToken(rawToken, options) {
      const current = now();
      for (const entry of sessions.values()) {
        if (!constantTimeHashEqual(rawToken, entry.tokenHash)) continue;
        if (!isSessionActive(entry.record, current.getTime(), SESSION_IDLE_TIMEOUT_MS)) return null;
        const user = users.get(entry.record.userId);
        if (!user || user.status !== 'active') return null;
        if (options?.touch !== false) {
          entry.record.lastActiveAt = current.toISOString();
        }
        return { session: { ...entry.record }, user: cloneUser(user) };
      }
      return null;
    },

    async refreshSessionAuth(sessionId, expectedUserId) {
      const entry = sessions.get(sessionId);
      const current = now();
      if (!entry || entry.record.userId !== expectedUserId || !isSessionActive(entry.record, current.getTime())) {
        return null;
      }
      entry.record.authenticatedAt = current.toISOString();
      entry.record.lastActiveAt = current.toISOString();
      return { ...entry.record };
    },

    async listUserSessions(userId) {
      const current = now().getTime();
      return [...sessions.values()]
        .map((entry) => entry.record)
        .filter((record) => record.userId === userId && isSessionActive(record, current))
        .map((record) => ({ ...record }));
    },

    async revokeSession(sessionId, options) {
      const entry = sessions.get(sessionId);
      if (!entry || entry.record.revokedAt) return false;
      if (options?.userId && entry.record.userId !== options.userId) return false;
      entry.record.revokedAt = now().toISOString();
      return true;
    },

    async revokeAllUserSessions(userId) {
      let count = 0;
      const current = now().toISOString();
      for (const entry of sessions.values()) {
        if (entry.record.userId === userId && !entry.record.revokedAt) {
          entry.record.revokedAt = current;
          count++;
        }
      }
      return count;
    },

    async createOAuthState(input) {
      const current = now();
      const state = generateOpaqueToken(32);
      const stateHash = hashToken(state);
      const expiresAt = new Date(current.getTime() + OAUTH_STATE_TTL_MS).toISOString();
      oauthStates.set(stateHash, {
        consumed: false,
        record: {
          provider: input.provider,
          redirectTo: input.redirectTo,
          codeVerifier: input.codeVerifier,
          reauthSessionId: input.reauthSessionId ?? null,
          expiresAt,
        },
      });
      return { state, expiresAt };
    },

    async consumeOAuthState(provider, state) {
      const stateHash = hashToken(state);
      const entry = oauthStates.get(stateHash);
      if (!entry || entry.consumed || entry.record.provider !== provider) return null;
      if (now().getTime() > Date.parse(entry.record.expiresAt)) return null;
      entry.consumed = true;
      return { ...entry.record };
    },

    async createServiceToken(input) {
      const current = now().toISOString();
      const tokenId = input.tokenId?.trim() || `svc-${randomUUID()}`;
      const rawToken = `erwin_svc_${generateOpaqueToken(32)}`;
      const tokenHash = hashToken(rawToken);
      const record: ServiceTokenRecord = {
        tokenId,
        name: input.name.trim(),
        role: input.role,
        scopes: [...input.scopes],
        projectKeys: input.projectKeys ? [...input.projectKeys] : null,
        createdBy: input.createdBy,
        createdAt: current,
        expiresAt: input.expiresAt ?? null,
        revokedAt: null,
        lastUsedAt: null,
      };
      serviceTokens.set(tokenId, { tokenHash, record });
      return { record: { ...record }, rawToken };
    },

    async authenticateServiceToken(rawToken) {
      const current = now();
      for (const entry of serviceTokens.values()) {
        if (entry.record.revokedAt) continue;
        if (!constantTimeHashEqual(rawToken, entry.tokenHash)) continue;
        if (entry.record.expiresAt && current.getTime() > Date.parse(entry.record.expiresAt)) return null;
        entry.record.lastUsedAt = current.toISOString();
        return {
          kind: 'service',
          tokenId: entry.record.tokenId,
          name: entry.record.name,
          actor: `service:${entry.record.name}`,
          role: entry.record.role,
          scopes: [...entry.record.scopes],
          projectKeys: entry.record.projectKeys ? [...entry.record.projectKeys] : null,
          expiresAt: entry.record.expiresAt,
        };
      }
      return null;
    },

    async listServiceTokens() {
      return [...serviceTokens.values()].map((entry) => ({ ...entry.record }));
    },

    async revokeServiceToken(tokenId) {
      const entry = serviceTokens.get(tokenId);
      if (!entry || entry.record.revokedAt) return false;
      entry.record.revokedAt = now().toISOString();
      return true;
    },

    async recordAuditEvent(input) {
      auditEvents.push({ ...input, createdAt: now().toISOString() });
    },
  };
}

export async function bootstrapPreauthorizedUsers(store: AuthStore, rawJson: string | undefined): Promise<void> {
  if (!rawJson?.trim()) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('ERWIN_PREAUTHORIZED_USERS must be valid JSON.');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('ERWIN_PREAUTHORIZED_USERS must be a JSON array.');
  }
  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.email !== 'string' || !entry.email.trim()) continue;
    const existing = await store.getUserByEmail(entry.email);
    if (existing) continue;
    const slackTeamId = typeof entry.slackTeamId === 'string' ? entry.slackTeamId : null;
    const slackUserId = typeof entry.slackUserId === 'string' ? entry.slackUserId : null;
    if (slackTeamId && slackUserId && await store.findUserBySlack(slackTeamId, slackUserId)) continue;
    await store.createUser({
      email: entry.email,
      displayName: typeof entry.displayName === 'string' && entry.displayName.trim() ? entry.displayName : entry.email,
      globalRole: typeof entry.globalRole === 'string' ? entry.globalRole as AuthRole : null,
      projectRoles: entry.projectRoles && typeof entry.projectRoles === 'object' && !Array.isArray(entry.projectRoles)
        ? entry.projectRoles as Record<string, AuthRole>
        : undefined,
      slackTeamId,
      slackUserId,
      grantedBy: 'bootstrap',
    });
  }
}
