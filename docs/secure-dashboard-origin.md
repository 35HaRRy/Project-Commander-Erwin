# Secure dashboard and Run evidence (#137)

Issue #137 delivers the implementation, production configuration and isolated HTTPS
acceptance. The owner-approved operational proof is tracked separately in
[#225](https://github.com/35HaRRy/Project-Commander-Erwin/issues/225), an operator-owned
critical issue that depends on #137. Merging #137 is not authorization to deploy or
modify public DNS, firewall, credentials, integrations or certificate issuance.

## One HTTPS origin

Production Compose starts the explicitly versioned official Caddy 2.11.9 Alpine image on its own network shared only with the API. All other
services remain on the original Compose network. PostgreSQL, Temporal, worker, maintenance
worker/API and n8n have **no published host ports**. The production API no longer has a host
bind. Caddy's exact IPv4 address is the only trusted forwarding peer; its fixed address is
outside the dynamic API replica range. It replaces Host and X-Forwarded-Host/Proto/For and
removes Forwarded and X-Real-IP. Caddy rejects mismatched HTTPS SNI and Host. Only HTTP/1.1 and HTTP/2 are served; no QUIC/UDP listener is published. Never
add a second client-facing proxy or trust a broader network without a new topology review.

Use a canonical `PC_ERWIN_PUBLIC_API_URL=https://erwin.example.com` (placeholder; supply
your own approved DNS name, no slash, path, port, query, credentials or fragment). Production
fails startup for an HTTP/loopback origin or missing/non-exact trusted peer configuration.
Caddy automates HTTP-to-HTTPS redirection, certificate issuance and renewal with persistent
`ingress-certificates` and `ingress-config` volumes. Do not use `down --volumes` during normal
maintenance: it removes certificate state and all database data. Do not copy a certificate
private key into a repo or log.

Only explicit route families in `ingress/erwin-routes.caddy` are published:
- Dashboard shell/assets, auth/session, dashboard and emergency-control APIs.
- Dashboard's existing assignment and subscription settings endpoints (RBAC and fresh
  session requirements remain enforced).
- Authenticated Task/Run/report/timeline reads, plus the scoped recovery/cancellation and
  notification reconciliation commands that the operator UI uses.
- Signed `POST /webhooks/jira`, `POST /webhooks/slack/decisions`, and minimal liveness.
  No other webhook methods, simulated Run creation, unsigned Jira edit fixture, internal
  maintenance/scheduler/incident/memory APIs, Temporal history/UI or n8n routes.

Internal authorized service clients can continue using the private API and maintenance
endpoints by their Compose DNS names with scoped bearer credentials. No public CORS
exception is needed. Use the authenticated dashboard detail route in notifications:
`https://<approved-origin>/dashboard/tasks/<Task-reference>/<Run>`. Signing in via an
approved GitHub/Google identity returns to that route. The shell is not evidence; the
subsequent API fetch requires a valid session or scoped read token. A trace/workflow/Run
identifier alone is never authority. Path-named Run/Task/Project identity determines
authorization. All explicit path/body/query Project and Task selectors must agree before
protected evidence is read or changed. Memory-context pin, Retro and invalidation derive
the destination from the Task reference rather than trusting body overrides; explicitly
global mutations require global permission. Unfiltered or opaque internal memory API
operations require global authority unless the handler consumes an authorized scope.

Cookie-session operations require the configured HTTPS origin and trusted effective host
and scheme. POST/PUT/PATCH/DELETE also require an exact nonempty Origin and CSRF token
bound to the same PostgreSQL-backed session. Foreign, ambiguous, missing or null Origin,
spoofed forwarding headers and expired/revoked sessions fail closed. OAuth callbacks retain
single-use, browser-bound state and use the same canonical transport; the external IdP's
GET redirect is not a browser API mutation. Protected responses are `Cache-Control: no-store`.
Service bearer clients and separately signature-verified webhooks do not require browser
CSRF headers.

Production Slack decision/reminder and escalation links and Jira remote links/comments
are built from the configured origin and exact Task/Run identity at the activity delivery
boundary. Historical workflow gate IDs, revisions, reservations and replay inputs remain
unchanged. Previous workflow histories and old external messages are not rewritten.
Local development still permits the legacy loopback evidence setup; use one explicit
`PC_ERWIN_PUBLIC_API_URL` (for example `http://127.0.0.1:5173` when using Vite) for
local browser mutations and OAuth callbacks.

## Operator rollout and operational proof (#225; not executed by #137)

1. Inspect `.env.production.example` and configure real secrets through the approved
   private secret store. Choose an unused ingress subnet, dynamic API subrange excluding
   Caddy's static peer IP, and host ports. The default bind is loopback; only explicitly
   configure reachable `ERWIN_HTTP_BIND` (`0.0.0.0:80`, for example) and
   `ERWIN_HTTPS_BIND` (`0.0.0.0:443`) after approving public access. No backend port
   mappings are needed.
2. Ensure the approved DNS name resolves to this ingress, and permit certificate
   validation and HTTPS on ports 80/443. Caddy needs outbound access to its ACME CA.
   Register exact OAuth callback URLs `<origin>/api/auth/callback/github` and
   `<origin>/api/auth/callback/google` for enabled providers. Update signed Jira/Slack
   webhook URLs to the two routes above, and keep n8n delivery private. Prepare a
   preauthorized Project viewer and admin before testing.
3. Validate the rendered production Compose config without secret output in shared
   logs, and validate the Caddyfile using the pinned Caddy image. Start only after
   operator approval. Confirm certificate validity, HTTPS redirection, protected
   evidence, forged/foreign Origin and wrong-Project denials, and unexposed internal
   ports. Verify service bearer/signed webhook operation against authorized integrations.
   Check renewal logs and certificate expiry before actual renewal is due.
4. Keep Caddy's named volumes during recreation to retain certificate/account state.
   If HTTPS or the proxy cannot be verified, leave access private, undo the public
   firewall/listener change and inspect local service health with `docker compose exec`.
   Do not fall back to an insecure API port or relax origin/CSRF/Project checks.

## Acceptance evidence

The regression suite reproduces missing-Origin and path-vs-query authorization failures,
tests nonempty exact Origin/token, proxy trust, cross-replica session switch and expiry,
Task/Run scope, protected caching, telemetry failure, and synthetic Slack/Jira link
projection. `test/secure-dashboard-origin.test.mjs` runs a real loopback TLS edge and two
Fastify instances using one synthetic session and a temporary private certificate, without
contacting an external IdP. The production Compose integration test uses
`test/fixtures/compose.production-ingress-test.yaml` (never for production): it validates
the production ACME configuration, runs the **same** Caddy route and forwarding config with
`tls internal`, tests TLS with its specific trusted CA, authenticated Project evidence,
signed-only ingress, private services, same PostgreSQL session across API recreation,
cookie revocation, signed-byte/replay behavior and persistent CA storage. An isolated upstream failure verifies Caddy logs do not retain OAuth callback queries or Cookie/CSRF headers. Run via `npm run test:production-isolation`
and the full CI/replay suite.

The private-CA test verifies the real TLS/route boundary and persistent certificate state,
not actual public ACME issuance, renewal or external OAuth/Webhook connectivity. Those
require the approved production DNS, network and provider configuration and are explicitly
tracked under [#225](https://github.com/35HaRRy/Project-Commander-Erwin/issues/225).
The implementation acceptance for #137 is configuration validation and isolated TLS, not
public issuance or renewal. #225 must independently verify public access and issuance,
certificate persistence across restart, automated renewal, authorized live connectivity,
and sanitized deployment/rollback and renewal-monitoring evidence. The operator must
approve the target and each live action before proceeding. Ingress denial telemetry emits sanitized endpoint/outcome,
applicable Task/Run and duration (no headers, cookies, credentials, request body or trace
payload). It is best effort; collector failure never changes authorization or dispatch. Caddy error logs remove the entire request object and response headers; request access logs are not enabled.

## F6 decision and rendering recovery (#144)

The dashboard's decision POST can receive a structured `STALE_CSRF` only on
a same-origin, trusted browser request with a nonempty mismatched session
token, after Project/role/fresh-auth authorization and before the decision
handler. Missing/foreign origin, invalid transport, missing token, expired
session and genuine permission denial do not produce this retry signal.
The client re-reads the authenticated session without cache, confirms the
same session and user with a different token and retries the exact serialized
Run/execution/gate/revision/round/action/reason once. No other error or
second stale rejection is automatically retried. Existing Lead decision
idempotency still determines accepted/duplicate/stale outcomes; uncertain
transport responses require a fresh Task read before a further human action.

Config and session read failures have retry states; retrying is a read only.
The application and route/evidence boundaries recover from render failures
without replaying mutations. A failed evidence panel blocks decisions until
a successfully rendered fresh snapshot. An in-memory form draft is scoped
to the current route, authenticated session and exact decision binding; a
page render recovery retains the draft, while navigation, session change
or a new revision discards it. No input is saved to browser storage.

Local synthetic auth and frontend transport tests exercise retry scope.
Browser tests exercise config/session rejection and recovery, render
exceptions, uncertain responses and exact one-time CSRF replay; Compose
rotates a synthetic PostgreSQL session token during a real pending Temporal
plan decision and confirms the first accepted result remains authoritative.
Production pilot evidence is operator-owned under #194; these are isolated
tests, not a deployment or live provider verification.
