# Run telemetry (OTLP)

Issue #175 adds an opt-in, bounded OTLP/HTTP JSON trace exporter to the Lead worker. Temporal remains the orchestrator; PostgreSQL's append-only events and budget ledger remain the authoritative evidence. Telemetry is deliberately best effort, not an alternate event store.

## Configuration

Point the worker to an operator-controlled OpenTelemetry collector with an OTLP HTTP receiver, using one of:

- `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318`
- `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://collector.example/v1/traces`

Use an internal protected network or HTTPS. Credentials in URLs, query strings and fragments are rejected. Redirects are disabled. No endpoint means disabled; `OTEL_SDK_DISABLED=true` also disables it. The worker does not require the collector to start, and does not change the production service network, privileges, or credentials.

The exporter queues at most 256 spans, batches up to 64, and sends asynchronously with a two-second request deadline. It never retries a possibly accepted batch; collector downtime or an overloaded queue can lose telemetry but does not alter workflow results or duplicate authoritative events. Consequently, reconcile operational dashboards with PostgreSQL, not with a sum of telemetry spans.

### Native Claude Code logs (optional; production blocked by #209)

For isolated synthetic tests only, set `PC_ERWIN_NATIVE_CLAUDE_TELEMETRY=true` with the preceding tracing configuration to enable Claude Code native event collection. Do not activate native Claude telemetry in production until [#209](https://github.com/35HaRRy/Project-Commander-Erwin/issues/209) passes authorized live-provider and managed-settings validation. The worker opens an ephemeral **loopback-only** receiver. Each Claude Code adapter process gets a dedicated random short-lived route and an explicit OTLP HTTP/JSON logs-only environment; raw prompts, responses, tool content/details, raw API bodies, metrics, and native detailed tracing are disabled. The relay caps request size and accepts only specific native event types and selected structural values, never original log bodies or raw resource attributes. Exported identifiers originating from agents are hashed. The route expires when the adapter shuts down.

This relies on the installed Claude Code adapter passing the configured environment to Claude Code, and on managed settings not redirecting telemetry to some other endpoint. Review local/managed Claude settings before opting in: do not enable native telemetry if enterprise or gateway policy overrides the relay. When disabled or unavailable, the ACP instrumentation still covers visible protocol activity; it cannot claim visibility into provider-internal API calls or compaction events that are not emitted. See [Claude Code Monitoring](https://code.claude.com/docs/en/monitoring-usage).

## Correlation

Find service `pc-erwin`, then filter on `erwin.task.reference` (the existing Jira reference) and `erwin.run`. The trace ID is SHA-256 over the stable legacy Run key, truncated to 16 bytes; this is a trace correlation ID, not a Task ID. Inspect `erwin.workflow.id`, `erwin.execution.id`, `erwin.project.key` (using the existing Jira Project key resolver), `erwin.activity.id`, `erwin.attempt`, and `erwin.step.number` where applicable. The optional `erwin.task.id` is absent until supplied by a real Task identity (#149); no synthetic Task ID is fabricated.

ACP spans inherit the activity trace and have hashed `erwin.session.id`, `erwin.prompt.id` and `erwin.tool.id` when available. With the native relay enabled, `erwin.adapter_session.id` also joins ACP and Claude Code native records from one launched adapter process even if each reports a different provider session identifier. Native events retain hashes of their own actual session/prompt/tool IDs. Each valid OTLP log timestamp is retained at nanosecond precision, with duration anchored to its source time rather than batch arrival; unset, malformed, out-of-range, or implausibly future timestamps fall back to receipt time. The versioned telemetry scope is `pc-erwin.run/1`; the pinned role version (#171) is recorded as `erwin.role.version` on role ACP/native records without changing Run identity. `lead.role.validated` and `lead.role.rejected` use enumerated reason codes and do not include provider output or tool parameters. See [portable role contracts](role-contracts.md).

Coverage:
- `lead.activity` spans every Run-scoped registered worker activity (duration, attempt and success/failure), including existing paths for planning, implementation, verification, approval, deployment, intake, recovery and scheduler-related activity. No activity arguments or outputs are captured.
- `lead.step.*` only after actual PostgreSQL insertion; terminal duration is the authoritative recorded duration.
- `lead.approval.decision` and `lead.memory.proposal` only after actual insertion; no actor, reason, title, lesson, evidence, or proposal content.
- `lead.budget.settlement` only after a new committed settlement, never a duplicate. Settled actual cost and tokens are authoritative ledger evidence; ACP and Claude usage fields are **samples**, not additive accounting. Reservation, release and other budget transitions remain in the authoritative ledger and activity traces.
- `acp.session.*`, `acp.request`, `acp.prompt`, `acp.api_error`, `acp.tool.*`, `acp.usage`, and `acp.compaction` when the adapter reports it. Provider-specific Claude native events include sessions, prompts, API request/error, tool decisions/results and compaction when actually emitted. No command, tool name or arguments, path, terminal output, provider error message, prompt text, API request or response body, or credentials enter exported spans.

## Verification and owner-approved scope split (2026-12-31)

`npm run build && node --test test/telemetry.test.mjs` exercises the real ACP child process fixture, local OTLP-shaped HTTP receiver, duplicate-row suppression, retries, collector outage, disabled config, concurrent flush, and malicious Claude log contents. It joins one simulated Claude ACP process and native events across different provider IDs. The test is included in CI via `test:acceptance-tests`.

For the actual, no-spend collector smoke test, use a trusted local OpenTelemetry Collector 0.123.0 executable and run `npm run build && node test/telemetry-collector-smoke.mjs /path/to/otelcol`. The script starts an ephemeral loopback OTLP receiver and local-only OTLP export sink, launches only the synthetic ACP/native fixture with no provider credentials, and validates one trace ID, shared adapter-session identifier, Lead/ACP/native spans, zero drops, and absence of the injected prompt and invented Task ID. The collector and sink are stopped at completion. Verified with the official OpenTelemetry Collector OTLP distribution 0.123.0.

This proves the shared telemetry foundation (#175), not real Claude API behavior. The genuine Claude Code CLI was not invoked because no authorized, network-isolated real CLI harness was available; no external provider access, paid calls, or credentials were used. The owner retained the mandatory live-provider validation in [#209](https://github.com/35HaRRy/Project-Commander-Erwin/issues/209). In an explicitly authorized nonproduction Run that issue verifies actual CLI/ACP and real native API/compaction events, managed collector configuration, retry/outage behavior, redaction, and authoritative records. #209 must pass before the real pilot #194 and before enabling unverified native Claude telemetry in production, but does not block development using the shared foundation.