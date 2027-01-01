# Connect, test and disconnect personal subscriptions

PC Erwin links provider accounts by alias while the provider owns sign-in and credential storage. The API never accepts tokens, passwords, OAuth codes, or credential-shaped command arguments. Paid API credentials, when explicitly chosen, must already exist in the allowlisted process environment or the provider credential store.

## Connect and inspect

`POST /subscription-accounts` creates or reconnects an account for a `(provider, accountAlias)` pair and immediately runs the harmless ACP validation session. A verified human owner must be authenticated; any submitted `actor` is replaced by the verified identity. The billing choice and connection decision are written to the append-only `control_actions` audit log. The response contains the alias, provider, billing choice, connection state, dated validation result, usable capabilities, authentication failure reasons, session-usage visibility, and quota visibility. ACP v1 does not expose remaining five-hour or weekly provider quota; PC Erwin reports that limitation together with any session usage the provider emitted. The ADR-0009 own-counter fallback is later budget work, not part of this account API.

Supported providers are `claude-code` and `codex`. Multiple accounts may use the same provider because identity is the account alias, not the provider. Provider credential stores must be isolated: set a distinct absolute `configHome` for each account. PC Erwin normalizes it, maps it to `CLAUDE_CONFIG_DIR` for Claude Code or `CODEX_HOME` for Codex, and rejects another account record that would use the same credential-store location, even if that record is disconnected. Remove the previous unreferenced account before deliberately reusing its store.

Subscription billing requires the operator's dated automation-terms confirmation and reference. Paid API access is unavailable until `paidApiOptIn` and `paidApiOptInAt` are deliberately supplied. Connection configuration is stored only so the account can be retested; it is omitted from API responses. Provider processes receive only an explicit nonsecret environment allowlist, plus the provider API credential variable when `paid-api` was deliberately chosen; service variables such as `DATABASE_URL` are not passed to them.

`GET /subscription-accounts` lists the current verified owner’s active accounts. Add `?includeDisconnected=true` to include disconnected records and pinned Run references.

## Provider-managed sign-in

If validation reports `authentication-unverified`, inspect `capabilities.authentication.methods` and call:

`POST /subscription-accounts/:accountId/sign-in` with `actor`.

Optionally pass `methodId` when the provider advertises more than one method. For a protocol-driven `agent` method, PC Erwin calls ACP `authenticate`; the provider performs the sign-in flow and no credential material enters PC Erwin. After the flow, PC Erwin reruns validation and stores the new dated capability report. A terminal-only method cannot be embedded in this API; complete the provider's own terminal flow, then retest.

The Compose API image does not embed provider CLI adapters. For a real provider installation, mount or install the adapter commands and persistent writable configuration directories in the API container (or use a native installation), then configure trusted server environment variables (`PC_ERWIN_CLAUDE_ACP_COMMAND` / `PC_ERWIN_CODEX_ACP_COMMAND` or `PC_ERWIN_ALLOWED_ADAPTER_DIRS`, `PC_ERWIN_ALLOWED_WORKSPACES`, `PC_ERWIN_ALLOWED_CONFIG_HOMES`, and optionally `PC_ERWIN_ALLOWED_ADAPTER_ARGS`). The server resolves binaries, workspaces, arguments and isolated credential directories against that trusted configuration before launching any adapter; arbitrary client executables, symlink escapes, unapproved arguments, and paths outside approved roots are rejected without spawning a process. Do not mount or copy credential files into the repository.

## Test, disconnect and remove

`POST /subscription-accounts/:accountId/test` reruns validation for a connected account. Disconnected accounts cannot be tested until they are reconnected.

`POST /subscription-accounts/:accountId/disconnect` with `actor` removes PC Erwin access immediately while leaving the provider session itself untouched. `POST /subscription-accounts/:accountId/sign-out` with `actor` additionally invokes the provider-managed ACP `logout` when the agent advertises it, and disconnects PC Erwin access regardless of whether provider sign-out is supported.

`DELETE /subscription-accounts/:accountId?actor=...` removes an unreferenced account record. If a Run pinned the account, the account is disconnected instead of hard-deleted so the pinned assignment remains available for fallback and escalation. The removal decision remains in `control_actions` even when the account row itself is removed.

## Migration 011

`db/011-subscription-accounts.sql` creates the subscription account, validation and Run reference tables. The `migrate` Compose service applies it automatically on startup, to fresh and existing volumes alike. See [schema migrations](local-simulation.md#schema-migrations).

## Personal ownership and explicit Project access

User Profile is the personal lifecycle surface. Connecting, retesting, authorizing, changing grants and disconnecting require a verified human owner; an actor field or a service credential cannot take ownership. New accounts default to Selected projects with an empty set. Select specific accessible project keys, All my projects (current membership, including the user's global role), or No project access. The owner can revoke at any time. Current active ownership and project access are rechecked before an unattended model prompt, and again during capacity reservation. Reconnecting after disconnect or changing billing/configuration requires a fresh explicit grant. Persisted model/provider pins and eligibility checks remain in force. Existing legacy unowned accounts are not automatically adopted or executable; retain their history and have a verified owner separately re-onboard using a new isolated connection, never infer ownership from an alias. Do not copy credentials into a migration or audit.

- `POST /subscription-accounts/:accountId/grant` takes `mode`, `projectKeys`, and the current `expectedRevision` returned as `projectAccess.revision`. A successful change replaces the revision; stale writes fail. Owner grants do not confer any provider eligibility, monetary permission, or extra role privileges.
- `GET /subscription-accounts/projects/:projectKey/status` reveals only granted account IDs, provider, connection/validation status, and Project ordering to a verified Project administrator. Personal configuration, provider authentication material, billing terms and account-owner views are not returned.
- `POST /subscription-accounts/projects/:projectKey/priority` takes `accountIds` in preferred order, and `expectedRevision` (`null` only on first write). It orders already-authorized same-provider fallback candidates without adding options to the globally approved #141 fallback policy or escaping quota, budget, role, privacy, review separation or the verified provider interruption requirements. Removal of a grant always wins over a stale ordering.
- `GET /subscription-accounts/:accountId/consumption` reports the owner's account-linked call count, unfinished calls, recorded input/output tokens, missing usage, and recorded cost (including estimates), joined once by the exact native call ID. It intentionally does not invent missing provider usage, claim provider invoices, or double count reservations. Legacy and fixture calls without account-linked capacity evidence are not included.

Eligibility for unattended use still depends on verified terms, pricing and data-use evidence under #195. No account grant can enable a paid API call without the existing explicit account and Task consent. Quota admission is independent and shared-policy exhaustion cannot be bypassed by selecting a different account. Revoked/disconnected accounts fail closed for new prompts, including already pinned Runs; already-dispatched provider work cannot be retroactively recalled.

For multi-owner deployments, the configuration directory is required on every registered personal connection. Use a canonical absolute path under a server-approved canonical credential root; symbolic aliases (including aliases inside the root) are rejected. Account directories cannot overlap or be shared between providers or different accounts. Existing unowned paths are reserved without assigning an owner, and removal of a previously owned account preserves its reservation because provider-managed logout and directory cleanup are distinct actions. The same verified owner may explicitly reconnect their own exact directory for the same provider and alias after removing its record, but a different user cannot adopt it. Use a newly provisioned, separate canonical directory for any verified new owner; never copy another account's credential files. Credential directory allocation is committed to a verified owner, provider and alias before validation; only the short allocation transaction is serialized, not provider validation; grant revocation/disconnect remains independent. A configuration previously relying on an implicit default, symbolic alias, or shared/nested credential directory must be re-onboarded safely before use.
