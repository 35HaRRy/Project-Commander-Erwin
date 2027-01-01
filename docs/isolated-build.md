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
- CPU, memory, process-count and disk limits (`--ulimit fsize` per-file cap plus workspace disk limits via `PC_ERWIN_SANDBOX_DISK_LIMIT_BYTES` / `PC_ERWIN_SANDBOX_MAX_FILE_BYTES`);
- a bounded `/tmp` mounted `nosuid,nodev`;
- the project worktree mounted at `/workspace`, plus a read-only shallow copy of the requested revision's git metadata at `/pc-erwin-git` with repository-local config replaced by a minimal generated format-only config;
- no inherited host environment variables; only minimal runtime values, declared command `env` values, proxy settings and validated short-lived credentials.

### Dedicated rootless VM (native worker)

The native Compose override sets `PC_ERWIN_SANDBOX_REQUIRE_ROOTLESS=true` and accepts **only a worker container running on its own dedicated Linux VM's rootless daemon**, not SSH/TCP or a remote daemon. The operator starts the native stack using that rootless daemon and mounts its local `/run/user/<daemon-uid>/docker.sock` to `/run/erwin-rootless/docker.sock` in the worker only; the ordinary privileged host socket is forbidden. Do not expose the daemon over TCP or mount either socket into sandbox containers.

The worker and build containers use the same fixed nonzero container UID/GID under the same daemon/default user namespace. The operator must grant the *mapped host subordinate identity* access to the checkout, workspace and dedicated rootless socket (not by making all files or sockets world-writable). The worker creates the worktree and private Git pointer as that identity. Same-path bind mounts of the host checkout and workspace root are mandatory. Runtime verifies the current worker container via the local daemon, its identity, socket and identical bind paths; the proxy uses the verified worker container's address on each internal build network and does not fall back to a remote gateway.

**Hard disk boundary:** before starting the rootless daemon/worker, provision a separate, exclusive, fully allocated ext4 filesystem for every `<workspaceRoot>/<jiraKey>/<run>/<role>` slot intended for execution. Mount that filesystem at the exact slot path with `rw,nosuid,nodev`, finite inode count (at most 100,000), and total allocatable filesystem blocks × block size no greater than `PC_ERWIN_SANDBOX_DISK_LIMIT_BYTES`. Grant the fixed mapped worker identity access. Device backing must not be thin/overcommitted or shared with any other workspace, and no nested mounts or alias of the same filesystem may be visible in the worker. This is a VM administrator provisioning prerequisite, not a privileged mount operation by Erwin. Workspaces remain assigned to their Run/role until an administrator explicitly retires them.

The worker checks the actual Linux mount table, root mount, device identity, ext4 type, block capacity and inode count before worktree preparation. Shared ordinary directories, unverified quota setups, remote filesystems and oversized or unbounded mounts are rejected. Kernel ext4 capacity applies even to open-unlinked files and inode exhaustion; per-file fsize and the existing directory monitor remain additional guards, not the hard boundary. Rootless build evidence is stored outside the bounded slot under `<workspaceRoot>/.build-evidence/<jiraKey>/<run>/<role>`, with the ownership lock under `<workspaceRoot>/.build-locks`, so a full filesystem cannot suppress evidence or prevent recovery locking. Cleanup removes the worktree and metadata and verifies the slot contains no unexpected entries; it leaves the administrator-owned mountpoint in place. No automatic provisioning, resizing or unmounting is performed.

For acceptance validation on a disposable VM, use a fresh mounted synthetic repository parent and a fresh, pre-provisioned workspace slot `PILOTQUOTA-1/1/implementer` with at most 16 MiB allocatable blocks and at most 1,024 inodes, plus the locally built, preloaded Git-equipped sandbox image. Before invoking the pilot, build the reviewed acceptance-only image on the dedicated rootless daemon using `docker build -f test/fixtures/rootless-pilot.Dockerfile -t erwin-rootless-pilot-sandbox:local .`. Verify its Git runtime without pulling or networking using `docker run --rm --pull never --network none --user 1000:1000 --entrypoint git erwin-rootless-pilot-sandbox:local --version`. The pilot uses that exact locally installed tag; no implicit image pull is allowed. Run the opt-in `test/rootless-vm-pilot.test.mjs` inside the verified worker with `ERWIN_ROOTLESS_VM_PILOT=1`, `ERWIN_ROOTLESS_PILOT_REPO_PARENT` and `ERWIN_ROOTLESS_PILOT_WORKSPACE_ROOT` pointing only at disposable same-path mounts. The test writes a synthetic repository, verifies non-root Git/read-write access and socket exclusion, then attempts bounded open-unlinked inode and block exhaustion. It retains evidence for inspection; run it only on the disposable slot. Separate actual-rootless egress/resource and cleanup checks are still required before production acceptance.

Simulation-only callers of `runIsolatedBuild` without rootless enforcement retain existing directory scan and test behavior; the scan alone is **not** a native hard quota.

 The daemon must report cgroup v2, the systemd cgroup driver, and memory, CPU quota/period and PID limit support (delegated `cpu`, `memory` and `pids` controllers); otherwise execution is blocked with `rootless-resource-limits-unavailable` before creating the worktree.

When `cleanup: true` is requested, PC Erwin removes the worktree, git metadata, state and workspace directory after a terminal result. If any cleanup step fails, `workspace.removed` stays `false`, the report records `cleanup.status = "failed"` and a `cleanup-failed` prerequisite, and the evidence file is retained on disk for recovery.

The role controls both workspace writes and executables:

| Role | Workspace mount | Approved executable families |
| --- | --- | --- |
| `implementer` | read-write | `node`, `npm`, `npx`, `corepack`, `git`, Python, pip and `make` |
| `test-writer` | read-write | `node`, `npm`, `npx`, `corepack` and Python |
| `reviewer` | read-only | `node`, `npm`, `npx`, `git` and Python |

A command outside the role policy is denied before Docker starts. This static allowlist is intentionally narrow; broadening it is a reviewed role-permission change, not a project configuration override.

## Network policy

Commands default to `--network none`. With `network: allowlist`, PC Erwin creates a temporary internal Docker network, starts a short-lived egress proxy bound only to the worker address on that network (or the gateway for the non-container simulation path), and injects proxy variables into the command container. Containers have no direct external route.

The proxy permits only configured `allowHosts`: plain HTTP requests to ports 80/443 and CONNECT tunnels (the normal HTTPS path) to those ports. DNS names must resolve to public addresses unless `allowLocalNetwork` is explicitly true. Localhost, loopback, private, link-local and unspecified addresses are otherwise refused. Each plain HTTP request (including keep-alive and pipelined requests) is separately validated against the allowlist, its upstream address is pinned, and its Host header is derived from the validated absolute URI. CONNECT establishes a tunnel only to the validated endpoint. The proxy listens only for the lifetime of the single command and its internal network is removed afterward.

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

### Workspace protection (#177)

The global policy cannot be widened by a Project allow or a valid role scope.
Host ACP reads/writes reject Git metadata and sensitive environment/key/credential
paths, including canonical aliases and new paths beneath a protected directory.
Native adapter sessions request read-only provider tools; permitted changes are
made by the existing host-mediated/staged filesystem handlers. Delivery will
reject protected paths in an implementation diff even if the plan names them.
A trusted adapter's actual enforcement of read-only metadata is not an OS sandbox
for an arbitrary adapter executable; live-native compliance remains unverified
until separately authorized.

Build commands are argv arrays, not shell strings: direct Git invocation is
restricted to evidence-only subcommands, with no global options or mutation/output
options. Actual child processes see the isolated Git marker and copied metadata
mounted read-only, independent of Git hooks. Existing sensitive files and
directories are also individually mounted read-only in writable role workspaces.
Linked or special sensitive paths, hard-linked files, nested mounts and unreadable
protection state block the command. A host-owned baseline seal outside the child
mount records only a digest of protected relative names, modes, and streamed
contents; no file contents are persisted/exported. Normal writes remain usable.
If a build changes persistent protected state, the step is blocked, denial evidence
omits rejected arguments/output, and the original seal prevents subsequent reuse
from adopting the unsafe state. An authorized operator must inspect/retire a
quarantined slot, rather than silently accept it.

**Boundary:** arbitrary project code can still create and remove new sensitive
paths within its writable disposable worktree between scans. Existing-path bind
mounts prevent direct writes; the final state seal detects persistent new or
changed protected paths and blocks verification/delivery, but is not an OS-level
per-path prohibition on transient creation or indirect ordinary-file deletion.
Real child agent dispatch and adapter/OS enforcement in #138 and a dedicated
rootless VM acceptance run must be validated separately. The synthetic CI Docker
fixture exercises protected Git metadata and sensitive mounts without hooks,
ordinary edits in both writable roles, and persistent new-path quarantine; it
does not prove native provider or rootless VM compliance.
