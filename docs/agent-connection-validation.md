# Validate agent connections through ACP

Run this local operator command before enabling Claude Code or Codex for project work. It starts each configured ACP adapter, runs one harmless sample session, records dated capabilities, and writes no credential material to the output record. The command does not sign the operator in, change provider settings, dispatch a Task, or modify the workspace.

## 1. Install and sign in the adapters

Install the ACP adapters according to their providers and make their commands available on `PATH`:

- Claude Code: `claude-agent-acp` from `@zed-industries/claude-agent-acp`
- Codex: `codex-acp` from `codex-acp`

Complete the provider's supported sign-in flow before validation when using a subscription. The validator reports `authentication-unverified` when ACP says the account is missing, expired, or unauthenticated; rerun the provider sign-in flow and validate again. The command never stores or prints tokens.

## 2. Write the connection settings outside the repository

```json
{
  "connections": [
    {
      "id": "claude-main",
      "provider": "claude-code",
      "accountAlias": "operator Claude subscription",
      "workspace": "/path/to/harmless/workspace",
      "billing": {
        "choice": "subscription",
        "subscriptionAutomation": {
          "confirmed": true,
          "confirmedAt": "2026-12-15T00:00:00.000Z",
          "reference": "Operator checked the current Claude subscription automation terms for this account"
        }
      }
    },
    {
      "id": "codex-api",
      "provider": "codex",
      "accountAlias": "operator OpenAI API account",
      "workspace": "/path/to/harmless/workspace",
      "billing": {
        "choice": "paid-api",
        "paidApiOptIn": true,
        "paidApiOptInAt": "2026-12-15T00:00:00.000Z"
      }
    }
  ]
}
```

Use `claude-code` or `codex` as the provider. `command` and `args` are optional; the defaults are the provider command names above. `workspace` is optional and defaults to the current directory. Use a harmless existing directory because the sample prompt instructs the agent not to inspect or modify files.

Billing is explicit:

- `subscription` requires the operator's dated `subscriptionAutomation` confirmation and reference. The validator removes that provider's API-key environment variable from the child process so a subscription validation cannot silently use paid API access.
- `paid-api` requires `paidApiOptIn: true`, a dated `paidApiOptInAt`, and the provider credential already present in the environment. Supply credentials only through the environment or the provider's own credential store, never in the JSON files.

## 3. Build and run

```sh
npm ci
npm run build
node dist/validate-agent-connections.js /path/to/connections.json /path/to/agent-validation.json
```

`ACP_HEARTBEAT_INTERVAL_MS` may be set to an integer from 1 to 60000; the default is 5000. Heartbeats are validation hooks for the future Temporal Activity and do not change provider state.

The command prints the same JSON it atomically saves. Exit `0` means every connection is `available`. Exit `1` means a dated record was saved with at least one unavailable connection. Exit `2` means the configuration or output path was not usable and no new record should be trusted.

## 4. Read the record

Each connection receives a `validationId`, `validatedAt`, `status`, capability summary, sample-session summary, unavailable reasons, and a correlated log. The sample exercises:

1. ACP `initialize` and, when advertised, the optional read-only `auth/status` method; absence or method-not-found is recorded as unsupported.
2. `session/new` in the harmless workspace.
3. A short `session/prompt`, designed to request one harmless `printf` command through the agent's normal tool flow, and streamed `session/update` notifications.
4. `session/request_permission` handling. The validator rejects permission requests for the harmless validation rather than allowing tool execution; an agent already configured to auto-approve may execute only that harmless `printf` command.
5. `usage_update` capture for session token and cost visibility when the agent provides it.
6. `session/close` when advertised, followed by stdin shutdown and an unforced process exit where possible.
7. Heartbeats around long-running ACP requests.

A connection is `available` only when billing is explicit and respected, authentication and the sample session succeed, streaming, permission handling and usage visibility are observed, and shutdown is clean. Unsupported or unverified cases remain in the dated record: for example missing subscription automation terms, missing paid-API opt-in, unauthenticated accounts, missing `session/close`, missing `usage_update`, no observed permission request, protocol mismatch, or a command that cannot start.

The log correlates events by validation, connection, method, and session where applicable. It records usage and error details but not credential values, credential-like fields, command-line environment values, or account display fields such as email, name, or organization. Keep the record outside version control because it still describes account aliases and provider capabilities.

## 5. Exercise the validator without external credentials

The automated test uses a fake ACP agent and never contacts Claude, OpenAI, or another provider:

```sh
npm run test:acp-validation
```
