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
    run: [node, scripts/erwin-setup.mjs]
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
    run: [node, scripts/erwin-refresh.mjs]
    timeoutSeconds: 900
knowledge:
  build:
    name: project build
    run: [node, scripts/erwin-build.mjs]
    writeFiles: [result.txt]
    timeoutSeconds: 600
```

`initialize` runs once for a reused workspace, `maintenance` runs on every attempt, and `knowledge.build` is the build command whose result becomes the step evidence. Changing the sandbox image content or any initialize instruction invalidates the one-time initialization marker and runs initialize again. Each command is a direct executable invocation, not a shell string; no implicit shell expansion is available. In this example the project-provided setup scripts copy needed manifests/source to the fixed scratch tree, install dependencies there, and run the build against that tree; they may write only declared ordinary project files such as result.txt.

Command fields are:

- `name`: human-readable evidence label.
- `run`: one or more strings; the first item is the executable and must not contain a path separator.
- `timeoutSeconds`: an integer from 1 through 7200.
- `network`: `none` (the default) or `allowlist`.
- `allowHosts`: hostnames or IP literals permitted when `network` is `allowlist`.
- `allowLocalNetwork`: `true` only when the build explicitly needs a trusted local or private service.
- `env`: fixed non-secret, single-line environment values.
- `credentials`: short-lived credential requests described below.
- `writeFiles`: optional exact ordinary relative regular files for the command (default none); never directory/glob/protected grants. See Workspace protection below.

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
- the project worktree mounted **read-only** at `/workspace`, with per-command exact-file write grants and a separate quota-bound scratch tree; plus a read-only shallow copy of the requested revision's git metadata at `/pc-erwin-git` with repository-local config replaced by a minimal generated format-only config;
- no inherited host environment variables; only minimal runtime values, declared command `env` values, proxy settings and validated short-lived credentials.

### Dedicated rootless VM (native worker)

The native Compose override sets `PC_ERWIN_SANDBOX_REQUIRE_ROOTLESS=true` and accepts **only a worker container running on its own dedicated Linux VM's rootless daemon**, not SSH/TCP or a remote daemon. The operator starts the native stack using that rootless daemon and mounts its local `/run/user/<daemon-uid>/docker.sock` to `/run/erwin-rootless/docker.sock` in the worker only; the ordinary privileged host socket is forbidden. Do not expose the daemon over TCP or mount either socket into sandbox containers.

The worker and build containers use the same fixed nonzero container UID/GID under the same daemon/default user namespace. The operator must grant the *mapped host subordinate identity* access to the checkout, workspace and dedicated rootless socket (not by making all files or sockets world-writable). The worker creates the worktree and private Git pointer as that identity. Same-path bind mounts of the host checkout and workspace root are mandatory. Runtime verifies the current worker container via the local daemon, its identity, socket and identical bind paths; the proxy uses the verified worker container's address on each internal build network and does not fall back to a remote gateway.

**Hard disk boundary:** before starting the rootless daemon/worker, provision a separate, exclusive, fully allocated ext4 filesystem for every `<workspaceRoot>/<jiraKey>/<run>/<role>` slot intended for execution. Mount that filesystem at the exact slot path with `rw,nosuid,nodev`, finite inode count (at most 100,000), and total allocatable filesystem blocks × block size no greater than `PC_ERWIN_SANDBOX_DISK_LIMIT_BYTES`. Grant the fixed mapped worker identity access. Device backing must not be thin/overcommitted or shared with any other workspace, and no nested mounts or alias of the same filesystem may be visible in the worker. This is a VM administrator provisioning prerequisite, not a privileged mount operation by Erwin. Workspaces remain assigned to their Run/role until an administrator explicitly retires them.

The worker checks the actual Linux mount table, root mount, device identity, ext4 type, block capacity and inode count before worktree preparation. Shared ordinary directories, unverified quota setups, remote filesystems and oversized or unbounded mounts are rejected. Kernel ext4 capacity applies even to open-unlinked files and inode exhaustion; per-file fsize and the existing directory monitor remain additional guards, not the hard boundary. Rootless build evidence is stored outside the bounded slot under `<workspaceRoot>/.build-evidence/<jiraKey>/<run>/<role>`, with the ownership lock under `<workspaceRoot>/.build-locks`, so a full filesystem cannot suppress evidence or prevent recovery locking. Cleanup removes the worktree, scratch and metadata and verifies the slot contains no unexpected entries; it leaves the administrator-owned mountpoint in place. No automatic provisioning, resizing or unmounting is performed.

For acceptance validation on a disposable VM, use a fresh mounted synthetic repository parent and a fresh, pre-provisioned workspace slot `PILOTQUOTA-1/1/implementer` with at most 16 MiB allocatable blocks and at most 1,024 inodes, plus the locally built, preloaded Git-equipped sandbox image. Before invoking the pilot, build the reviewed acceptance-only image on the dedicated rootless daemon using `docker build -f test/fixtures/rootless-pilot.Dockerfile -t erwin-rootless-pilot-sandbox:local .`. Verify its Git runtime without pulling or networking using `docker run --rm --pull never --network none --user 1000:1000 --entrypoint git erwin-rootless-pilot-sandbox:local --version`. The pilot uses that exact locally installed tag; no implicit image pull is allowed. Run the opt-in `test/rootless-vm-pilot.test.mjs` inside the verified worker with `ERWIN_ROOTLESS_VM_PILOT=1`, `ERWIN_ROOTLESS_PILOT_REPO_PARENT` and `ERWIN_ROOTLESS_PILOT_WORKSPACE_ROOT` pointing only at disposable same-path mounts. The test writes a synthetic repository, verifies non-root Git/read-write access and socket exclusion, then attempts bounded open-unlinked inode and block exhaustion in the separate scratch mount on the same bounded volume. It retains evidence for inspection; run it only on the disposable slot. Separate actual-rootless egress/resource and cleanup checks are still required before production acceptance.

Simulation-only callers of `runIsolatedBuild` without rootless enforcement retain existing directory scan and test behavior; the scan alone is **not** a native hard quota.

 The daemon must report cgroup v2, the systemd cgroup driver, and memory, CPU quota/period and PID limit support (delegated `cpu`, `memory` and `pids` controllers); otherwise execution is blocked with `rootless-resource-limits-unavailable` before creating the worktree.

When `cleanup: true` is requested, PC Erwin removes the worktree, git metadata, state and workspace directory after a terminal result. If any cleanup step fails, `workspace.removed` stays `false`, the report records `cleanup.status = "failed"` and a `cleanup-failed` prerequisite, and the evidence file is retained on disk for recovery.

The role controls both workspace writes and executables:

| Role | Workspace mount | Approved executable families |
| --- | --- | --- |
| `implementer` | read-only + declared regular files | `node`, `npm`, `npx`, `corepack`, `git`, Python, pip and `make` |
| `test-writer` | read-only + declared regular files | `node`, `npm`, `npx`, `corepack` and Python |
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
made by existing host-mediated/staged filesystem handlers. Delivery rejects
protected paths in an implementation diff even if the plan names them.
A trusted adapter's actual enforcement of read-only metadata is not an OS sandbox
for an arbitrary adapter executable; live-native and real child dispatch in #138
remain unverified until separately authorized.

Every build command, including simulation and rootless native, mounts the **entire
project read-only**. Direct Git invocation is evidence-only, while copied Git
metadata and the marker are read-only independently of hooks. No role grants a
writable project directory. Only an Implementer/Test Writer command may declare
up to 50 exact ordinary relative file names using `writeFiles`:

```yaml
initialize:
  - name: setup in scratch
    run: [node, scripts/setup.mjs]
knowledge:
  build:
    name: test
    run: [node, scripts/build.mjs]
    writeFiles: [result.txt, reports/summary.json]
```

The host checks the global protected-path floor, exact regular-file identity,
single hardlink, canonical unlinked existing parent, same filesystem and reserved
environment config before any command. It creates only explicitly declared
missing regular files (parent directories must already exist), without truncating
existing files; each receives an individual writable bind for that command alone.
No wildcard or directory grants are allowed. An absent declaration grants zero
project writes; Reviewer never receives a write grant. Kernel readonly parent
and mounted file boundaries block creation, unlink and rename of project
entries even inside arbitrary code and without hooks. Exact authorized file
content updates remain possible; a malicious content change to an authorized
file cannot be distinguished from a legitimate edit by mount semantics alone.

For package installs, caches or generated directory trees, use
`PC_ERWIN_BUILD_SCRATCH` (fixed container path `/pc-erwin-scratch`). It is a
separate persistent per-Run/role tree on the bounded workspace filesystem,
outside the project mount, never automatically copied into Git or accepted as
an implementation change. Both trees count toward the configured disk limit.
The transient `/tmp` remains separately bounded. Existing scripts that write
unlisted project paths (including ordinary dependency directories, build
artifacts or atomic-rename output) must use scratch or explicit eligible file
grants; no permissive fallback exists. Native scoped source creation remains
via the host ACP handlers. For example a dependency-free offline npm install
can use a package manifest copied to scratch and `npm --prefix "$PC_ERWIN_BUILD_SCRATCH" install --offline --ignore-scripts --no-audit --no-fund`.
Real projects may need build configuration changes so dependency and output
trees are resolved from scratch, not the project root.

Project, scratch and Git directory binds use Docker's non-recursive option so
nested mounts cannot silently grant another tree. This requires a compatible
Docker CLI/daemon (Docker Engine 25+; see [Docker bind mounts](https://docs.docker.com/engine/storage/bind-mounts/#recursive-mounts));
unsupported mount options fail closed rather than reverting to broad writes. The worker image now copies the official pinned Docker 29.10.2 CLI binary (not the older Debian 20.10 package or a daemon); CI builds the image and verifies the client version. Images declaring implicit writable volumes are rejected; the inspected local image content ID is pinned at launch instead of a moving tag.
The prior #120 VM topology, quota and no-host-socket checks remain required.

A host-owned seal is retained as defense in depth: it checks
persistent protected relative names, modes and streamed contents, stores only a
digest outside the child mount and blocks reuse if a protected state changed.
Denial evidence is redacted; no file content is exported. Actual synthetic CI
checks existing and newly named protected paths (including attempted aliases),
destructive project operations, ordinary declared edits, scratch usage and
offline npm setup; this is OS mount evidence on the CI runner, not proof of
deployment on the dedicated rootless VM. The updated opt-in VM quota pilot
exercises the same strict mounts and scratch allocation; do not run it without
a separately authorized fresh disposable rootless slot.

**Remaining boundary:** native provider executables launched directly as
worker processes do not gain independent OS containment merely from readonly
session metadata. To enforce this against arbitrary native code, the native
ACP runtime must use an independently isolated provider container with a
readonly workspace, scoped credential/cache mounts, no engine socket and vetted
egress, while host-mediated writes remain in the worker. This involves
deployment/runtime provisioning and live provider compatibility verification;
no host administration, live authentication or provider calls are performed
by this change.

### Native ACP adapter process isolation (offline profile)

The native ACP subprocess is a separate boundary from the build command sandbox. All role, account-check and authentication ACP starts use the same isolated transport. There is no host-executable fallback. The trusted worker must use the dedicated local rootless daemon and a matching fixed UID/GID 1000, the same-path workspace bind, Docker client/server >=25, cgroup v2 systemd memory/CPU/PID controls, and an independently approved locally available image content ID. An absent or invalid profile, unsupported daemon, or credential-dependent launch fails closed with `native-runtime-isolation-unavailable`. The worker does **not** mount the engine socket into the adapter.

`PC_ERWIN_NATIVE_RUNTIME_PROFILES` is server-owned JSON keyed by `claude-code` or `codex`. Each entry contains the exact `command` selector, exact `args` array, local `image` content ID (`sha256:` followed by 64 lowercase hex digits, never a movable tag), an absolute `entrypoint` inside that approved image, and `workspaceRoots` (canonical containing directories; a role workspace must be a strict descendant). Existing adapter launch/role/permission/authorization gates still apply. Approve images only after independent supply-chain review; bake no credentials or runtime hooks into them. The approved image executable need not be installed on the worker. Production Compose is not given privileged host Docker access; native operation requires the separate rootless topology. The current API service is not a runtime broker and does not get engine access for account probes.

A role's current project is copied into a bounded, filtered snapshot with protected paths excluded, then mapped read-only at the same in-container logical path. Symlinks, unexpected hardlinks, device/socket/special files, different filesystem devices, >200,000 entries or >256 MiB of copied files block the launch. The snapshot is not promoted. Authorized current reads and writes are exclusively host-mediated ACP calls, with role/scope/consent checks. Native tools that depend on local writes, direct Git metadata, or seeing host mutations through the snapshot must use mediation instead. No project writes are possible through the native container's filesystem. Root filesystem is read-only; the only application scratch/config/cache is bounded private tmpfs, erased with the container; no persistent credential root, arbitrary host path, engine socket or host environment is supplied. Image-declared volumes are rejected, and resources are limited. Account probes get no project mount.

**Default and limited endpoint development contract:** the runtime remains `network none`. An optional server-owned profile may select `providerEndpoint` (`anthropic-messages` for Claude or `openai-responses` for Codex) and `providerModel` (exact approved model identifier). `PC_ERWIN_NATIVE_PROVIDER_GATEWAY_ENABLED` defaults to false. Merely declaring a profile does not grant egress; neither sign-in/sign-out nor non-role account probes may use this gateway. There is no arbitrary host, port, URL, proxy, DNS address, credential/config path or user-provided environment setting in the profile.

The approved exact image must package the vetted `/app/dist/native-provider-shim.js` and the approved executable. The shim offers private loopback HTTP inside the otherwise network-none adapter container, sets only the internally generated `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL`, and spawns the exact in-image executable with a minimal private config/cache environment. A per-runtime mode-0600 Unix-domain socket (single-file mount; short canonical same-path worker bind required) is the only bridge to the trusted worker. The worker does not join any adapter network or expose a general TCP proxy, engine socket, arbitrary host bind, or shared credentials. No CONNECT, arbitrary route, credential/authorization/cookie headers, redirect, non-public/private IP, provider tool/remote file input, streaming, or server-side persistence is admitted. Fixed named HTTPS destinations and routes are `/v1/messages` on the Anthropic endpoint and `/v1/responses` on the OpenAI endpoint. The worker pins a validated public IPv4 DNS answer and still verifies the TLS server name against the named endpoint. No arbitrary request URL or headers control upstream routing. The proof uses a synthetic in-memory exchange only; it performs no live DNS/provider request.

The gateway is closed before and after each prompt, and until the existing host-authorized step reservation and real #141 capacity lease admit the exact pinned model/account. An approved prompt can make at most one bounded plain-text JSON call (conservative request-byte plus explicit max-output-token ceiling against the admitted lease; output token limit no more than 4096), no model change or tool declarations. Cancellation, timeout, failure and shutdown close/abort the broker. The broker supplies no API key or account credentials, and the isolated runtime continues to reject external provider config-home, API key and base-URL values. It cannot provide actual provider OAuth/refresh, paid or subscription calls, streaming/tool-call protocol compatibility or credential persistence. Do not enable the development flag with a live account until separately authorized, credential handoff and real provider conformance are verified. No live account, DNS/provider request, paid call, or rootless guest reuse was made by the development proof. Actual rootless VM mount/daemon/network-none isolation and live provider ACP conformance still require separate approved validation; the prior dedicated VM is not authorized for reuse on this issue. If a valid account cannot work within this boundary, keep it blocked; do not broaden network or configuration mounts as a workaround.

The existing synthetic unit and legacy Compose integration fixtures are a separate trusted test harness, not runtime fallbacks. CI explicitly opts in via `ERWIN_NATIVE_FIXTURE_HARNESS=isolated-ci` and `ERWIN_NATIVE_FIXTURE_NODE_OPTIONS=--import /fixtures/native-transport-preload.mjs`; base Compose defaults are empty, native Compose clears both, and production image/Compose do not include or activate the test preload. For local synthetic integration tests, use those settings only with the disposable test stack, never a live account or production service. The new native-runtime test runs a synthetic ACP through the actual isolated Docker transport instead of the host fixture harness.
