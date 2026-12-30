# Native implementation pilot

The native Implementer executes a small approved Task plan in the implementer worktree for the Run. It is used only for a success-path Run when plan reassessment selects `native` mode and the worker has implementation credentials and paths configured. Explicit failure or retry simulations never publish real changes. Without that configuration the implement step keeps the deterministic simulation path.

## Execution sequence

1. The workflow reserves the implement step budget before any implementation activity starts.
2. The implementer worktree is prepared at `<workspaceRoot>/<jiraKey>/<run>/implementer/worktree` from the pinned base commit and registered as a Run artifact.
3. Claude Code receives two separate red/green TDD prompts through ACP. Terminal access is disabled, permission requests are rejected, reads are confined to the worktree, and writes are confined byte-for-byte to the plan's `intendedFiles`.
4. After the red prompt, the host checks the write scope and runs the project's isolated implementer build. The step is recorded only when the result is a failing test run; that is the red checkpoint.
5. After the green prompt, the host repeats the write-scope check and isolated build. The step is recorded only when the build succeeds; that is the green checkpoint.
6. If a changed `package.json` adds any dependency, implementation stops before commit or push and requests human approval bound to the exact dependency-set fingerprint. Rejection ends implementation before commit; approval resumes the persisted Run state.
7. Otherwise the host commits only the intended files on a `pc-erwin/<task>/run-<n>` branch, pushes it and opens one PR. Before creating the PR, and after every failed create response, it searches for an open PR for the same head branch so a lost GitHub response cannot create duplicates.
8. Recorded ACP session usage is persisted with the implementation state. Context-window values are point-in-time session state, while cost is cumulative per ACP session. The implement step remains inside the existing budget reservation flow; ACP v1 does not expose the input/output token split needed for API-equivalent cost accounting.

Protected branch writes are prohibited in two places: the generated/resumed branch must be outside every protected branch, and a worktree already checked out on a protected branch is refused before agent writes and before commit. Existing committed work in a reused workspace is accepted only when every committed path is inside the planned write scope.

## Evidence

Each checkpoint records:

- `failing-test-observed` or `passing-test-observed`;
- evidence path and SHA-256 when the isolated build produced evidence;
- parsed test-pass count when available;
- a bounded detail string;
- the recording timestamp.

The full Run implementation state is available at:

```text
GET /runs/:jiraKey/:run/implementation
```

The PR body links this implementation endpoint, the stored plan and the Run timeline, summarizes both checkpoints, records the model-usage JSON, and states the branch and exact write scope.

## Worker configuration

Native implementation requires all of the following:

```sh
CLAUDE_CODE_IMPLEMENTER_ACP_COMMAND=/path/to/claude-code-acp
IMPLEMENTATION_REPOSITORY_PATH=/path/to/project-checkout
IMPLEMENTATION_WORKSPACE_ROOT=/path/to/pc-erwin-workspaces
IMPLEMENTATION_GITHUB_REPOSITORY=owner/repo
IMPLEMENTATION_GITHUB_BASE_BRANCH=main
GH_TOKEN=github-token-with-pr-and-push-scope   # or GITHUB_TOKEN
```

Optional settings:

```sh
IMPLEMENTATION_REF=main
IMPLEMENTATION_ENVIRONMENT_FILE=environment.yaml
IMPLEMENTATION_PROTECTED_BRANCHES='["main","release"]'
IMPLEMENTATION_GITHUB_API_URL=https://api.github.com
IMPLEMENTATION_GITHUB_PUSH_REMOTE=origin
PC_ERWIN_CREDENTIAL_BROKER_COMMAND=/usr/local/bin/pc-erwin-credential-broker
```

`IMPLEMENTATION_PROTECTED_BRANCHES` is a JSON string array and defaults to the GitHub base branch. The implementer command setting enables the native ACP implementation path, while the executable adapter, arguments, credential-store home and model now come from the Run's pinned assignment and its connected subscription account. Legacy `CLAUDE_CODE_IMPLEMENTER_ACP_ARGS` and `CLAUDE_CODE_IMPLEMENTER_ACP_ENV` values are parsed for compatibility but are not ambient execution credentials; pinned execution deliberately fails closed instead of falling back to them when assignment state is missing or inconsistent.

Run the native stack on a dedicated isolated Linux VM under its own rootless Docker daemon. Do not start this override using the privileged host Docker socket, a remote SSH/TCP endpoint or Docker Desktop. Provision the exclusive bounded workspace filesystems and mapped UID/GID access described in [isolated project builds](isolated-build.md) before starting the stack. The worker and sandbox use the same non-root mapped identity under this daemon.

```sh
# On the dedicated VM, using the rootless daemon account:
export DOCKER_HOST="unix://$XDG_RUNTIME_DIR/docker.sock"
export PC_ERWIN_ROOTLESS_SOCKET_HOST_PATH="$XDG_RUNTIME_DIR/docker.sock"
export IMPLEMENTATION_REPOSITORY_HOST_PATH=/absolute/vm/checkout
export IMPLEMENTATION_REPOSITORY_PATH="$IMPLEMENTATION_REPOSITORY_HOST_PATH"
export IMPLEMENTATION_WORKSPACE_HOST_PATH=/absolute/vm/native-workspaces
export IMPLEMENTATION_WORKSPACE_ROOT="$IMPLEMENTATION_WORKSPACE_HOST_PATH"
docker compose -f compose.yaml -f compose.native.yaml up --build --wait
```

Compose applies `009-native-implementation.sql` automatically through the `migrate` service. The project checkout must provide the same constrained `environment.yaml` used by isolated builds. Verification therefore uses the implementer role executable allowlist, read-write workspace mount, sandbox network policy, credential broker and evidence format documented in [isolated project builds](isolated-build.md).

## Retry behavior

Implementation state is persisted after every TDD checkpoint. An Activity or worker retry reuses the same pinned base commit, Run workspace, checkpoints, dependency state, model usage, branch and PR state instead of repeating completed work. A retry after a commit but before PR creation recognizes the existing committed branch and only completes the push/PR portion. A retry after dependency approval resumes without rerunning either TDD prompt when both checkpoints are already stored.
