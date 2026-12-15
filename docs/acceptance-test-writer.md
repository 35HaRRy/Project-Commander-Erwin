# Acceptance Test writer

Risk-labelled Tasks use an independent Test writer before implementation. The writer receives the stored planner specification and acceptance criteria, not implementation output. It runs only after the supervisor approves the exact current plan hash; a rejection or an approval for another revision cannot unlock implementation.

## Write scope and output

The Test writer may write only test files below:

```text
test/acceptance/<JIRA-KEY>/
```

A permitted filename ends in `.test.mjs`, `.test.js`, `.test.cjs`, `.test.ts` or `.test.tsx`. Production files, package/configuration files, files outside the Run scope and link-assisted paths are rejected before publication. The ACP adapter exposes project reads and host-mediated writes, disables terminal access and rejects permission requests. Writes are staged in memory, validated as a group and then published by the host.

The writer returns the failing acceptance tests it wrote. Each record includes the test name, file, acceptance criterion and failure detail. A record with zero failing tests never satisfies the gate. In real isolated-build mode the build evidence failing-test count must exactly match the recorded tests, and every declared test name must appear in build failure output together with its test file. Claude-backed writing also follows the project's provider allowlist. The writer executes in a dedicated worktree at the configured base revision before implementation starts, so implementation output for the Task is not present to copy; the prompt additionally restricts it to the planner specification and acceptance criteria.

## Evidence record

The Lead invokes the Test writer at the start of the implement step, before any Implementer path. The immutable result is keyed by `(jira_key, run, plan_sha256)` in migration `db/018-acceptance-tests.sql`; an Activity retry reads the first record instead of replacing it. The record contains the writer identity and mode, exact write scope, test-file hashes, failing tests, build evidence and detail. Read it with:

```text
GET /runs/:jiraKey/:run/acceptance-tests
```

The endpoint returns evidence for the Run's current stored plan revision, not whichever revision was written most recently. Without a configured real implementation workspace, local simulation records deterministic failing evidence. When the writer repository and workspace are configured, the writer uses a dedicated `test-writer` worktree, publishes the validated tests there and runs the role's isolated build. The build must fail with at least one failing test before implementation; a passing or unavailable build does not satisfy the gate.

A real writer can be configured independently of the native Implementer with `CLAUDE_CODE_TEST_WRITER_ACP_COMMAND`, optional `CLAUDE_CODE_TEST_WRITER_ACP_ARGS` / `CLAUDE_CODE_TEST_WRITER_ACP_ENV`, `TEST_WRITER_REPOSITORY_PATH`, `TEST_WRITER_WORKSPACE_ROOT`, optional `TEST_WRITER_REF` and optional `TEST_WRITER_ENVIRONMENT_FILE`. These settings fall back to implementation infrastructure for deployments that intentionally share it, but no Implementer GitHub write credentials are required for the writer.

Ordinary Tasks do not invoke the Test writer. Risk-labelled work reassessed to `subagent-driven` is also barred from the native Implementer path; the child execution mode belongs to the follow-on subagent-driven implementation work. Exact revision binding is the approval-invalidation mechanism in this stage: an approval for any other hash cannot unlock implementation. Re-planning inside the same Run is not part of this stage.
