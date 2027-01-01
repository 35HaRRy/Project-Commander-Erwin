import { fixtureWebhookDeliveryStore } from '../dist/webhook-delivery.js';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';

import {
  SESSION_IDLE_TIMEOUT_MS,
  SESSION_MAX_LIFETIME_MS,
  DEFAULT_FRESH_AUTH_WINDOW_MS,
  canGrantRole,
  constantTimeEqual,
  effectiveRole,
  formatSessionCookie,
  hasProjectPermission,
  hasScope,
  hashToken,
  isSessionActive,
  isSessionFresh,
  parseCookies,
  parseEnvServiceTokens,
  parseEnvServiceTokenEntries,
  authorizedProjectSet,
} from '../dist/auth.js';
import { createInMemoryAuthStore } from '../dist/auth-store.js';
import { registerAuthApi } from '../dist/auth-api.js';
import { registerAuthGuard, verifiedActor } from '../dist/auth-middleware.js';
import { createDecisionGate } from '../dist/human-decision.js';
import { registerSlackDecision } from '../dist/slack-decision.js';

test('role matrix: per-Project roles, global Admin/Owner access, and Owner-only Owner grant', () => {
  const multiProjectUser = {
    kind: 'user',
    userId: 'u-1',
    email: 'alice@example.com',
    displayName: 'Alice',
    actor: 'alice@example.com',
    globalRole: null,
    projectRoles: { ALPHA: 'viewer', BETA: 'operator', GAMMA: 'admin' },
    sessionId: '00000000-0000-4000-8000-000000000001',
    authenticatedAt: '2026-12-29T05:00:00.000Z',
  };

  assert.equal(effectiveRole(multiProjectUser, 'ALPHA'), 'viewer');
  assert.equal(effectiveRole(multiProjectUser, 'BETA'), 'operator');
  assert.equal(effectiveRole(multiProjectUser, 'GAMMA'), 'admin');
  assert.equal(effectiveRole(multiProjectUser, 'DELTA'), null);

  assert.equal(hasProjectPermission(multiProjectUser, 'viewer', 'ALPHA'), true);
  assert.equal(hasProjectPermission(multiProjectUser, 'operator', 'ALPHA'), false);
  assert.equal(hasProjectPermission(multiProjectUser, 'operator', 'BETA'), true);
  assert.equal(hasProjectPermission(multiProjectUser, 'admin', 'BETA'), false);
  assert.equal(hasProjectPermission(multiProjectUser, 'admin', 'GAMMA'), true);
  assert.equal(hasProjectPermission(multiProjectUser, 'owner', 'GAMMA'), false);
  assert.equal(hasProjectPermission(multiProjectUser, 'viewer', 'DELTA'), false);

  const allowed = authorizedProjectSet(multiProjectUser);
  assert.notEqual(allowed, 'all');
  assert.deepEqual([...allowed].sort(), ['ALPHA', 'BETA', 'GAMMA']);

  // Project Admin can manage Viewer/Operator/Admin on GAMMA, never Owner, never BETA
  assert.equal(canGrantRole(multiProjectUser, 'viewer', 'GAMMA'), true);
  assert.equal(canGrantRole(multiProjectUser, 'operator', 'GAMMA'), true);
  assert.equal(canGrantRole(multiProjectUser, 'admin', 'GAMMA'), true);
  assert.equal(canGrantRole(multiProjectUser, 'owner', 'GAMMA'), false);
  assert.equal(canGrantRole(multiProjectUser, 'viewer', 'BETA'), false);
  assert.equal(canGrantRole(multiProjectUser, 'admin', null), false);

  const globalAdmin = { ...multiProjectUser, globalRole: 'admin', projectRoles: {} };
  assert.equal(effectiveRole(globalAdmin, 'ANY_PROJ'), 'admin');
  assert.equal(authorizedProjectSet(globalAdmin), 'all');
  assert.equal(canGrantRole(globalAdmin, 'admin', null), true);
  assert.equal(canGrantRole(globalAdmin, 'owner', null), false);
  assert.equal(canGrantRole(globalAdmin, 'owner', 'ALPHA'), false);

  const globalOwner = { ...multiProjectUser, globalRole: 'owner', projectRoles: {} };
  assert.equal(effectiveRole(globalOwner, 'ANY_PROJ'), 'owner');
  assert.equal(canGrantRole(globalOwner, 'owner', null), true);
  assert.equal(canGrantRole(globalOwner, 'owner', 'ALPHA'), true);
});

test('constant-time comparisons and session cookie formatting', () => {
  assert.equal(constantTimeEqual('secret-token-123', 'secret-token-123'), true);
  assert.equal(constantTimeEqual('secret-token-123', 'secret-token-124'), false);
  assert.equal(constantTimeEqual('short', 'much-longer-token'), false);
  assert.equal(constantTimeEqual('', ''), false);
  assert.match(hashToken('sample'), /^[a-f0-9]{64}$/);

  const secureCookie = formatSessionCookie('tok123', { secure: true, maxAgeSeconds: 43200 });
  assert.match(secureCookie, /erwin_session=tok123/);
  assert.match(secureCookie, /HttpOnly/);
  assert.match(secureCookie, /SameSite=Lax/);
  assert.match(secureCookie, /Secure/);
  assert.match(secureCookie, /Path=\//);

  const parsed = parseCookies('foo=bar; erwin_session=tok123; other=1');
  assert.equal(parsed.erwin_session, 'tok123');
});

test('session expiry enforces 60m idle timeout, 12h absolute timeout, revocation, and fresh auth window', () => {
  assert.equal(SESSION_IDLE_TIMEOUT_MS, 60 * 60 * 1000);
  assert.equal(SESSION_MAX_LIFETIME_MS, 12 * 60 * 60 * 1000);

  const created = Date.parse('2026-12-29T00:00:00.000Z');
  const session = {
    sessionId: '00000000-0000-4000-8000-000000000002',
    userId: 'u-1',
    provider: 'github',
    csrfToken: 'a'.repeat(48),
    createdAt: new Date(created).toISOString(),
    authenticatedAt: new Date(created).toISOString(),
    lastActiveAt: new Date(created).toISOString(),
    expiresAt: new Date(created + SESSION_MAX_LIFETIME_MS).toISOString(),
    revokedAt: null,
  };

  // Active at 30 minutes
  assert.equal(isSessionActive(session, created + 30 * 60 * 1000), true);
  // Expired after 60m + 1ms of inactivity
  assert.equal(isSessionActive(session, created + SESSION_IDLE_TIMEOUT_MS + 1), false);

  // Even if active at 11h59m, expires after 12h total
  const nearMax = { ...session, lastActiveAt: new Date(created + 11 * 60 * 60 * 1000 + 50 * 60 * 1000).toISOString() };
  assert.equal(isSessionActive(nearMax, created + SESSION_MAX_LIFETIME_MS - 1), true);
  assert.equal(isSessionActive(nearMax, created + SESSION_MAX_LIFETIME_MS + 1), false);

  // Revoked session is inactive
  assert.equal(isSessionActive({ ...session, revokedAt: new Date(created + 1000).toISOString() }, created + 2000), false);

  // Fresh authentication check
  assert.equal(isSessionFresh(session.authenticatedAt, created + DEFAULT_FRESH_AUTH_WINDOW_MS - 1), true);
  assert.equal(isSessionFresh(session.authenticatedAt, created + DEFAULT_FRESH_AUTH_WINDOW_MS + 1), false);
});

test('scoped service token parsing and scope/project enforcement', () => {
  const tokens = parseEnvServiceTokens(JSON.stringify([
    {
      id: 'svc-n8n',
      name: 'n8n-worker',
      token: 'n8n-secret-value-123456',
      role: 'operator',
      scopes: ['api:read', 'api:write'],
      projectKeys: ['ALPHA'],
    },
  ]));
  assert.equal(tokens.length, 1);
  assert.equal(hasScope(tokens[0], 'api:read'), true);
  assert.equal(hasScope(tokens[0], 'control:kill-switch'), false);
  assert.equal(hasProjectPermission(tokens[0], 'operator', 'ALPHA'), true);
  assert.equal(hasProjectPermission(tokens[0], 'operator', 'BETA'), false);
});

test('OAuth sign-in allows only preauthorized users, rejects unregistered users, and manages sessions across replicas', async () => {
  let currentNow = Date.parse('2026-12-29T05:00:00.000Z');
  const sharedStore = createInMemoryAuthStore(() => new Date(currentNow));
  await sharedStore.createUser({
    userId: 'user-owner',
    email: 'owner@example.com',
    displayName: 'Owner',
    globalRole: 'owner',
  });
  await sharedStore.createUser({
    userId: 'user-disabled',
    email: 'disabled@example.com',
    displayName: 'Disabled',
    globalRole: 'viewer',
    status: 'disabled',
  });

  const providerConfig = {
    publicOrigin: 'https://erwin.example.com',
    github: {
      clientId: 'gh-client',
      clientSecret: 'gh-secret',
      authorizeUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      userUrl: 'https://api.github.com/user',
      emailsUrl: 'https://api.github.com/user/emails',
    },
    google: {
      clientId: 'google-client',
      clientSecret: 'google-secret',
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      userInfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
    },
  };

  let nextOAuthIdentity = { providerUserId: 'gh-100', email: 'owner@example.com', login: 'owner-gh' };
  const fakeExchange = async () => nextOAuthIdentity;

  // Two separate Fastify instances sharing the same store (simulating two replicas)
  const replicaA = Fastify();
  const replicaB = Fastify();
  await registerAuthApi(replicaA, { store: sharedStore, oauth: providerConfig, exchangeOAuthCode: fakeExchange, now: () => new Date(currentNow) });
  await registerAuthApi(replicaB, { store: sharedStore, oauth: providerConfig, exchangeOAuthCode: fakeExchange, now: () => new Date(currentNow) });

  // 1. Login starts on replica A (sets browser-bound erwin_oauth_state cookie)
  const loginStart = await replicaA.inject({ method: 'GET', url: '/api/auth/login/github' });
  assert.equal(loginStart.statusCode, 302);
  const redirectUrl = new URL(loginStart.headers.location);
  const state = redirectUrl.searchParams.get('state');
  assert.ok(state);
  const oauthStateCookie = String(loginStart.headers['set-cookie']).split(';')[0];
  assert.match(oauthStateCookie, /^erwin_oauth_state=/);

  // 1b. Callback from a different browser without the bound OAuth state cookie is rejected
  const crossBrowserCallback = await replicaB.inject({
    method: 'GET',
    url: `/api/auth/callback/github?code=abc&state=${encodeURIComponent(state)}`,
  });
  assert.equal(crossBrowserCallback.statusCode, 400);

  // 2. Callback completes on replica B (cross-replica OAuth state + browser binding)
  const callback = await replicaB.inject({
    method: 'GET',
    url: `/api/auth/callback/github?code=abc&state=${encodeURIComponent(state)}`,
    headers: { cookie: oauthStateCookie },
  });
  assert.equal(callback.statusCode, 302);
  const setCookies = Array.isArray(callback.headers['set-cookie'])
    ? callback.headers['set-cookie']
    : [String(callback.headers['set-cookie'] ?? '')];
  const setCookie = setCookies.find((c) => c.includes('erwin_session='));
  assert.ok(typeof setCookie === 'string' && setCookie.includes('erwin_session='));
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Lax/);
  const cookiePair = setCookie.split(';')[0];

  // 3. Replay of same OAuth state is rejected
  const replay = await replicaA.inject({
    method: 'GET',
    url: `/api/auth/callback/github?code=abc&state=${encodeURIComponent(state)}`,
    headers: { cookie: oauthStateCookie },
  });
  assert.equal(replay.statusCode, 400);

  // 4. Session created on replica B works on replica A
  const sessionResp = await replicaA.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie: cookiePair } });
  assert.equal(sessionResp.statusCode, 200);
  const sessionBody = sessionResp.json();
  assert.equal(sessionBody.user.email, 'owner@example.com');
  assert.equal(sessionBody.user.globalRole, 'owner');
  assert.ok(sessionBody.csrfToken);
  assert.ok(sessionBody.sessionId);

  // 5. Unregistered user cannot sign in (public registration disabled)
  nextOAuthIdentity = { providerUserId: 'gh-999', email: 'stranger@example.com', login: 'stranger' };
  const login2 = await replicaA.inject({ method: 'GET', url: '/api/auth/login/github' });
  const state2 = new URL(login2.headers.location).searchParams.get('state');
  const oauthStateCookie2 = String(login2.headers['set-cookie']).split(';')[0];
  const rejected = await replicaA.inject({
    method: 'GET',
    url: `/api/auth/callback/github?code=xyz&state=${encodeURIComponent(state2)}`,
    headers: { cookie: oauthStateCookie2 },
  });
  assert.equal(rejected.statusCode, 403);

  // 6. Disabled user cannot sign in
  nextOAuthIdentity = { providerUserId: 'gh-888', email: 'disabled@example.com', login: 'disabled' };
  const login3 = await replicaA.inject({ method: 'GET', url: '/api/auth/login/google' });
  const state3 = new URL(login3.headers.location).searchParams.get('state');
  const oauthStateCookie3 = String(login3.headers['set-cookie']).split(';')[0];
  const disabledResp = await replicaA.inject({
    method: 'GET',
    url: `/api/auth/callback/google?code=xyz&state=${encodeURIComponent(state3)}`,
    headers: { cookie: oauthStateCookie3 },
  });
  assert.equal(disabledResp.statusCode, 403);

  // 6b. Re-authentication with a different preauthorized account must NOT refresh the original session
  await sharedStore.createUser({
    email: 'viewer@example.com',
    displayName: 'Project Viewer',
    projectRoles: { ALPHA: 'viewer' },
    status: 'active',
  });
  const initialAuthAt = sessionBody.authenticatedAt;
  currentNow += 20 * 60 * 1000;
  const reauthStart = await replicaA.inject({
    method: 'GET',
    url: '/api/auth/login/github?reauth=1',
    headers: { cookie: cookiePair },
  });
  assert.equal(reauthStart.statusCode, 302);
  const reauthState = new URL(reauthStart.headers.location).searchParams.get('state');
  const reauthStateCookie = String(reauthStart.headers['set-cookie']).split(';')[0];
  nextOAuthIdentity = { providerUserId: 'gh-viewer', email: 'viewer@example.com', login: 'viewer' };
  const wrongReauth = await replicaB.inject({
    method: 'GET',
    url: `/api/auth/callback/github?code=wrong&state=${encodeURIComponent(reauthState)}`,
    headers: { cookie: `${cookiePair}; ${reauthStateCookie}` },
  });
  assert.equal(wrongReauth.statusCode, 403);
  assert.equal(wrongReauth.json().code, 'REAUTH_USER_MISMATCH');
  const stillStaleSession = await replicaA.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie: cookiePair } });
  assert.equal(stillStaleSession.statusCode, 200);
  assert.equal(stillStaleSession.json().authenticatedAt, initialAuthAt);
  assert.equal(stillStaleSession.json().isFresh, false);

  // 6c. Verified secondary GitHub email matches a preauthorized user on first sign-in
  await sharedStore.createUser({
    email: 'work-alias@company.example',
    displayName: 'Secondary Email User',
    projectRoles: { ALPHA: 'viewer' },
    status: 'active',
  });
  const secondaryLogin = await replicaA.inject({ method: 'GET', url: '/api/auth/login/github' });
  const secondaryState = new URL(secondaryLogin.headers.location).searchParams.get('state');
  const secondaryStateCookie = String(secondaryLogin.headers['set-cookie']).split(';')[0];
  nextOAuthIdentity = {
    providerUserId: 'gh-secondary',
    email: 'personal@gmail.example',
    verifiedEmails: ['personal@gmail.example', 'work-alias@company.example'],
    login: 'workalias',
  };
  const secondaryCb = await replicaB.inject({
    method: 'GET',
    url: `/api/auth/callback/github?code=sec&state=${encodeURIComponent(secondaryState)}`,
    headers: { cookie: secondaryStateCookie },
  });
  assert.equal(secondaryCb.statusCode, 302);

  // 6d. A different GitHub account cannot hijack an already-linked user via email match
  const hijackLogin = await replicaA.inject({ method: 'GET', url: '/api/auth/login/github' });
  const hijackState = new URL(hijackLogin.headers.location).searchParams.get('state');
  const hijackStateCookie = String(hijackLogin.headers['set-cookie']).split(';')[0];
  nextOAuthIdentity = {
    providerUserId: 'gh-attacker-999',
    email: 'attacker@evil.example',
    verifiedEmails: ['attacker@evil.example', 'work-alias@company.example'],
    login: 'attacker',
  };
  const hijackCb = await replicaB.inject({
    method: 'GET',
    url: `/api/auth/callback/github?code=hijack&state=${encodeURIComponent(hijackState)}`,
    headers: { cookie: hijackStateCookie },
  });
  assert.equal(hijackCb.statusCode, 403);

  // 7. Active session inspection & revocation requires CSRF token
  const listResp = await replicaB.inject({ method: 'GET', url: '/api/auth/sessions', headers: { cookie: cookiePair } });
  assert.equal(listResp.statusCode, 200);
  assert.equal(listResp.json().sessions.length, 1);

  const revokeNoCsrf = await replicaB.inject({
    method: 'DELETE',
    url: `/api/auth/sessions/${sessionBody.sessionId}`,
    headers: { cookie: cookiePair },
  });
  assert.equal(revokeNoCsrf.statusCode, 403);

  const revokeOk = await replicaB.inject({
    method: 'DELETE',
    url: `/api/auth/sessions/${sessionBody.sessionId}`,
    headers: { cookie: cookiePair, origin: 'https://erwin.example.com', 'x-csrf-token': sessionBody.csrfToken },
  });
  assert.equal(revokeOk.statusCode, 200);

  // 8. Revoked session is immediately rejected on replica A
  const afterRevoke = await replicaA.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie: cookiePair } });
  assert.equal(afterRevoke.statusCode, 401);

  await Promise.all([replicaA.close(), replicaB.close()]);
});

test('auth middleware enforces RBAC, blocks cross-Project access, overwrites forged actors, and requires fresh auth on critical config', async () => {
  let currentNow = Date.parse('2026-04-01T10:00:00.000Z');
  const store = createInMemoryAuthStore(() => new Date(currentNow));
  const envTokens = parseEnvServiceTokenEntries(JSON.stringify([
    { id: 'svc-alpha', name: 'alpha-ci', token: 'svc-alpha-secret-token', role: 'operator', scopes: ['api:read', 'api:write'], projectKeys: ['ALPHA'] },
    { id: 'svc-ro', name: 'readonly-bot', token: 'svc-readonly-secret-token', role: 'admin', scopes: ['api:read'], projectKeys: null },
  ]));

  const alphaOp = await store.createUser({
    email: 'alpha-op@example.com',
    displayName: 'Alpha Operator',
    projectRoles: { ALPHA: 'operator', BETA: 'viewer' },
  });
  const globalAdmin = await store.createUser({
    email: 'global-admin@example.com',
    displayName: 'Global Admin',
    globalRole: 'admin',
  });

  const alphaSession = await store.createSession({ userId: alphaOp.userId, provider: 'github' });
  const adminSession = await store.createSession({ userId: globalAdmin.userId, provider: 'google' });

  const app = Fastify();
  await registerAuthGuard(app, { store, envServiceTokens: envTokens, now: () => new Date(currentNow) });

  app.get('/runs/:jiraKey/:run/plan', async (request) => ({ jiraKey: request.params.jiraKey, actor: verifiedActor(request) }));
  app.post('/runs/:jiraKey/:run/cancel', async (request) => ({
    jiraKey: request.params.jiraKey,
    recordedActor: request.body.actor,
    verified: verifiedActor(request),
  }));
  app.post('/kill-switch', async (request) => ({ recordedActor: request.body.actor }));
  app.put('/scheduler/config', async (request) => ({ recordedActor: request.body.actor }));
  app.get('/subscription-accounts', async () => ({ accounts: [] }));
  app.post('/agent-assignments/review-consent/:projectKey', async (request) => ({ actor: verifiedActor(request) }));

  // Unauthenticated request -> 401
  assert.equal((await app.inject({ method: 'GET', url: '/runs/ALPHA-1/1/plan' })).statusCode, 401);

  // Review consent needs Project admin; naming another Project in the query does not help.
  const consentAs = (rawToken, url) => app.inject({
    method: 'POST', url, headers: { cookie: `erwin_session=${rawToken}`, origin: 'http://127.0.0.1:3000', 'x-csrf-token': rawToken === adminSession.rawToken ? adminSession.session.csrfToken : alphaSession.session.csrfToken },
  });
  assert.equal((await consentAs(alphaSession.rawToken, '/agent-assignments/review-consent/ALPHA')).statusCode, 403);
  assert.equal((await consentAs(alphaSession.rawToken, '/agent-assignments/review-consent/BETA?projectKey=ALPHA')).statusCode, 403);
  assert.equal((await consentAs(adminSession.rawToken, '/agent-assignments/review-consent/ALPHA')).statusCode, 200);

  // Authorized viewer on BETA -> 200
  const betaRead = await app.inject({
    method: 'GET',
    url: '/runs/BETA-9/1/plan',
    headers: { cookie: `erwin_session=${alphaSession.rawToken}` },
  });
  assert.equal(betaRead.statusCode, 200);

  // Cross-Project read on GAMMA -> 403
  const gammaRead = await app.inject({
    method: 'GET',
    url: '/runs/GAMMA-1/1/plan',
    headers: { cookie: `erwin_session=${alphaSession.rawToken}` },
  });
  assert.equal(gammaRead.statusCode, 403);

  // Project-scoped user can read their own subscription account view, not another owner’s.
  const scopedSubs = await app.inject({
    method: 'GET',
    url: '/subscription-accounts',
    headers: { cookie: `erwin_session=${alphaSession.rawToken}` },
  });
  assert.equal(scopedSubs.statusCode, 200);
  const globalSubs = await app.inject({
    method: 'GET',
    url: '/subscription-accounts',
    headers: { cookie: `erwin_session=${adminSession.rawToken}` },
  });
  assert.equal(globalSubs.statusCode, 200);

  // Viewer trying Operator action on BETA -> 403
  const betaCancel = await app.inject({
    method: 'POST',
    url: '/runs/BETA-9/1/cancel',
    headers: { cookie: `erwin_session=${alphaSession.rawToken}`, origin: 'http://127.0.0.1:3000', 'x-csrf-token': alphaSession.session.csrfToken },
    payload: { actor: 'forged-owner@example.com' },
  });
  assert.equal(betaCancel.statusCode, 403);

  // Operator on ALPHA sending forged actor -> server overwrites with verified identity
  const alphaCancel = await app.inject({
    method: 'POST',
    url: '/runs/ALPHA-1/1/cancel',
    headers: { cookie: `erwin_session=${alphaSession.rawToken}`, origin: 'http://127.0.0.1:3000', 'x-csrf-token': alphaSession.session.csrfToken },
    payload: { actor: 'forged-owner@example.com' },
  });
  assert.equal(alphaCancel.statusCode, 200);
  assert.equal(alphaCancel.json().recordedActor, 'alpha-op@example.com');
  assert.equal(alphaCancel.json().verified, 'alpha-op@example.com');

  // Non-global user cannot trigger global Emergency Stop -> 403
  const nonGlobalKill = await app.inject({
    method: 'POST',
    url: '/kill-switch',
    headers: { cookie: `erwin_session=${alphaSession.rawToken}`, origin: 'http://127.0.0.1:3000', 'x-csrf-token': alphaSession.session.csrfToken },
    payload: { actor: 'forged-admin@example.com' },
  });
  assert.equal(nonGlobalKill.statusCode, 403);

  // Scoped service token: ALPHA operator allowed on ALPHA, denied on BETA, read-only denied on write
  const svcAlpha = await app.inject({
    method: 'POST',
    url: '/runs/ALPHA-2/1/cancel',
    headers: { authorization: 'Bearer svc-alpha-secret-token' },
    payload: { actor: 'spoofed' },
  });
  assert.equal(svcAlpha.statusCode, 200);
  assert.equal(svcAlpha.json().recordedActor, 'service:alpha-ci');

  assert.equal((await app.inject({
    method: 'POST',
    url: '/runs/BETA-2/1/cancel',
    headers: { authorization: 'Bearer svc-alpha-secret-token' },
    payload: { actor: 'spoofed' },
  })).statusCode, 403);

  assert.equal((await app.inject({
    method: 'POST',
    url: '/runs/ALPHA-2/1/cancel',
    headers: { authorization: 'Bearer svc-readonly-secret-token' },
    payload: { actor: 'spoofed' },
  })).statusCode, 403);

  // Critical config change succeeds while session is fresh, fails after 15m fresh window
  const freshCfg = await app.inject({
    method: 'PUT',
    url: '/scheduler/config',
    headers: { cookie: `erwin_session=${adminSession.rawToken}`, origin: 'http://127.0.0.1:3000', 'x-csrf-token': adminSession.session.csrfToken },
    payload: { scope: 'global', key: 'global', actor: 'ignored' },
  });
  assert.equal(freshCfg.statusCode, 200);
  assert.equal(freshCfg.json().recordedActor, 'global-admin@example.com');

  // Advance 20 minutes (still within 60m idle timeout, past 15m fresh auth window)
  currentNow += 20 * 60 * 1000;
  const staleCfg = await app.inject({
    method: 'PUT',
    url: '/scheduler/config',
    headers: { cookie: `erwin_session=${adminSession.rawToken}`, origin: 'http://127.0.0.1:3000', 'x-csrf-token': adminSession.session.csrfToken },
    payload: { scope: 'global', key: 'global', actor: 'ignored' },
  });
  assert.equal(staleCfg.statusCode, 403);
  assert.equal(staleCfg.json().code, 'FRESH_AUTH_REQUIRED');

  // After re-authentication refreshes authenticatedAt, critical config succeeds again
  await store.refreshSessionAuth(adminSession.session.sessionId, adminSession.session.userId);
  const refreshedCfg = await app.inject({
    method: 'PUT',
    url: '/scheduler/config',
    headers: { cookie: `erwin_session=${adminSession.rawToken}`, origin: 'http://127.0.0.1:3000', 'x-csrf-token': adminSession.session.csrfToken },
    payload: { scope: 'global', key: 'global', actor: 'ignored' },
  });
  assert.equal(refreshedCfg.statusCode, 200);

  await app.close();
});

test('Slack identity mapping enforces current Project permissions and accepts first valid answer across Slack and dashboard', async () => {
  const store = createInMemoryAuthStore();
  await store.createUser({
    email: 'slack-op@example.com',
    displayName: 'Slack Operator',
    projectRoles: { ALPHA: 'operator', BETA: 'viewer' },
    slackTeamId: 'T111',
    slackUserId: 'UOP1',
  });
  await store.createUser({
    email: 'dash-op@example.com',
    displayName: 'Dashboard Operator',
    projectRoles: { ALPHA: 'operator' },
  });

  const executionId = '11111111-2222-4333-8444-555555555555';
  const gate = createDecisionGate(
    { jiraKey: 'ALPHA-10', run: 1, workflowId: 'lead/ALPHA-10/1', executionId },
    { gate: 'plan-approval', revision: 'rev-1', reason: 'Approve plan', evidenceUrl: 'https://erwin.example.com/e', actions: ['approve', 'reject'] },
    'ULEGACY',
    () => Date.parse('2026-04-01T12:00:00.000Z'),
  );

  const secret = 'slack-test-secret';
  const app = Fastify();
  await app.register(registerSlackDecision, { deliveryStore: fixtureWebhookDeliveryStore(),
    secret,
    team: 'T111',
    supervisor: 'ULEGACY',
    now: () => Date.parse('2026-04-01T12:00:00.000Z'),
    authorizeSlackUser: (await import('../dist/decision-authorization.js')).authorizeLinkedSlackOperator(store),
    async submit(reply) {
      return gate.submit(reply);
    },
  });

  function signedSlackPost(payloadObj) {
    const raw = new URLSearchParams({ payload: JSON.stringify(payloadObj) }).toString();
    const ts = String(Math.floor(Date.parse('2026-04-01T12:00:00.000Z') / 1000));
    const sig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${raw}`).digest('hex')}`;
    return app.inject({
      method: 'POST',
      url: '/webhooks/slack/decisions',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-slack-request-timestamp': ts,
        'x-slack-signature': sig,
      },
      payload: raw,
    });
  }

  // Slack user with only Viewer role on BETA cannot approve BETA task -> 403
  const betaDenied = await signedSlackPost({
    type: 'block_actions',
    team: { id: 'T111' },
    user: { id: 'UOP1' },
    response_url: 'https://hooks.slack.com/actions/T111/1/abc',
    actions: [{
      action_id: 'decision:approve',
      value: JSON.stringify({ jiraKey: 'BETA-5', run: 1, executionId, gate: 'plan-approval', revision: 'rev-1' }),
    }],
  });
  assert.equal(betaDenied.statusCode, 403);

  // Slack Operator on ALPHA answers first -> accepted with verified Erwin email actor
  const alphaFirst = await signedSlackPost({
    type: 'block_actions',
    team: { id: 'T111' },
    user: { id: 'UOP1' },
    response_url: 'https://hooks.slack.com/actions/T111/1/abc',
    actions: [{
      action_id: 'decision:approve',
      value: JSON.stringify({ jiraKey: 'ALPHA-10', run: 1, executionId, gate: 'plan-approval', revision: 'rev-1' }),
    }],
  });
  assert.equal(alphaFirst.statusCode, 200);
  assert.match(alphaFirst.json().response.text, /Decision recorded/);
  assert.match(alphaFirst.json().response.text, /slack-op@example\.com/);

  // Dashboard Operator answers second for the same revision -> duplicate, preserving Slack's first valid answer
  const dashSecond = gate.submit({
    jiraKey: 'ALPHA-10',
    run: 1,
    executionId,
    gate: 'plan-approval',
    revision: 'rev-1',
    actor: 'dash-op@example.com',
    action: 'reject',
    reason: 'Too late',
    verifiedByServer: true,
  });
  assert.equal(dashSecond.status, 'duplicate');
  assert.equal(dashSecond.current.action, 'approve');
  assert.equal(dashSecond.current.actor, 'slack-op@example.com');
  assert.equal(dashSecond.current.channel, 'slack');

  await app.close();
});

test('Jira reconciliation repair routes enforce auth, Project isolation, operator RBAC, and verified actor', async () => {
  const { registerJiraReconciliationRoutes } = await import('../dist/jira-reconciliation-api.js');
  const store = createInMemoryAuthStore();
  const alphaViewer = await store.createUser({
    email: 'alpha-viewer@example.com',
    displayName: 'Alpha Viewer',
    projectRoles: { ALPHA: 'viewer' },
  });
  const alphaOperator = await store.createUser({
    email: 'alpha-operator@example.com',
    displayName: 'Alpha Operator',
    projectRoles: { ALPHA: 'operator' },
  });
  const viewerSession = await store.createSession({ userId: alphaViewer.userId, provider: 'github' });
  const opSession = await store.createSession({ userId: alphaOperator.userId, provider: 'github' });

  const alphaRepairId = '11111111-1111-4111-8111-111111111111';
  const betaRepairId = '22222222-2222-4222-8222-222222222222';
  const repairs = [
    {
      repairId: alphaRepairId,
      projectKey: 'ALPHA',
      jiraKey: 'ALPHA-1',
      run: 1,
      fromStatus: 'Done',
      toStatus: 'Failed',
      evidence: {},
      status: 'pending',
      detectedAt: new Date().toISOString(),
      approvedBy: null,
      approvedAt: null,
      settledAt: null,
    },
    {
      repairId: betaRepairId,
      projectKey: 'BETA',
      jiraKey: 'BETA-1',
      run: 1,
      fromStatus: 'Done',
      toStatus: 'Failed',
      evidence: {},
      status: 'pending',
      detectedAt: new Date().toISOString(),
      approvedBy: null,
      approvedAt: null,
      settledAt: null,
    },
  ];
  let lastApprovedActor = null;
  const fakeReconciliationStore = {
    async listRepairs(status, _limit, projectKeys) {
      return repairs.filter((r) => r.status === status && (!projectKeys || projectKeys.includes(r.projectKey)));
    },
    async readRepairProjects(ids) {
      return repairs.filter((r) => ids.includes(r.repairId)).map((r) => ({ repairId: r.repairId, projectKey: r.projectKey }));
    },
    async approveRepairs(ids, actor) {
      lastApprovedActor = actor;
      const out = [];
      for (const r of repairs) {
        if (ids.includes(r.repairId) && r.status === 'pending') {
          r.status = 'approved';
          r.approvedBy = actor;
          out.push(r);
        }
      }
      return out;
    },
  };

  const app = Fastify({ logger: false });
  await registerAuthGuard(app, { store, envServiceTokens: [] });
  await app.register(registerJiraReconciliationRoutes, { store: fakeReconciliationStore, temporal: {} });
  await app.ready();

  // Unauthenticated requests are rejected with 401
  assert.equal((await app.inject({ method: 'GET', url: '/reconciliation/jira/repairs' })).statusCode, 401);
  assert.equal((await app.inject({
    method: 'POST',
    url: '/reconciliation/jira/repairs/approve',
    payload: { repairIds: [alphaRepairId], actor: 'forged' },
  })).statusCode, 401);

  // ALPHA viewer sees only ALPHA repairs, never BETA
  const viewerList = await app.inject({
    method: 'GET',
    url: '/reconciliation/jira/repairs?status=pending',
    headers: { cookie: `erwin_session=${viewerSession.rawToken}` },
  });
  assert.equal(viewerList.statusCode, 200);
  assert.deepEqual(viewerList.json().repairs.map((r) => r.projectKey), ['ALPHA']);

  // ALPHA viewer cannot approve repairs -> 403
  const viewerApprove = await app.inject({
    method: 'POST',
    url: '/reconciliation/jira/repairs/approve',
    headers: { cookie: `erwin_session=${viewerSession.rawToken}`, origin: 'http://127.0.0.1:3000', 'x-csrf-token': viewerSession.session.csrfToken },
    payload: { repairIds: [alphaRepairId], actor: 'forged' },
  });
  assert.equal(viewerApprove.statusCode, 403);

  // ALPHA operator cannot approve BETA repair -> 403
  const crossProjectApprove = await app.inject({
    method: 'POST',
    url: '/reconciliation/jira/repairs/approve',
    headers: { cookie: `erwin_session=${opSession.rawToken}`, origin: 'http://127.0.0.1:3000', 'x-csrf-token': opSession.session.csrfToken },
    payload: { repairIds: [betaRepairId], actor: 'forged' },
  });
  assert.equal(crossProjectApprove.statusCode, 403);

  // ALPHA operator approves ALPHA repair; server records verified identity, ignoring forged body actor
  const validApprove = await app.inject({
    method: 'POST',
    url: '/reconciliation/jira/repairs/approve',
    headers: { cookie: `erwin_session=${opSession.rawToken}`, origin: 'http://127.0.0.1:3000', 'x-csrf-token': opSession.session.csrfToken },
    payload: { repairIds: [alphaRepairId], actor: 'forged-owner@example.com' },
  });
  assert.equal(validApprove.statusCode, 200);
  assert.equal(lastApprovedActor, 'alpha-operator@example.com');
  assert.equal(validApprove.json().approved[0].approvedBy, 'alpha-operator@example.com');

  await app.close();
});

test('backlog approval requires a fresh human Project admin, CSRF, exact action IDs and verified actor', async (t) => {
  const { registerJiraReconciliationRoutes } = await import('../dist/jira-reconciliation-api.js');
  let now = Date.now();
  const store = createInMemoryAuthStore(() => new Date(now));
  const user = await store.createUser({ email: 'admin@example.test', displayName: 'Admin', projectRoles: { ALPHA: 'admin' } });
  const operator = await store.createUser({ email: 'operator@example.test', displayName: 'Operator', projectRoles: { ALPHA: 'operator' } });
  const adminSession = await store.createSession({ userId: user.userId, provider: 'github' });
  const opSession = await store.createSession({ userId: operator.userId, provider: 'github' });
  const calls = [];
  const app = Fastify();
  t.after(() => app.close());
  await registerAuthGuard(app, {
    store, now: () => new Date(now), envServiceTokens: parseEnvServiceTokenEntries(JSON.stringify([
      { id: 'service-backlog', name: 'service-backlog', token: 'service-backlog-secret-token', role: 'admin', scopes: ['api:write', 'api:read'], projectKeys: ['ALPHA'] },
    ])),
  });
  await app.register(registerJiraReconciliationRoutes, {
    temporal: {},
    store: {
      listBacklogCandidates: async (projectKey) => [{ actionId: '1', jiraKey: `${projectKey}-1` }],
      approveBacklogCandidates: async (projectKey, ids, actor) => {
        calls.push({ projectKey, ids, actor });
        return [{ actionId: '1', jiraKey: 'ALPHA-1', approvedBy: actor }];
      },
    },
  });
  const headers = (session, csrf = true) => ({
    cookie: `erwin_session=${session.rawToken}`,
    ...(csrf ? { origin: 'http://127.0.0.1:3000', 'x-csrf-token': session.session.csrfToken } : {}),
  });
  const approve = (project = 'ALPHA', h = {}, payload = { actionIds: ['1'] }) =>
    app.inject({ method: 'POST', url: `/reconciliation/jira/backlog/${project}/approve`, headers: h, payload });
  assert.equal((await approve()).statusCode, 401);
  assert.equal((await approve('ALPHA', headers(opSession))).statusCode, 403);
  assert.equal((await approve('ALPHA', headers(adminSession, false))).statusCode, 403);
  assert.equal((await approve('BETA', headers(adminSession))).statusCode, 403);
  assert.equal((await approve('ALPHA', { authorization: 'Bearer service-backlog-secret-token' })).statusCode, 403);
  assert.equal((await approve('ALPHA', headers(adminSession), { actionIds: [] })).statusCode, 400);
  assert.equal((await approve('ALPHA', headers(adminSession), { actionIds: ['1'], actor: 'fake' })).statusCode, 200);
  assert.deepEqual(calls, [{ projectKey: 'ALPHA', ids: ['1'], actor: 'admin@example.test' }]);
  now += 20 * 60 * 1000;
  assert.equal((await approve('ALPHA', headers(adminSession))).statusCode, 403);
});

test('Task paid-cost estimate is scoped to a verified Project admin, not a global admin or another Project', async (t) => {
  const {registerProviderCapacityApi}=await import('../dist/provider-capacity-api.js');
  const auth=createInMemoryAuthStore();
  const admin=await auth.createUser({email:'paid-alpha@example.test',displayName:'Alpha Admin',projectRoles:{ALPHA:'admin'}});
  const operator=await auth.createUser({email:'paid-operator@example.test',displayName:'Operator',projectRoles:{ALPHA:'operator'}});
  const adminSession=await auth.createSession({userId:admin.userId,provider:'github'});
  const operatorSession=await auth.createSession({userId:operator.userId,provider:'github'});
  let inspected=0;
  const pool={async query(sql){
    inspected++;
    if(sql.includes('FROM subscription_accounts a JOIN'))return {rows:[{account_id:'account',connection_revision:'revision',validation_id:'validation',billing:{choice:'paid-api',paidApiOptIn:true},evidence:{
      accountId:'account',provider:'codex',accountAlias:'fixture',connectionState:'available',validationStatus:'available',
      capabilities:{authentication:{status:'verified'},acp:{protocolVersion:1,modelSelection:'verified',availableModels:[{value:'gpt-5.1-codex'}]}},
      validationSample:{sessionCreated:true,modelSelectionVerified:true}}}]};
    if(sql.includes('FROM provider_routing_models'))return {rows:[{provider:'openai',is_free:false,trains_on_customer_data:false,input_price_micro_usd_per_million:'10',output_price_micro_usd_per_million:'40'}]};
    if(sql.includes('FROM run_policy_pins'))return {rows:[{policy_missing:false,confidential:false,permitted_providers:['openai']}]};
    if(sql.includes('FROM agent_assignment_versions'))return {rows:[]};
    if(sql.includes('SELECT GREATEST'))return {rows:[{estimate:'10000'}]};
    throw Error('Unexpected quote query');
  }};
  const app=Fastify();t.after(()=>app.close());
  await registerAuthGuard(app,{store:auth,envServiceTokens:[]});
  await registerProviderCapacityApi(app,{pool});
  const request=(session,jiraKey)=>app.inject({method:'GET',url:'/provider-capacity/task-paid-estimate?jiraKey='+jiraKey+'&run=1&adapter=codex&model=gpt-5.1-codex&accountAlias=fixture',headers:{cookie:'erwin_session='+session.rawToken}});
  assert.equal((await request(operatorSession,'ALPHA-1')).statusCode,403);
  assert.equal((await request(adminSession,'BETA-1')).statusCode,403);
  assert.equal(inspected,0);
  const quote=await request(adminSession,'ALPHA-1');
  assert.equal(quote.statusCode,200);assert.deepEqual(quote.json(),{estimatedAdditionalCostMicros:10000});
});

test('decision authorization never treats a configured Slack recipient as granted permission and rechecks revoked Project roles', async () => {
  const { authorizeLinkedSlackOperator } = await import('../dist/decision-authorization.js');
  const auth = createInMemoryAuthStore();
  const authorize = authorizeLinkedSlackOperator(auth);
  const input = { teamId: 'T123', slackUserId: 'URECIPIENT', projectKey: 'ALPHA' };
  assert.equal(await authorize(input), null, 'An unlinked notification recipient has no approval authority');
  const user = await auth.createUser({
    email: 'linked@example.test', displayName: 'Linked operator',
    projectRoles: { ALPHA: 'operator' }, slackTeamId: 'T123', slackUserId: 'URECIPIENT',
  });
  assert.deepEqual(await authorize(input), { actor: user.email });
  assert.equal(await authorize({ ...input, projectKey: 'BETA' }), null);
  await auth.updateUserRoles({ userId: user.userId, projectRoles: { ALPHA: 'viewer' }, grantedBy: 'owner' });
  assert.equal(await authorize(input), null);
  await auth.updateUserRoles({ userId: user.userId, projectRoles: { ALPHA: 'operator' }, grantedBy: 'owner' });
  await auth.disableUser(user.userId, 'owner');
  assert.equal(await authorize(input), null);
});

test('uncertain stuck-work delivery reconciliation requires scoped admin, CSRF, fresh user session and verified actor', async (t) => {
  const { registerStuckWorkApi } = await import('../dist/stuck-work-api.js');
  const { defaultStuckWorkConfig } = await import('../dist/stuck-work.js');
  let now = Date.now();
  const authStore = createInMemoryAuthStore(() => new Date(now));
  const admin = await authStore.createUser({ email: 'stuck-admin@example.test', displayName: 'Admin', projectRoles: { ALPHA: 'admin' } });
  const operator = await authStore.createUser({ email: 'stuck-op@example.test', displayName: 'Operator', projectRoles: { ALPHA: 'operator' } });
  const foreign = await authStore.createUser({ email: 'stuck-other@example.test', displayName: 'Other', projectRoles: { BETA: 'admin' } });
  const session = async user => authStore.createSession({ userId: user.userId, provider: 'github' });
  const [adminSession, operatorSession, foreignSession] = await Promise.all([session(admin), session(operator), session(foreign)]);
  const notificationId = 'de2e81ac-c575-4a45-8f37-da6d4e9d724f';
  const incidentId = 'c97564a0-8d9d-4b2c-bc2f-95fa3b11b44b';
  const incident = { jiraKey: 'ALPHA-1', run: 1, incidentId };
  const calls = [];
  const store = {
    async listByRun(key) { return key.jiraKey === 'ALPHA-1' && key.run === 1 ? [incident] : []; },
    async findActiveIncident() { return incident; },
    async withObservationLock(_key, work) { return work(store); },
    notifications: {
      async list(kind, scope) {
        assert.equal(kind, 'stuck-work');
        return scope === 'ALPHA-1/1' ? [{ notificationId, eventKey: 'stuck-work:' + incidentId + ':1', state: 'uncertain' }] : [];
      },
      async reconcile(input) { calls.push(input); return true; },
    },
  };
  const app = Fastify({ ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  t.after(() => app.close());
  await registerAuthGuard(app, { store: authStore, now: () => new Date(now) });
  await app.register(registerStuckWorkApi, { store, config: defaultStuckWorkConfig });
  const headers = (s, csrf = true) => ({
    cookie: `erwin_session=${s.rawToken}`,
    ...(csrf ? { origin: 'http://127.0.0.1:3000', 'x-csrf-token': s.session.csrfToken } : {}),
  });
  const reconcile = (h = {}, payload = { delivered: true, reason: 'Verified alert reference' }, query = '') => app.inject({
    method: 'POST', url: '/runs/ALPHA-1/1/stuck-work/notifications/' + notificationId + '/reconcile' + query, headers: h, payload,
  });
  assert.equal((await reconcile()).statusCode, 401);
  assert.equal((await reconcile(headers(operatorSession))).statusCode, 403);
  assert.equal((await reconcile(headers(foreignSession))).statusCode, 403);
  for (const query of ['?project=BETA', '?projectKey=BETA']) {
    assert.equal((await reconcile(headers(foreignSession), undefined, query)).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/runs/ALPHA-1/1/stuck-work' + query,
      headers: headers(foreignSession) })).statusCode, 403);
  }
  assert.equal(calls.length, 0);
  assert.equal((await reconcile(headers(adminSession, false))).statusCode, 403);
  assert.equal((await reconcile(headers(adminSession), { delivered: true, reason: 'verified', actor: 'spoof' })).statusCode, 400);
  const accepted = await reconcile(headers(adminSession));
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].actor, 'stuck-admin@example.test');
  assert.equal(calls[0].scopeKey, 'ALPHA-1/1');
  now += 20 * 60 * 1000;
  const stale = await reconcile(headers(adminSession));
  assert.equal(stale.statusCode, 403);
  assert.equal(stale.json().code, 'FRESH_AUTH_REQUIRED');
  assert.equal(calls.length, 1);
});

test('fallback settings require global human admin, fresh CSRF and exact current revision', async t=>{
  const {registerProviderCapacityApi}=await import('../dist/provider-capacity-api.js');
  const auth=createInMemoryAuthStore();let revision=0,mode='controlled',writes=0;
  const global=await auth.createUser({email:'fallback-admin@example.test',displayName:'Global',globalRole:'admin',projectRoles:{}});
  const scoped=await auth.createUser({email:'fallback-project@example.test',displayName:'Project',projectRoles:{ALPHA:'admin'}});
  const [a,b]=await Promise.all([auth.createSession({userId:global.userId,provider:'github'}),auth.createSession({userId:scoped.userId,provider:'github'})]);
  const db={async query(sql,values){if(sql.startsWith('SELECT revision'))return {rows:[{revision,mode,candidates:[],actor:'fixture'}]};if(sql.startsWith('INSERT INTO provider_fallback_settings')){revision=values[0];mode=values[1];writes++;}return {rows:[]};},async connect(){return {...this,release(){}};}};
  const app=Fastify();t.after(()=>app.close());await registerAuthGuard(app,{store:auth,envServiceTokens:[]});await registerProviderCapacityApi(app,{pool:db});
  const url='/api/dashboard/provider-fallback-settings';
  const headers=(s,csrf=true)=>({cookie:`erwin_session=${s.rawToken}`,...(csrf?{origin:'http://127.0.0.1:3000','x-csrf-token':s.session.csrfToken}:{})});
  assert.equal((await app.inject({method:'GET',url,headers:headers(b)})).statusCode,403);
  assert.deepEqual((await app.inject({method:'GET',url,headers:headers(a)})).json(),{revision:0,mode:'controlled',candidates:[]});
  const put=(s,csrf,expectedRevision)=>app.inject({method:'PUT',url,headers:headers(s,csrf),payload:{expectedRevision,mode:'automatic',candidates:[]}});
  assert.equal((await put(b,true,0)).statusCode,403);assert.equal((await put(a,false,0)).statusCode,403);assert.equal(writes,0);
  const changed=await put(a,true,0);assert.equal(changed.statusCode,200,changed.body);assert.equal(changed.json().revision,1);
  assert.equal((await put(a,true,0)).statusCode,409);assert.equal(writes,1);
});

test('Apps defaults writes require path-scoped fresh human admin, CSRF and exact confirm', async t => {
  const {registerAppsDefaultsApi} = await import('../dist/apps-defaults-api.js');
  let now = Date.now();
  const auth = createInMemoryAuthStore(() => new Date(now));
  const users = await Promise.all([
    auth.createUser({email:'apps-global@example.test',displayName:'Global',globalRole:'admin',projectRoles:{}}),
    auth.createUser({email:'apps-alpha@example.test',displayName:'Alpha',projectRoles:{ALPHA:'admin'}}),
    auth.createUser({email:'apps-viewer@example.test',displayName:'Viewer',projectRoles:{ALPHA:'viewer'}}),
  ]);
  const [global, alpha, viewer] = await Promise.all(users.map(user=>auth.createSession({userId:user.userId,provider:'github'})));
  const calls = [];
  const store = {
    read: async key => ({scopeKey:key}),
    preview: async (key,value) => ({scopeKey:key,value}),
    apply: async (key,value,approval) => { calls.push({key,value,approval}); return {recorded:true}; },
  };
  const app=Fastify(); t.after(()=>app.close());
  await registerAuthGuard(app,{store:auth,now:()=>new Date(now),envServiceTokens:[]});
  await registerAppsDefaultsApi(app,{store});
  const url = '/api/dashboard/apps-defaults';
  const path = url + '/projects/ALPHA';
  const headers = (session,csrf=true) => ({cookie:'erwin_session='+session.rawToken,
    ...(csrf ? {origin:'http://127.0.0.1:3000','x-csrf-token':session.session.csrfToken} : {})});
  const put = (session, target, payload, csrf=true) => app.inject({method:'PUT',url:target,headers:headers(session,csrf),payload});
  const candidate = {policy:{projectWip:1},revision:'a'.repeat(64),confirmed:true};
  assert.equal((await app.inject({method:'GET',url:url+'?projectKey=ALPHA',headers:headers(alpha)})).statusCode,403);
  assert.equal((await app.inject({method:'GET',url:path,headers:headers(viewer)})).statusCode,200);
  assert.equal((await app.inject({method:'GET',url:url+'/projects/BETA?projectKey=ALPHA',headers:headers(alpha)})).statusCode,403);
  assert.equal((await put(alpha,url+'?projectKey=ALPHA',candidate)).statusCode,403);
  assert.equal((await put(viewer,path,candidate)).statusCode,403);
  assert.equal((await put(alpha,path,candidate,false)).statusCode,403);
  assert.equal((await put(alpha,path,{...candidate,confirmed:false})).statusCode,400);
  assert.equal((await put(alpha,path,{...candidate,actor:'spoof'})).statusCode,400);
  assert.equal((await put(alpha,path,{...candidate,policy:{credential:'synthetic'}})).statusCode,400);
  assert.equal(calls.length,0);
  assert.equal((await put(alpha,path,candidate)).statusCode,200);
  assert.equal(calls[0].key,'ALPHA');
  assert.equal(calls[0].approval.actor,'apps-alpha@example.test');
  assert.equal((await put(global,url,candidate)).statusCode,200);
  now += 20*60*1000;
  assert.equal((await put(global,url,candidate)).statusCode,403);
  assert.equal(calls.length,2);
});

test('role-less active personal account owner retains only authenticated personal lifecycle authorization', async()=>{
  let nowMs=Date.parse('2026-04-01T10:00:00.000Z');
  const store=createInMemoryAuthStore(()=>new Date(nowMs));
  const user=await store.createUser({email:'personal-owner@example.test',displayName:'Personal owner fixture',projectRoles:{ALPHA:'viewer'}});
  const {rawToken,session}=await store.createSession({userId:user.userId,provider:'github'});
  await store.updateUserRoles({userId:user.userId,projectRoles:{ALPHA:null},grantedBy:'synthetic-admin'});
  const app=Fastify();
  const envTokens=parseEnvServiceTokenEntries(JSON.stringify([{id:'synthetic-personal',name:'service-fixture',token:'synthetic-personal-service',role:'owner',scopes:['api:read','api:write'],projectKeys:null}]));
  await registerAuthGuard(app,{store,envServiceTokens:envTokens,now:()=>new Date(nowMs)});
  app.get('/subscription-accounts',async request=>({actor:verifiedActor(request)}));
  app.post('/subscription-accounts/:accountId/disconnect',async request=>({actor:verifiedActor(request)}));
  app.get('/subscription-accounts/projects/:projectKey/status',async()=>({}));
  app.post('/subscription-accounts/projects/:projectKey/priority',async()=>({}));
  app.put('/scheduler/config',async()=>({}));
  const accountId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const headers={cookie:`erwin_session=${rawToken}`,origin:'http://127.0.0.1:3000','x-csrf-token':session.csrfToken};
  const post=(url,override={})=>app.inject({method:'POST',url,headers:{...headers,...override},payload:{actor:'forged'}});
  assert.equal((await app.inject({method:'GET',url:'/subscription-accounts',headers})).statusCode,200);
  const own=await post(`/subscription-accounts/${accountId}/disconnect`);assert.equal(own.statusCode,200);assert.equal(own.json().actor,'personal-owner@example.test');
  assert.equal((await post(`/subscription-accounts/${accountId}/disconnect`,{'x-csrf-token':'wrong'})).statusCode,403);
  assert.equal((await app.inject({method:'GET',url:'/subscription-accounts/projects/ALPHA/status',headers})).statusCode,403);
  assert.equal((await post('/subscription-accounts/projects/ALPHA/priority')).statusCode,403);
  assert.equal((await app.inject({method:'PUT',url:'/scheduler/config',headers,payload:{actor:'forged'}})).statusCode,403);
  assert.equal((await app.inject({method:'GET',url:'/subscription-accounts',headers:{authorization:'Bearer synthetic-personal-service'}})).statusCode,403);
  nowMs+=DEFAULT_FRESH_AUTH_WINDOW_MS+1000;
  assert.equal((await post(`/subscription-accounts/${accountId}/disconnect`)).statusCode,403);
  await store.disableUser(user.userId,'synthetic-admin');
  assert.equal((await app.inject({method:'GET',url:'/subscription-accounts',headers})).statusCode,401);
  await app.close();
});
