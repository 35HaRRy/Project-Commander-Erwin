import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  DEFAULT_FRESH_AUTH_WINDOW_MS,
  OAUTH_STATE_TTL_MS,
  SESSION_COOKIE_NAME,
  SESSION_IDLE_TIMEOUT_MS,
  SESSION_MAX_LIFETIME_MS,
  authProviders,
  authRoles,
  canGrantRole,
  constantTimeEqual,
  extractBearerToken,
  formatClearSessionCookie,
  formatSessionCookie,
  generateOpaqueToken,
  hasAnyProjectPermission,
  hasGlobalPermission,
  hasScope,
  isSessionFresh,
  matchEnvServiceToken,
  parseCookies,
  serviceScopes,
  sessionIdleExpiresAt,
  type AuthPrincipal,
  type AuthProvider,
  type AuthRole,
  type EnvServiceTokenEntry,
  type ServiceScope,
  type UserPrincipal,
} from './auth';
import {
  buildAuthorizeUrl,
  callbackUri,
  defaultExchangeOAuthCode,
  type OAuthCodeExchanger,
  type OAuthConfig,
} from './auth-oauth';
import type { AuthStore } from './auth-store';
import { canonicalBrowserTransport, configuredPublicOrigin } from './public-origin';
import { auditIngress, type IngressAudit } from './webhook-delivery';

export interface AuthApiOptions {
  store: AuthStore;
  oauth: OAuthConfig;
  envServiceTokens?: readonly EnvServiceTokenEntry[];
  exchangeOAuthCode?: OAuthCodeExchanger;
  now?: () => Date;
  freshWindowMs?: number;
  secureCookies?: boolean;
  requireCanonicalTransport?: boolean;
  audit?: IngressAudit;
}

function isSecureRequest(request: FastifyRequest, oauth: OAuthConfig, explicitSecure?: boolean): boolean {
  if (explicitSecure !== undefined) return explicitSecure;
  if (oauth.publicOrigin.startsWith('https://')) return true;
  // Fastify derives the protocol from TLS or an explicitly trusted proxy, never an arbitrary header.
  return request.protocol === 'https';
}

const OAUTH_STATE_COOKIE_NAME = 'erwin_oauth_state';

function formatOAuthStateCookie(state: string, secure: boolean): string {
  const parts = [
    `${OAUTH_STATE_COOKIE_NAME}=${encodeURIComponent(state)}`,
    'Path=/api/auth',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(OAUTH_STATE_TTL_MS / 1000)}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function formatClearOAuthStateCookie(secure: boolean): string {
  const parts = [
    `${OAUTH_STATE_COOKIE_NAME}=`,
    'Path=/api/auth',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function sanitizeRedirect(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.startsWith('/dashboard')) return '/dashboard/';
  if (raw.startsWith('//') || raw.includes('\r') || raw.includes('\n')) return '/dashboard/';
  return raw;
}

export async function authenticateRequest(
  request: FastifyRequest,
  options: Pick<AuthApiOptions, 'store' | 'envServiceTokens' | 'now'>,
): Promise<AuthPrincipal | null> {
  const currentMs = (options.now ?? (() => new Date()))().getTime();
  const bearer = extractBearerToken(request.headers.authorization);
  if (bearer) {
    if (options.envServiceTokens?.length) {
      const matched = matchEnvServiceToken(bearer, options.envServiceTokens, currentMs);
      if (matched) return matched;
    }
    return options.store.authenticateServiceToken(bearer);
  }
  const cookies = parseCookies(request.headers.cookie);
  const rawSessionToken = cookies[SESSION_COOKIE_NAME];
  if (!rawSessionToken) return null;
  const active = await options.store.readActiveSessionByToken(rawSessionToken);
  if (!active) return null;
  const { session, user } = active;
  return {
    kind: 'user',
    userId: user.userId,
    email: user.email,
    displayName: user.displayName,
    actor: user.email,
    globalRole: user.globalRole,
    projectRoles: user.projectRoles,
    sessionId: session.sessionId,
    csrfToken: session.csrfToken,
    authenticatedAt: session.authenticatedAt,
    expiresAt: session.expiresAt,
    lastActiveAt: session.lastActiveAt,
  };
}

export function verifyCsrfForPrincipal(
  request: FastifyRequest, principal: AuthPrincipal, publicOrigin: string, requireCanonicalTransport = false,
): boolean {
  // Explicit service bearer tokens (and separately signature-verified webhooks) do not
  // use ambient browser credentials and must remain usable by internal clients.
  if (principal.kind !== 'user') return true;
  if (requireCanonicalTransport && !canonicalBrowserTransport(request, publicOrigin)) return false;
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase())) return true;
  const headerToken = request.headers['x-csrf-token'];
  return request.headers.origin === publicOrigin
    && typeof headerToken === 'string' && constantTimeEqual(headerToken, principal.csrfToken);
}

/** A nonempty mismatched session token is retryable only on verified browser transport.
 * Missing token, missing/foreign origin and invalid transport are never retryable. */
export function isStaleCsrfForPrincipal(
  request: FastifyRequest, principal: AuthPrincipal, publicOrigin: string, requireCanonicalTransport = false,
): boolean {
  const token = request.headers['x-csrf-token'];
  return principal.kind === 'user'
    && !['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase())
    && (!requireCanonicalTransport || canonicalBrowserTransport(request, publicOrigin))
    && request.headers.origin === publicOrigin
    && typeof token === 'string' && token.length > 0
    && !constantTimeEqual(token, principal.csrfToken);
}

export async function registerAuthApi(app: FastifyInstance, options: AuthApiOptions): Promise<void> {
  const now = options.now ?? (() => new Date());
  const exchange = options.exchangeOAuthCode ?? defaultExchangeOAuthCode;
  const freshWindowMs = options.freshWindowMs ?? DEFAULT_FRESH_AUTH_WINDOW_MS;
  const publicOrigin = configuredPublicOrigin(options.oauth.publicOrigin);
  const auditDenied = (reply: FastifyReply) => auditIngress(options.audit, { endpoint: 'auth', outcome: 'unauthorized', durationMs: reply.elapsedTime });

  function browserTransport(request: FastifyRequest, reply: FastifyReply): boolean {
    reply.header('cache-control', 'no-store');
    if (!options.requireCanonicalTransport || canonicalBrowserTransport(request, publicOrigin)) return true;
    auditDenied(reply);
    void reply.code(403).send({ message: 'Invalid browser origin or transport' });
    return false;
  }

  async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<AuthPrincipal | null> {
    reply.header('cache-control', 'no-store');
    const existing = (request as FastifyRequest & { auth?: AuthPrincipal }).auth;
    const principal = existing ?? await authenticateRequest(request, options);
    if (!principal) {
      auditDenied(reply);
      await reply.code(401).send({ message: 'Authentication required' });
      return null;
    }
    if (!verifyCsrfForPrincipal(request, principal, publicOrigin, options.requireCanonicalTransport)) {
      auditDenied(reply);
      await reply.code(403).send({ message: 'Browser origin, transport or session CSRF token is missing or invalid' });
      return null;
    }
    return principal;
  }

  async function requireFreshUserOrService(
    principal: AuthPrincipal,
    reply: FastifyReply,
  ): Promise<boolean> {
    if (principal.kind === 'user' && !isSessionFresh(principal.authenticatedAt, now().getTime(), freshWindowMs)) {
      await reply.code(403).send({
        code: 'FRESH_AUTH_REQUIRED',
        message: 'Fresh authentication is required for this critical configuration change. Sign in again to continue.',
      });
      return false;
    }
    return true;
  }

  app.get('/api/auth/providers', async () => ({
    providers: [
      { id: 'github', name: 'GitHub', enabled: Boolean(options.oauth.github) },
      { id: 'google', name: 'Google', enabled: Boolean(options.oauth.google) },
    ],
    publicRegistrationEnabled: false,
    emergencyLoginEnabled: false,
  }));

  app.get<{ Params: { provider: string }; Querystring: { redirect?: string; reauth?: string } }>(
    '/api/auth/login/:provider',
    async (request, reply) => {
      if (!browserTransport(request, reply)) return;
      const provider = request.params.provider as AuthProvider;
      if (!authProviders.includes(provider)) {
        return reply.code(404).send({ message: 'Unknown sign-in provider' });
      }
      if ((provider === 'github' && !options.oauth.github) || (provider === 'google' && !options.oauth.google)) {
        return reply.code(503).send({ message: `${provider} sign-in is not configured` });
      }
      const reauth = request.query.reauth === '1' || request.query.reauth === 'true';
      let reauthSessionId: string | null = null;
      if (reauth) {
        const currentPrincipal = await authenticateRequest(request, options);
        if (currentPrincipal?.kind === 'user') {
          reauthSessionId = currentPrincipal.sessionId;
        }
      }
      const codeVerifier = generateOpaqueToken(32);
      const { state } = await options.store.createOAuthState({
        provider,
        redirectTo: sanitizeRedirect(request.query.redirect),
        codeVerifier,
        reauthSessionId,
      });
      const authorizeUrl = buildAuthorizeUrl({
        provider,
        state,
        codeVerifier,
        config: options.oauth,
        reauth,
      });
      const secure = isSecureRequest(request, options.oauth, options.secureCookies);
      reply.header('set-cookie', formatOAuthStateCookie(state, secure));
      return reply.redirect(authorizeUrl);
    },
  );

  app.get<{ Params: { provider: string }; Querystring: { code?: string; state?: string; error?: string } }>(
    '/api/auth/callback/:provider',
    async (request, reply) => {
      if (!browserTransport(request, reply)) return;
      const provider = request.params.provider as AuthProvider;
      if (!authProviders.includes(provider)) {
        return reply.code(404).send({ message: 'Unknown sign-in provider' });
      }
      const secure = isSecureRequest(request, options.oauth, options.secureCookies);
      const clearOAuthCookie = formatClearOAuthStateCookie(secure);
      if (request.query.error) {
        reply.header('set-cookie', clearOAuthCookie);
        return reply.code(403).send({ message: `Sign-in denied by ${provider}: ${request.query.error}` });
      }
      if (!request.query.code || !request.query.state) {
        reply.header('set-cookie', clearOAuthCookie);
        return reply.code(400).send({ message: 'Missing OAuth code or state parameter' });
      }
      const cookies = parseCookies(request.headers.cookie);
      const stateCookie = cookies[OAUTH_STATE_COOKIE_NAME];
      if (!stateCookie || !constantTimeEqual(stateCookie, request.query.state)) {
        reply.header('set-cookie', clearOAuthCookie);
        return reply.code(400).send({ message: 'OAuth state cookie is missing or does not match this browser session' });
      }
      const stateRecord = await options.store.consumeOAuthState(provider, request.query.state);
      if (!stateRecord) {
        reply.header('set-cookie', clearOAuthCookie);
        return reply.code(400).send({ message: 'OAuth state is invalid, expired, or already used' });
      }
      let identity;
      try {
        identity = await exchange({
          provider,
          code: request.query.code,
          codeVerifier: stateRecord.codeVerifier,
          redirectUri: callbackUri(options.oauth, provider),
          config: options.oauth,
        });
      } catch (error) {
        request.log.warn({ err: error, provider }, 'OAuth token exchange failed');
        return reply.code(502).send({ message: `Could not verify identity with ${provider}` });
      }

      const preauthorized = await options.store.findUserByProvider(
        provider,
        identity.providerUserId,
        identity.email,
        identity.verifiedEmails,
      );
      if (!preauthorized || preauthorized.status !== 'active') {
        await options.store.recordAuditEvent({
          actor: identity.email,
          action: 'auth.login.denied',
          targetType: 'oauth',
          targetId: provider,
          detail: { reason: preauthorized ? 'user-disabled' : 'not-preauthorized' },
        });
        return reply.code(403).send({
          message: 'This account is not preauthorized to sign in to Project Commander Erwin. Public registration is disabled.',
        });
      }

      await options.store.linkProviderIdentity(preauthorized.userId, provider, identity.providerUserId, identity.login);

      if (stateRecord.reauthSessionId) {
        const refreshed = await options.store.refreshSessionAuth(stateRecord.reauthSessionId, preauthorized.userId);
        reply.header('set-cookie', clearOAuthCookie);
        if (!refreshed) {
          await options.store.recordAuditEvent({
            actor: preauthorized.email,
            action: 'auth.reauthentication.denied',
            targetType: 'session',
            targetId: stateRecord.reauthSessionId,
            detail: { provider, reason: 'session-user-mismatch-or-inactive' },
          });
          return reply.code(403).send({
            code: 'REAUTH_USER_MISMATCH',
            message: 'Re-authentication must be completed with the same account that owns the current session.',
          });
        }
        await options.store.recordAuditEvent({
          actor: preauthorized.email,
          action: 'auth.reauthenticated',
          targetType: 'session',
          targetId: refreshed.sessionId,
          detail: { provider },
        });
        return reply.redirect(stateRecord.redirectTo);
      }

      const created = await options.store.createSession({
        userId: preauthorized.userId,
        provider,
        userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : null,
        ipAddress: request.ip,
      });
      await options.store.recordAuditEvent({
        actor: preauthorized.email,
        action: 'auth.login.succeeded',
        targetType: 'session',
        targetId: created.session.sessionId,
        detail: { provider },
      });
      reply.header('set-cookie', [
        clearOAuthCookie,
        formatSessionCookie(created.rawToken, {
          secure,
          maxAgeSeconds: Math.floor(SESSION_MAX_LIFETIME_MS / 1000),
        }),
      ]);
      return reply.redirect(stateRecord.redirectTo);
    },
  );

  app.get('/api/auth/session', async (request, reply) => {
    const principal = await requireAuth(request, reply);
    if (!principal) return;
    if (principal.kind === 'service') {
      return {
        kind: 'service',
        service: {
          tokenId: principal.tokenId,
          name: principal.name,
          role: principal.role,
          scopes: principal.scopes,
          projectKeys: principal.projectKeys,
        },
        actor: principal.actor,
      };
    }
    const user = principal as UserPrincipal;
    const currentMs = now().getTime();
    const freshUntil = new Date(Date.parse(user.authenticatedAt) + freshWindowMs).toISOString();
    return {
      kind: 'user',
      sessionId: user.sessionId,
      csrfToken: user.csrfToken ?? null,
      authenticatedAt: user.authenticatedAt,
      freshUntil,
      isFresh: isSessionFresh(user.authenticatedAt, currentMs, freshWindowMs),
      expiresAt: user.expiresAt ?? null,
      idleExpiresAt: user.lastActiveAt && user.expiresAt
        ? sessionIdleExpiresAt(user.lastActiveAt, user.expiresAt, SESSION_IDLE_TIMEOUT_MS)
        : null,
      user: {
        userId: user.userId,
        email: user.email,
        displayName: user.displayName,
        globalRole: user.globalRole,
        projectRoles: user.projectRoles,
      },
    };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const principal = await requireAuth(request, reply);
    if (!principal) return;
    if (principal.kind === 'user') {
      await options.store.revokeSession(principal.sessionId, { userId: principal.userId });
      await options.store.recordAuditEvent({
        actor: principal.actor,
        action: 'auth.logout',
        targetType: 'session',
        targetId: principal.sessionId,
      });
    }
    const secure = isSecureRequest(request, options.oauth, options.secureCookies);
    reply.header('set-cookie', formatClearSessionCookie(secure));
    return { status: 'signed-out' };
  });

  app.get('/api/auth/sessions', async (request, reply) => {
    const principal = await requireAuth(request, reply);
    if (!principal) return;
    if (principal.kind !== 'user') {
      return reply.code(400).send({ message: 'Service tokens do not have interactive browser sessions' });
    }
    const active = await options.store.listUserSessions(principal.userId);
    return {
      sessions: active.map((session) => ({
        sessionId: session.sessionId,
        provider: session.provider,
        createdAt: session.createdAt,
        authenticatedAt: session.authenticatedAt,
        lastActiveAt: session.lastActiveAt,
        expiresAt: session.expiresAt,
        idleExpiresAt: sessionIdleExpiresAt(session.lastActiveAt, session.expiresAt),
        userAgent: session.userAgent ?? null,
        ipAddress: session.ipAddress ?? null,
        isCurrent: session.sessionId === principal.sessionId,
      })),
    };
  });

  app.delete<{ Params: { sessionId: string } }>('/api/auth/sessions/:sessionId', {
    schema: {
      params: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' },
        },
      },
    },
  }, async (request, reply) => {
    const principal = await requireAuth(request, reply);
    if (!principal) return;
    const isGlobalAdmin = hasGlobalPermission(principal, 'admin');
    const revoked = await options.store.revokeSession(
      request.params.sessionId,
      isGlobalAdmin ? undefined : { userId: principal.kind === 'user' ? principal.userId : '__none__' },
    );
    if (!revoked) {
      return reply.code(404).send({ message: 'Active session not found' });
    }
    await options.store.recordAuditEvent({
      actor: principal.actor,
      action: 'auth.session.revoked',
      targetType: 'session',
      targetId: request.params.sessionId,
    });
    if (principal.kind === 'user' && principal.sessionId === request.params.sessionId) {
      reply.header('set-cookie', formatClearSessionCookie(isSecureRequest(request, options.oauth, options.secureCookies)));
    }
    return { status: 'revoked', sessionId: request.params.sessionId };
  });

  app.get('/api/auth/users', async (request, reply) => {
    const principal = await requireAuth(request, reply);
    if (!principal) return;
    if (!hasAnyProjectPermission(principal, 'admin') || !hasScope(principal, 'auth:admin')) {
      return reply.code(403).send({ message: 'Admin permission is required to view users' });
    }
    const users = await options.store.listUsers();
    if (hasGlobalPermission(principal, 'admin')) {
      return { users };
    }
    const adminProjects = new Set(
      principal.kind === 'user'
        ? Object.entries(principal.projectRoles).filter(([, role]) => role === 'admin' || role === 'owner').map(([k]) => k)
        : (principal.projectKeys ?? []),
    );
    return {
      users: users.filter((u) => Object.keys(u.projectRoles).some((projectKey) => adminProjects.has(projectKey))),
    };
  });

  app.post<{
    Body: {
      email: string;
      displayName: string;
      globalRole?: AuthRole | null;
      projectRoles?: Record<string, AuthRole>;
      slackTeamId?: string | null;
      slackUserId?: string | null;
    };
  }>('/api/auth/users', {
    schema: {
      body: {
        type: 'object',
        required: ['email', 'displayName'],
        additionalProperties: false,
        properties: {
          email: { type: 'string', minLength: 3, maxLength: 320 },
          displayName: { type: 'string', minLength: 1, maxLength: 200 },
          globalRole: { anyOf: [{ type: 'string', enum: [...authRoles] }, { type: 'null' }] },
          projectRoles: {
            type: 'object',
            additionalProperties: { type: 'string', enum: [...authRoles] },
          },
          slackTeamId: { anyOf: [{ type: 'string', pattern: '^T[A-Z0-9]+$' }, { type: 'null' }] },
          slackUserId: { anyOf: [{ type: 'string', pattern: '^[UW][A-Z0-9]+$' }, { type: 'null' }] },
        },
      },
    },
  }, async (request, reply) => {
    const principal = await requireAuth(request, reply);
    if (!principal) return;
    if (!hasGlobalPermission(principal, 'admin') || !hasScope(principal, 'auth:admin')) {
      return reply.code(403).send({ message: 'Global Admin permission is required to preauthorize users' });
    }
    if (!await requireFreshUserOrService(principal, reply)) return;
    if (request.body.globalRole && !canGrantRole(principal, request.body.globalRole, null)) {
      return reply.code(403).send({ message: `Cannot grant global role ${request.body.globalRole}` });
    }
    if (request.body.projectRoles) {
      for (const [projectKey, role] of Object.entries(request.body.projectRoles)) {
        if (!canGrantRole(principal, role, projectKey)) {
          return reply.code(403).send({ message: `Cannot grant role ${role} on Project ${projectKey}` });
        }
      }
    }
    const created = await options.store.createUser({
      ...request.body,
      grantedBy: principal.actor,
    });
    await options.store.recordAuditEvent({
      actor: principal.actor,
      action: 'auth.user.created',
      targetType: 'user',
      targetId: created.userId,
      detail: { email: created.email, globalRole: created.globalRole, projectRoles: created.projectRoles },
    });
    return reply.code(201).send(created);
  });

  app.put<{
    Params: { userId: string };
    Body: { globalRole?: AuthRole | null; projectRoles?: Record<string, AuthRole | null> };
  }>('/api/auth/users/:userId/roles', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          globalRole: { anyOf: [{ type: 'string', enum: [...authRoles] }, { type: 'null' }] },
          projectRoles: {
            type: 'object',
            additionalProperties: { anyOf: [{ type: 'string', enum: [...authRoles] }, { type: 'null' }] },
          },
        },
      },
    },
  }, async (request, reply) => {
    const principal = await requireAuth(request, reply);
    if (!principal) return;
    if (!hasScope(principal, 'auth:admin')) {
      return reply.code(403).send({ message: 'Service token lacks auth:admin scope' });
    }
    if (!await requireFreshUserOrService(principal, reply)) return;
    const target = await options.store.getUserById(request.params.userId);
    if (!target) return reply.code(404).send({ message: 'User not found' });

    if (request.body.globalRole !== undefined) {
      const targetRole = request.body.globalRole ?? target.globalRole;
      if (targetRole === 'owner' || target.globalRole === 'owner') {
        if (!canGrantRole(principal, 'owner', null)) {
          return reply.code(403).send({ message: 'Only a global Owner can grant or revoke the global Owner role' });
        }
      } else if (!hasGlobalPermission(principal, 'admin')) {
        return reply.code(403).send({ message: 'Global Admin permission is required to modify global roles' });
      }
    }

    if (request.body.projectRoles) {
      for (const [projectKey, nextRole] of Object.entries(request.body.projectRoles)) {
        const prevRole = target.projectRoles[projectKey] ?? null;
        if (nextRole === 'owner' || prevRole === 'owner') {
          if (!canGrantRole(principal, 'owner', projectKey)) {
            return reply.code(403).send({ message: `Only an Owner can grant or revoke the Owner role on Project ${projectKey}` });
          }
        } else if (!canGrantRole(principal, nextRole ?? 'admin', projectKey)) {
          return reply.code(403).send({ message: `Admin permission on Project ${projectKey} is required` });
        }
      }
    }

    const updated = await options.store.updateUserRoles({
      userId: request.params.userId,
      globalRole: request.body.globalRole,
      projectRoles: request.body.projectRoles,
      grantedBy: principal.actor,
    });
    await options.store.recordAuditEvent({
      actor: principal.actor,
      action: 'auth.user.roles-updated',
      targetType: 'user',
      targetId: request.params.userId,
      detail: { globalRole: request.body.globalRole, projectRoles: request.body.projectRoles },
    });
    return updated;
  });

  app.post<{ Params: { userId: string } }>('/api/auth/users/:userId/disable', async (request, reply) => {
    const principal = await requireAuth(request, reply);
    if (!principal) return;
    if (!hasGlobalPermission(principal, 'admin') || !hasScope(principal, 'auth:admin')) {
      return reply.code(403).send({ message: 'Global Admin permission is required to disable users' });
    }
    if (!await requireFreshUserOrService(principal, reply)) return;
    const target = await options.store.getUserById(request.params.userId);
    if (!target) return reply.code(404).send({ message: 'User not found' });
    if (target.globalRole === 'owner' && !hasGlobalPermission(principal, 'owner')) {
      return reply.code(403).send({ message: 'Only a global Owner can disable another global Owner' });
    }
    const disabled = await options.store.disableUser(request.params.userId, principal.actor);
    return disabled;
  });

  app.get('/api/auth/service-tokens', async (request, reply) => {
    const principal = await requireAuth(request, reply);
    if (!principal) return;
    if (!hasGlobalPermission(principal, 'admin') || !hasScope(principal, 'auth:admin')) {
      return reply.code(403).send({ message: 'Global Admin permission is required to list service tokens' });
    }
    return { tokens: await options.store.listServiceTokens() };
  });

  app.post<{
    Body: {
      name: string;
      role: AuthRole;
      scopes: ServiceScope[];
      projectKeys?: string[] | null;
      expiresAt?: string | null;
    };
  }>('/api/auth/service-tokens', {
    schema: {
      body: {
        type: 'object',
        required: ['name', 'role', 'scopes'],
        additionalProperties: false,
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 200 },
          role: { type: 'string', enum: [...authRoles] },
          scopes: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', enum: [...serviceScopes] } },
          projectKeys: {
            anyOf: [
              { type: 'array', items: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{0,39}$' } },
              { type: 'null' },
            ],
          },
          expiresAt: { anyOf: [{ type: 'string', minLength: 10, maxLength: 64 }, { type: 'null' }] },
        },
      },
    },
  }, async (request, reply) => {
    const principal = await requireAuth(request, reply);
    if (!principal) return;
    if (!hasGlobalPermission(principal, 'admin') || !hasScope(principal, 'auth:admin')) {
      return reply.code(403).send({ message: 'Global Admin permission is required to create service tokens' });
    }
    if (!await requireFreshUserOrService(principal, reply)) return;
    if (request.body.role === 'owner' && !hasGlobalPermission(principal, 'owner')) {
      return reply.code(403).send({ message: 'Only a global Owner can mint an Owner-scoped service token' });
    }
    const created = await options.store.createServiceToken({
      ...request.body,
      createdBy: principal.actor,
    });
    await options.store.recordAuditEvent({
      actor: principal.actor,
      action: 'auth.service-token.created',
      targetType: 'service-token',
      targetId: created.record.tokenId,
      detail: { name: created.record.name, role: created.record.role, scopes: created.record.scopes, projectKeys: created.record.projectKeys },
    });
    return reply.code(201).send({ ...created.record, token: created.rawToken });
  });

  app.delete<{ Params: { tokenId: string } }>('/api/auth/service-tokens/:tokenId', async (request, reply) => {
    const principal = await requireAuth(request, reply);
    if (!principal) return;
    if (!hasGlobalPermission(principal, 'admin') || !hasScope(principal, 'auth:admin')) {
      return reply.code(403).send({ message: 'Global Admin permission is required to revoke service tokens' });
    }
    if (!await requireFreshUserOrService(principal, reply)) return;
    const revoked = await options.store.revokeServiceToken(request.params.tokenId);
    if (!revoked) return reply.code(404).send({ message: 'Active service token not found' });
    await options.store.recordAuditEvent({
      actor: principal.actor,
      action: 'auth.service-token.revoked',
      targetType: 'service-token',
      targetId: request.params.tokenId,
    });
    return { status: 'revoked', tokenId: request.params.tokenId };
  });
}
