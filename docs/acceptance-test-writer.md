# Acceptance Test writer

Risk-labelled Tasks use an independent Test writer before implementation. The writer receives the stored planner specification and acceptance criteria, not implementation output. It runs only after the supervisor approves the exact current plan hash; a rejection or an approval for another revision cannot unlock implementation.

## Write scope and output

The Test writer may write only test files below:

```text
test/acceptance/<JIRA-KEY>/
```

A permitted filename ends in `.test.mjs`, `.test.js`, `.test.cjs`, `.test.ts` or `.test.tsx`. Production files, package/configuration files, files outside the Run scope and link-assisted paths are rejected before publication. The ACP adapter exposes project reads and host-mediated writes, disables terminal access and rejects permission requests. Writes are staged in memory, validated as a group and then published by the host.

The writer returns the failing acceptance tests it wrote. Each record includes the test name, file, acceptance criterion and failure detail. A record with zero failing tests never satisfies the gate.

## Evidence record

The Lead invokes the Test writer at the start of the implement step, before any Implementer path. The immutable result is keyed by `(jira_key, run, plan_sha256)` in migration `db/018-acceptance-tests.sql`; an Activity retry reads the first record instead of replacing it. The record contains the writer identity and mode, exact write scope, test-file hashes, failing tests, build evidence and detail. Read it with:

```text
GET /runs/:jiraKey/:run/acceptance-tests
```

Without a configured real implementation workspace, local simulation records deterministic failing evidence. When the implementation repository and workspace are configured, the writer uses a dedicated `test-writer` worktree, publishes the validated tests there and runs the role's isolated build. The build must fail with at least one failing test before implementation; a passing or unavailable build does not satisfy the gate.

Ordinary Tasks do not invoke the Test writer. Risk-labelled work reassessed to `subagent-driven` is also barred from the native Implementer path; the child execution mode belongs to the follow-on subagent-driven implementation work.
