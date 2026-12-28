# Project onboarding and offboarding

Use the project lifecycle operator command with Node.js 24 or later. It controls whether Jira intake may accept work for a project; it never stores credential material in PostgreSQL or in the project repository.

## Settings

Save the project settings outside version control:

```json
{
  "repository": "example/second-project",
  "jira": { "baseUrl": "https://example.atlassian.net", "projectKey": "SECOND" },
  "confidential": true,
  "permittedProviders": ["anthropic", "openai"],
  "budget": { "monthlyUsd": 100, "perTaskUsd": 10 },
  "deploy": { "enabled": false, "target": null },
  "standardsOverrides": {
    "additionalSpecificationSections": ["Rollback"],
    "additionalPlannerInstructions": ["Use the project API style guide."]
  },
  "operations": {
    "workspaceRoot": "/var/lib/erwin/workspaces/second-project",
    "credentialNamespace": "second-project"
  }
}
```

`workspaceRoot` and `credentialNamespace` are isolation boundaries. Workspace roots must be clean absolute paths and may not overlap or nest inside another managed project; credential namespaces must be namespace-shaped and unique. The repository and Jira project key are unique too. Settings are validated before any external write.

## Migrate

Apply the lifecycle table migration once with a database identity allowed to create tables and grants:

```sh
PROJECT_LIFECYCLE_DATABASE_URL=postgresql://erwin:...@host:5432/erwin \
  node dist/project-lifecycle-command.js migrate
```

Docker Compose applies `db/013-project-lifecycle.sql` through its `migrate` service. Installations outside Compose use the `migrate` command or their normal migration process.

## Onboard

Supply already-authorized GitHub and Jira credentials in the environment (`GH_TOKEN` or `GITHUB_TOKEN`, `JIRA_EMAIL`, and `JIRA_API_TOKEN`). GitHub Enterprise uses an HTTPS `PROJECT_LIFECYCLE_GITHUB_API_URL` or `GITHUB_API_URL`. Then run:

```sh
node dist/project-lifecycle-command.js onboard /path/to/project-settings.json
```

The command:

1. Registers or re-reads the lifecycle row with intake disabled.
2. Creates the branch `pc-erwin/onboard/<project-key>` and one reviewable pull request for missing `AGENTS.md`, `CLAUDE.md`, `docs/standards/`, `memory/`, and `specs/` scaffolding. Files already present on the default branch are project overrides and are never overwritten. Re-running the command reuses the branch and open pull request; if an old scaffold pull request merged but required files later disappeared, it opens a replacement pull request instead of treating the old merge as sufficient. It also moves a ready project back to `scaffolding` and disables intake until verification completes.
3. Re-checks repository access, default-branch protection, required checks, current CI results, and the applicable merge path.
4. Enables intake only when the scaffolding pull request is merged (or no scaffolding was missing) and readiness allows work.

Exit `0` means the project is ready and intake is enabled. Exit `1` means a durable state was recorded but onboarding is still waiting for the scaffolding review or is blocked by readiness. Exit `2` means the attempt failed before completion; repeat the command after fixing the input or environment.

## Offboard

Only a named human actor may offboard. Choose exactly one active-work mode:

```sh
node dist/project-lifecycle-command.js offboard SECOND drain owner@example.com
node dist/project-lifecycle-command.js offboard SECOND cancel owner@example.com
```

The first state change stops new intake immediately, before active work is inspected. The first recorded mode is authoritative; a later request with the other mode fails instead of silently changing the offboarding decision.

- `drain` leaves active Runs untouched. Repeat the command; when no active Run remains, access revocation starts.
- `cancel` requests cancellation for every active Run once. Cancellation itself remains a recorded human decision. Repeat the command; when the cancelled Runs are no longer active, access revocation starts.

Set `TEMPORAL_ADDRESS` for both modes so the command can distinguish active workflows from stale dispatch records.

Access revocation is performed by the operator-configured `PC_ERWIN_PROJECT_REVOKE_COMMAND`. The command receives one JSON argument:

```json
{
  "action": "revoke-project-access",
  "projectKey": "SECOND",
  "repository": "example/second-project",
  "credentialNamespace": "second-project"
}
```

It must revoke or disable every short-lived credential issuance path in that namespace, be idempotent, exit `0` on success, and optionally print a JSON acknowledgement. Its stderr is intentionally not recorded. Access is revoked only after the active-run list is empty. When revocation succeeds, the project becomes `retired`; retirement is terminal for that project identity. Repeating offboarding after retirement performs no additional cancellation or revocation.

## Intake behavior

The worker first looks for a lifecycle row matching the Jira key prefix. A managed project is admitted only when that row is `ready`, has `intake_enabled=true`, and has passing readiness; offboarding, blocked, scaffolding, and retired rows never fall back to another pilot record. The final Jira Run claim applies the same lifecycle predicate in PostgreSQL, so an issue lookup already in flight cannot register new work after offboarding stops intake. Managed projects route Jira API calls to the cloud ID discovered during readiness, or directly to their configured site when direct authentication succeeded. If no lifecycle row exists for the key, the legacy single-pilot record remains supported as a fallback.
