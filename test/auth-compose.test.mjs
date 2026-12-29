import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TEST_SERVICE_TOKEN } from './fixtures/test-auth.mjs';

const api = process.env.PC_ERWIN_TEST_API_URL ?? 'http://127.0.0.1:3000';

test('live Compose API enforces authentication, scoped service tokens, and DB-backed token lifecycle', async () => {
  // 1. Public health & auth providers endpoints are reachable without credentials
  const health = await fetch(`${api}/health`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(health.status, 200);

  const providers = await fetch(`${api}/api/auth/providers`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(providers.status, 200);
  const providersBody = await providers.json();
  assert.equal(providersBody.publicRegistrationEnabled, false);
  assert.equal(providersBody.emergencyLoginEnabled, false);

  // 2. Unauthenticated & invalid-token requests to protected endpoints return 401
  const unauthQueue = await fetch(`${api}/api/dashboard/queue`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(unauthQueue.status, 401);

  const badToken = await fetch(`${api}/api/dashboard/queue`, {
    headers: { authorization: 'Bearer not-a-valid-token' },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(badToken.status, 401);

  // 3. Valid scoped service token succeeds and exposes verified service principal
  const session = await fetch(`${api}/api/auth/session`, {
    headers: { authorization: `Bearer ${TEST_SERVICE_TOKEN}` },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(session.status, 200);
  const sessionBody = await session.json();
  assert.equal(sessionBody.kind, 'service');
  assert.equal(sessionBody.actor, 'service:local-dev-cli');

  // 4. Mint a Project-scoped read-only service token in PostgreSQL, verify cross-Project & write denial, then revoke it
  const tokenName = `compose-auth-test-${Date.now()}`;
  const minted = await fetch(`${api}/api/auth/service-tokens`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TEST_SERVICE_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      name: tokenName,
      role: 'viewer',
      scopes: ['api:read'],
      projectKeys: ['ALPHA'],
    }),
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(minted.status, 201, await minted.clone().text());
  const mintedBody = await minted.json();
  assert.ok(typeof mintedBody.token === 'string' && mintedBody.token.startsWith('erwin_svc_'));

  // Authorized ALPHA read -> 200
  const alphaQueue = await fetch(`${api}/api/dashboard/queue?project=ALPHA`, {
    headers: { authorization: `Bearer ${mintedBody.token}` },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(alphaQueue.status, 200);

  // Cross-Project BETA read -> 403
  const betaQueue = await fetch(`${api}/api/dashboard/queue?project=BETA`, {
    headers: { authorization: `Bearer ${mintedBody.token}` },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(betaQueue.status, 403);

  // Write attempt with api:read-only token -> 403
  const writeDenied = await fetch(`${api}/simulated-runs`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${mintedBody.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ jiraKey: 'ALPHA-1', run: 1 }),
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(writeDenied.status, 403);

  // Revoke token -> immediate 401
  const revoked = await fetch(`${api}/api/auth/service-tokens/${encodeURIComponent(mintedBody.tokenId)}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${TEST_SERVICE_TOKEN}` },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(revoked.status, 200);

  const afterRevoke = await fetch(`${api}/api/dashboard/queue?project=ALPHA`, {
    headers: { authorization: `Bearer ${mintedBody.token}` },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(afterRevoke.status, 401);
});
