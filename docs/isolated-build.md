# Isolated project builds

PC Erwin prepares every project build in its own git worktree and runs the project's setup, maintenance and build instructions inside a hardened Docker sandbox. The operator command is:

```sh
node dist/run-isolated-build.js <build-request.json> <build-record.json>
```

The command prints the same JSON record it writes. Its exit code is `0` when the build succeeded, `1` when the build failed or was blocked by a prerequisite, and `2` when the request or record path is invalid. The record is written atomically; existing output is replaced only by a completed record.

## Build request

```json
{
  "repositoryPath": "/path/to/project-checkout",
  "ref": "HEAD",
  "jiraKey": "PILOT-9",
  "run": 1,
  "role": "implementer",
  "workspaceRoot": "/path/to/pc-erwin-workspaces",
  "environmentFile": "environment.yaml",
  "cleanup": false
}
```

`repositoryPath`, `jiraKey`, `run` and `workspaceRoot` are required. `repositoryPath` may name the checkout root or a directory inside it. `ref` defaults to `HEAD`, `role` defaults to `implementer`, and `environmentFile` defaults to `environment.yaml`. `jiraKey` may use only letters, digits, underscores and dashes, which keeps workspace paths and Docker names predictable.

The workspace identity is `<workspaceRoot>/<jiraKey>/<run>/<role>`. Retrying the same Run and role reuses the same worktree, so package-manager caches, build artifacts and interrupted evidence are preserved. Concurrent work is isolated by using a different Run or role. Workspace ownership is claimed with atomic per-process claim files; a second attempt to use the exact workspace while it is active is blocked rather than interleaving commands, and claims left by an interrupted process are recovered without deleting another retry's live claim.

`cleanup` is explicit and destructive: after a terminal build result it removes the worktree registration, worktree files, state and evidence for that workspace. Use it only when the Run no longer needs inspection or retry.

## Project instructions

The project supplies a constrained YAML file named `environment.yaml` at the worktree root:

```yaml
image: node:24-bookworm-slim
initialize:
  - name: install dependencies
    run: [npm, ci]
    timeoutSeconds: 900
    network: allowlist
    allowHosts: [registry.npmjs.org]
    credentials:
      - name: npm-readonly
        env: NPM_TOKEN
        scopes: [npm:read]
        ttlSeconds: 300
maintenance:
  - name: refresh dependencies
    run: [npm, ci]
    timeoutSeconds: 900
knowledge:
  build:
    name: project build
    run: [npm, run, build]
    timeoutSeconds: 600
```

`initialize` runs once for a reused workspace, `maintenance` runs on every attempt, and `knowledge.build` is the build command whose result becomes the step evidence. Changing the sandbox image content or any initialize instruction invalidates the one-time initialization marker and runs initialize again. Each command is a direct executable invocation, not a shell string; no implicit shell expansion is available.

Command fields are:

- `name`: human-readable evidence label.
- `run`: one or more strings; the first item is the executable and must not contain a path separator.
- `timeoutSeconds`: an integer from 1 through 7200.
- `network`: `none` (the default) or `allowlist`.
- `allowHosts`: hostnames or IP literals permitted when `network` is `allowlist`.
- `allowLocalNetwork`: `true` only when the build explicitly needs a trusted local or private service.
- `env`: fixed non-secret, single-line environment values.
- `credentials`: short-lived credential requests described below.

The YAML reader intentionally supports only this configuration shape (nested maps/lists, inline scalar lists, strings, integers and booleans). It is not a general YAML implementation. Anchors, custom tags, multiline documents and other executable configuration features are rejected or treated as invalid input.

## Isolation and permissions

The sandbox image named by `image` must already exist locally. If it is absent, the build is blocked with an actionable prerequisite; PC Erwin does not silently broaden network access to fetch an image.

Every command runs in a fresh container with:

- a read-only container root filesystem;
- all Linux capabilities dropped;
- `no-new-privileges`;
- a fixed non-root UID/GID (`1000:1000` by default, configurable via `PC_ERWIN_SANDBOX_UID` / `PC_ERWIN_SANDBOX_GID`; UID/GID `0` is always rejected);
- CPU, memory, process-count and disk limits (`--ulimit fsize` per-file cap plus workspace byte-quota enforcement via `PC_ERWIN_SANDBOX_DISK_LIMIT_BYTES` / `PC_ERWIN_SANDBOX_MAX_FILE_BYTES`);
- a bounded `/tmp` mounted `nosuid,nodev`;
- the project worktree mounted at `/workspace`, plus a read-only shallow copy of the requested revision's git metadata at `/pc-erwin-git` with repository-local config replaced by a minimal generated format-only config;
- no inherited host environment variables; only minimal runtime values, declared command `env` values, proxy settings and validated short-lived credentials.

When `PC_ERWIN_SANDBOX_REQUIRE_ROOTLESS=true` (the default in `compose.native.yaml`), PC Erwin refuses to run against a mounted host `/var/run/docker.sock` or a non-rootless Docker daemon; operators must point `DOCKER_HOST` at a separate rootless build VM. The daemon must report cgroup v2, the systemd cgroup driver, and memory, CPU quota/period and PID limit support (delegated `cpu`, `memory` and `pids` controllers); otherwise execution is blocked with `rootless-resource-limits-unavailable` before creating the worktree.

When `cleanup: true` is requested, PC Erwin removes the worktree, git metadata, state and workspace directory after a terminal result. If any cleanup step fails, `workspace.removed` stays `false`, the report records `cleanup.status = "failed"` and a `cleanup-failed` prerequisite, and the evidence file is retained on disk for recovery.

The role controls both workspace writes and executables:

| Role | Workspace mount | Approved executable families |
| --- | --- | --- |
| `implementer` | read-write | `node`, `npm`, `npx`, `corepack`, `git`, Python, pip and `make` |
| `test-writer` | read-write | `node`, `npm`, `npx`, `corepack` and Python |
| `reviewer` | read-only | `node`, `npm`, `npx`, `git` and Python |

A command outside the role policy is denied before Docker starts. This static allowlist is intentionally narrow; broadening it is a reviewed role-permission change, not a project configuration override.

## Network policy

Commands default to `--network none`. With `network: allowlist`, PC Erwin creates a temporary internal Docker network, starts a short-lived egress proxy bound only on that network's gateway, and injects proxy variables into the command container. Containers have no direct external route.

The proxy permits only configured `allowHosts`: plain HTTP requests to ports 80/443 and CONNECT tunnels (the normal HTTPS path) to those ports. DNS names must resolve to public addresses unless `allowLocalNetwork` is explicitly true. Localhost, loopback, private, link-local and unspecified addresses are otherwise refused. The proxy listens only for the lifetime of the single command and its internal network is removed afterward.

Allowlisting a host therefore permits HTTP(S) egress to that host, not arbitrary TCP or UDP. Builds should declare exactly the hosts they need rather than broad network access.

## Short-lived credentials

Project commands must never embed production secrets in `environment.yaml`. Instead they declare credential requests. The operator configures:

```sh
PC_ERWIN_CREDENTIAL_BROKER_COMMAND='/secure/path/to/broker --optional-flag'
```

For each unique request PC Erwin invokes the broker with one JSON argument:

```json
{"name":"npm-readonly","env":"NPM_TOKEN","scopes":["npm:read"],"ttlSeconds":300}
```

The broker must print one JSON object. Values must be single-line because they are transported in the sandbox environment file:

```json
{
  "env": {"NPM_TOKEN": "short-lived-value"},
  "expiresAt": "2026-12-15T09:00:00.000Z",
  "scopes": ["npm:read"]
}
```

The returned scopes must match the requested scopes exactly, the expiry must be more than five seconds in the future, and it must not exceed the requested TTL. The credential must populate the requested environment variable. Anything else blocks the step before execution. Because refresh and validation happen immediately before each credentialed step, stale or over-broad credentials never enter the sandbox.

Credential values and common token-looking output are redacted from step output and records. A missing or failing broker produces `credential-refresh-failed`; a scope mismatch produces `credential-scope-denied`.

## Evidence and failure reporting

Each terminal record contains:

- workspace identity, whether it was reused, its HEAD commit and cleanup state;
- which environment phases ran;
- per-step command, sandbox, network policy, exit status, duration, timeout flag and redacted output;
- a SHA-256 digest of the evidence file;
- parsed test-pass count when output contains a conventional count such as `3 passed`;
- machine-actionable prerequisites when the step is blocked or the build reports missing prerequisites.

A failing build may print:

```text
PREREQUISITE: Dependencies are missing | action: Add npm ci to maintenance and retry the build
```

That line is converted into a structured prerequisite so the next operator action is explicit. Bounded, redacted output is preserved in the evidence record even when the build fails. `failed` means the project's command ran and returned a failing result; `blocked` means PC Erwin could not establish a required safety or environment prerequisite and did not run the affected command.

## Operational notes

- Preflight `docker info` before enabling this command on a worker host.
- Bind sensitive host services to loopback or firewall them from Docker bridge networks; Docker cannot make a proxied internal network unable to address its host gateway.
- Pin sandbox images where possible and preload them through the normal host provisioning path.
- Keep `workspaceRoot` on storage controlled by PC Erwin, without commas in its path.
- Use separate workspace roots or at least separate Runs for unrelated concurrent projects.
- Treat evidence as operational data: it is redacted, but it can still reveal command names, file paths and project output.
