# Production installation and credential isolation

`compose.production.yaml` isolates production deployments from the local/CI Compose stack (`compose.yaml` + `compose.maintenance.yaml`).

## Compose separation

- **`compose.yaml` + `compose.maintenance.yaml`** — local development and CI simulation. Includes `github-stub`, development credential defaults, and `temporalio/auto-setup`.
- **`compose.production.yaml`** — production deployment. Has no `github-stub`, enforces mandatory secrets via Compose interpolation (`:?`) and runtime startup validation (`ERWIN_DEPLOYMENT_MODE=production`), uses real `https://api.github.com` endpoints, runs `temporalio/server:1.29.1` with explicit one-shot schema and namespace setup (`temporal-schema-setup`, `temporal-namespace-setup`), and sets `restart: unless-stopped` on every long-running service (`restart: "no"` on one-shot migration/setup jobs).

## Mandatory secrets

Copy `.env.production.example` to a secret `.env.production` file outside version control and populate every required variable:

- `POSTGRES_PASSWORD` — PostgreSQL owner (`erwin`) password.
- `EVENT_WRITER_PASSWORD`, `EVENT_READER_PASSWORD`, `CONTROL_WRITER_PASSWORD`, `MAINTENANCE_WRITER_PASSWORD`, `MAINTENANCE_READER_PASSWORD` — per-role least-privilege PostgreSQL passwords.
- `ERWIN_SERVICE_TOKENS` — JSON array of production API service tokens.
- `MAINTENANCE_API_TOKEN` — bearer token for `maintenance-api`.
- `AGENT_ASSIGNMENT_GITHUB_TOKEN` and `AGENT_ASSIGNMENT_GITHUB_REPOSITORY` — real GitHub credentials and repository target.

In production mode (`ERWIN_DEPLOYMENT_MODE=production`), all runtime services (`migrate`, `api`, `worker`, `maintenance-worker`, `maintenance-api`) fail fast at startup if any required secret is missing, uses a legacy local default (`local-*`), or points GitHub API URLs at a local/non-HTTPS stub.

## HTTP and webhook boundaries

The production Compose stack now includes a Caddy HTTPS ingress. **Do not expose it until the
operator has approved the hostname, DNS, firewall and OAuth callback configuration.** The
configuration change does not provision DNS, open firewall rules, deploy the stack, or obtain
a public certificate. See [secure dashboard and evidence links](secure-dashboard-origin.md)
for the route allowlist, private services, certificate renewal, origin/CSRF checks, safe rollout,
and isolated test evidence (#137). Actual public DNS/firewall, ACME issuance, automated
renewal and authorized live connectivity are a separate operator-owned acceptance issue
[#225](https://github.com/35HaRRy/Project-Commander-Erwin/issues/225), requiring explicit
deployment authorization.

Set `PC_ERWIN_PUBLIC_API_URL` to the exact HTTPS DNS origin (no path, credentials, query,
fragment or nonstandard port). Only the Caddy port mappings are published. The default bind
addresses are loopback; explicitly configure `ERWIN_HTTP_BIND` and `ERWIN_HTTPS_BIND` when
approved to serve a reachable DNS name. The API trusts only Caddy's fixed private peer IP
(`ERWIN_INGRESS_PROXY_IP`); the dedicated ingress network's dynamic API range excludes that
address. Keep the existing [signed webhook receipt database](http-webhook-security.md).
Production never enables unsigned Jira edits, even with no Jira signing secret configured.

## Starting a fresh production installation

`compose.production.yaml` sets `name: pc-erwin-production` so its containers, networks, and volumes stay isolated from the default local checkout project (`project-commander-erwin`). Pass `-p <project>` only if you intentionally run multiple production stacks or upgrade an existing stack under its previous Compose project name. Separate stacks must have distinct ingress subnets, nonoverlapping API address ranges, proxy IPs and host bindings.

```bash
docker compose -f compose.production.yaml --env-file .env.production up -d --wait
```

The one-shot `migrate` service applies `db/*.sql` through `src/migrate.ts`, strips embedded legacy passwords via `db/041-isolate-role-credentials.sql`, revokes `CREATE` on `public` from application roles, and synchronizes each application role's password from the configured environment variables. Subsequent restarts re-run `migrate` idempotently without reapplying recorded migrations.

## Upgrading an existing database and rotating legacy credentials

1. Generate fresh production passwords for `POSTGRES_PASSWORD` and all five application role passwords in `.env.production`.
2. Set `MIGRATION_PREVIOUS_DATABASE_URL` temporarily to the previous owner connection string (for example, `postgresql://erwin:local-postgres@postgres:5432/erwin`).
3. Run `docker compose -f compose.production.yaml --env-file .env.production up -d --wait`.
   - `migrate` connects with `MIGRATION_DATABASE_URL`. On PostgreSQL invalid-password (`28P01`), it connects via `MIGRATION_PREVIOUS_DATABASE_URL`, executes `ALTER ROLE <owner> PASSWORD ...` to rotate the owner password in place, reconnects with the new owner password, applies any pending migrations (including `041-isolate-role-credentials.sql`), and synchronizes all five application role passwords.
   - Existing data and `schema_migrations` records are preserved.
4. Remove `MIGRATION_PREVIOUS_DATABASE_URL` from `.env.production` once the upgrade completes.

## Retired owner-level maintenance migrations

`maintenance-worker` no longer runs SQL migrations or accepts `MAINTENANCE_MIGRATION_DATABASE_URL`. All maintenance schema changes live in `db/*.sql` and are executed exclusively by the one-shot `migrate` service. `maintenance-worker` and `maintenance-api` connect only with least-privilege `maintenance_writer` and `maintenance_reader` roles.
