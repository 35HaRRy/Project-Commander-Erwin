# HTTP and verified webhook boundary (#127)

## Existing gap and closure

The Jira handler already verified the raw HMAC, and Slack verified HMAC, timestamp freshness,
workspace and current actor/delegated supervisor permission. Neither reserved a durable transport
receipt before dispatch, and an absent Jira secret accidentally enabled a synthetic unsigned edit
endpoint. HTTP protection headers and endpoint-class throttling were absent. The changes below
retain the existing Jira allocation, edit reconciliation, Run/command idempotency and Slack actor
authorization. A webhook payload, verified or not, does not bypass Project admission, holds or
human gates.

### Webhook transport and durable replay receipts

- Jira: HMAC-SHA256 of the exact request bytes; reject missing/blank secret, missing, malformed or
  incorrect signature. Keep the raw-body n8n forwarding path. Do not trust an unauthenticated
  delivery-ID header, even if it changes on a replay.
- Slack: HMAC-SHA256 of the signed version/timestamp/body tuple, a five-minute timestamp window,
  plus the existing workspace/user/Project checks. Reject empty signing secrets as well. The stable
  receipt hashes the authenticated body, not the volatile timestamp, suppressing a transport retry
  re-signed by the provider with a fresh timestamp.
- `src/webhook-delivery.ts` defines a provider-qualified `VerifiedWebhookDelivery` fingerprint
  returned only after signature verification. The key contains no raw payload, response URL, actor,
  credential or signature. `pgWebhookDeliveryStore` is the shared atomic receipt authority for all
  API replicas. A unique provider/fingerprint row is claimed before any intake, edit, decision or
  recovery dispatch. No client-supplied delivery ID is authoritative.
- Completed identical Jira deliveries return 202 with `X-Erwin-Webhook-Replay: true`, without
  re-entering allocation, status projection or recovery. Completed identical Slack interactions
  return a no-op 200 acknowledgement, without opening a second modal, submitting a second command,
  or sending the response URL/feedback again. A genuinely new signed click still checks current
  authorization and revision and can report the already-recorded/stale decision.
- A concurrent/in-flight delivery gets 503 with Retry-After 1; the original receives success only
  after the callback and receipt settlement succeed. Explicitly failed callbacks support a
  token-guarded retry with attempt count (existing business/domain idempotency still applies).
  If claiming or settling fails, fail closed. A crash/unknown completion leaves a durable
  `processing` receipt; no elapsed timeout silently redispatches it. For Jira, use the existing
  periodic/live-state reconciliation and Task/Run evidence to resolve the affected event. For
  Slack, inspect the durable decision state and use a fresh operator interaction if needed.
  The privileged operator must reconcile ambiguous in-flight evidence before any receipt repair;
  never reset or delete a receipt merely because it is old. A transport failure cannot prove that
  an external side effect did not happen.
- Receipts are retained across restarts and included in backups (migration 058, only the control
  writer may insert/update; readers can inspect status). Do not prune Jira receipts until a
  separately approved freshness/retention policy can reject older payloads. Replay protection
  covers authenticated deliveries received after the migration. During rollout, stop/restrict
  earlier API replicas before reopening intake; rotate the old Jira webhook secret through an
  authorized change if previously captured signatures must become invalid.
- #188 can reuse this verified identity and receipt fence, attach its approved workflow match
  and dispatch **inside** the same claimed callback, and pass the verified identity through its
  admission chain. Matching event text alone is not authorization. The existing downstream Jira
  changelog/Run and Slack command/revision checks remain necessary for separate provider-signed
  deliveries concerning the same business event.

Unsigned `POST /tasks/:jiraKey/jira-edits` is a fixture-only path; API authentication alone cannot
turn arbitrary client JSON into verified Jira evidence. The API explicitly enables it only in
`ERWIN_DEPLOYMENT_MODE=test` or `development`, with
`ERWIN_ALLOW_UNSIGNED_JIRA_EDITS=true` and no Jira signing secret. Production always disables
it. The local Compose stack defaults to disabled; isolated CI sets the flag explicitly. The
production Compose file does not expose that flag. With no Jira configuration, the signed endpoint
fails closed (401); partial signing configuration is rejected at startup.

## TLS and browser headers

The API/maintenance HTTP hooks return CSP, `X-Frame-Options: DENY`,
`X-Content-Type-Options: nosniff`, and no-referrer policy. CSP permits same-origin scripts,
styles, fonts, images and requests, and permits inline **styles only** for existing chart
and budget width/position properties. It forbids inline scripts/eval, object embedding,
framing and foreign resource fetches. Dashboard assets remain served at their existing
same-origin paths; OAuth navigation uses links, not third-party scripts.

HSTS (`max-age=31536000`) is sent only on HTTPS, including TLS terminated by an explicitly
trusted proxy. Set `PC_ERWIN_PUBLIC_API_URL` to the external HTTPS origin as previously required.
By default the API trusts no forwarding headers. For reverse proxy TLS, explicitly set
`ERWIN_TRUSTED_HTTP_PROXIES` to the immediate proxy's actual IP or narrowly scoped CIDR(s)
(comma-separated). Confirm the peer address in the deployment topology; do **not** configure
a blanket trust or a user-reachable proxy network. The proxy must strip client-provided
`Forwarded`/`X-Forwarded-*` headers, then supply its own authoritative proto/host/client
address. Without verified TLS transport there is no HSTS; HTTPS public cookie settings still
require Secure, and on local HTTP an untrusted forwarded-proto header cannot change cookie
handling. Keep the internal API and maintenance service private. For production, Compose manages the
one exact ingress peer via `ERWIN_INGRESS_PROXY_IP` (not an arbitrary CIDR). It validates the
canonical HTTPS configured origin, and browser cookie sessions require both verified transport
and the session CSRF token plus exact Origin for mutations. See [secure dashboard and evidence
links](secure-dashboard-origin.md) for the private proxy topology, allowed routes and isolated
HTTPS acceptance tests. No production exposure is performed by the code change.

## Throttling and observability

Token buckets run before body parsing, database authentication or dispatch; separate endpoint
classes allow normal provider bursts without giving auth or mutation routes the same capacity:

| Endpoint class | Requests/minute per observed client (initial burst and refill) |
| --- | ---: |
| Jira webhook | 240 |
| Slack interaction | 120 |
| Auth | 60 |
| Other API reads / readiness | 1,800 |
| Other writes | 600 |

Each class also has an aggregate per-instance cap of 8 times the client rate, bounded client
storage (4,096 keys, idle expiry), and HTTP 429 with Retry-After. Fastify's verified client peer
or explicitly trusted forwarded client address is the only key. Query-string changes cannot
create a new endpoint bucket. Liveness and static dashboard assets are exempt to preserve
availability and hashed asset caching. These are application-instance limits; a multi-replica
public deployment should also cap bursts at the trusted ingress proxy (#137). The PostgreSQL
replay reservation is shared across replicas regardless of local limiter state.

The structured `http.ingress` audit records allowlisted endpoint/outcome, opaque verified
receipt fingerprint, attempted retry, duration and applicable Task reference/Project/Run/
execution identifiers. The API exports analogous best-effort OTLP spans when configured;
no model usage or cost is assigned to webhook ingress. It does not record raw bodies,
signatures, authentication headers, response URLs, user identity or exception text. Logs
strip request URLs/query strings, and collector failure cannot affect the durable receipt
or dispatch.

## Verification

Local entry-point tests cover missing/invalid signatures, raw-body HMAC, concurrent transport
replay, explicit known-failure retry versus ambiguous settlement, fixture-only edits, distinct
human decision interactions, CSP-compatible dashboard asset responses, trusted proxy and secure
cookie treatment, synthetic signed webhook bursts and excessive traffic, and telemetry redaction
with a failed collector. The full isolated Compose CI exercises real HTTP sockets, PostgreSQL
claims across API replicas and restart, real production-mode negative routes, existing
n8n/Slack fake-provider integration, browser dashboard behavior, protected Jira intake and
historical workflow replay. No live provider calls or production deployment are needed.
