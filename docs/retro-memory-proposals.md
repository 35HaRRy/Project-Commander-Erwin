# Post-merge retro lessons and memory proposals

Under [ADR-0003](architecture/0003-memory-single-writer-consolidation.md) and [ADR-0007](architecture/0007-agent-roles.md), workers never write shared semantic (`memory/`) or procedural (`skills/`, `.agents/skills/`, `.devin/skills/`, `.claude/skills/`) memory directly. Instead, post-merge retro distills structured memory and skill proposals into an append-only, code-written PostgreSQL event log (`memory_proposal_events`) for later single-writer consolidation.

## Evidence sources

`captureRetroLessons` inspects durable Run evidence and extracts structured proposals with evidence items and explicit project scope (`scope: 'project'` with `projectKey`, or `scope: 'global'` with `projectKey: null`):

- **Observed errors:** failed CI checks from `verification_runs` and failed required deployments from `post_merge_runs`.
- **Review findings:** findings and rejected rounds from `independent_review_runs`.
- **Repeated work:** checks that failed multiple times in one Run, multiple independent review rounds, and merge conflict rounds produce procedural `skill` proposals targeting `skills/<slug>/SKILL.md`.
- **Operator corrections:** rejected human decisions from `human_decisions` and `pr_approval_runs`.

## Shared-memory write guard and verified invalidation

- `src/shared-memory-guard.ts` blocks worker writes to shared semantic and procedural memory paths (`memory/`, `skills/`, `.agents/skills/`, `.devin/skills/`, `.claude/skills/`). Both the Implementer ACP filesystem handler (`src/claude-implementer.ts`) and post-run git scope verification (`src/implementation.ts`) reject shared memory writes even if listed in `intendedFiles`. Planner (`specs/<JIRA-KEY>/`), Test Writer (`test/acceptance/<JIRA-KEY>/`), and Reviewer (read-only) remain restricted to their own scopes.
- Only verified sources (`code`, `test-result`, `user`) can invalidate a prior memory entry via a `proposal_kind = 'invalidation'` proposal event. Untrusted sources (`issue-text`, `web-content`, `dependency-readme`, etc.) are rejected in domain validation (`UnverifiedInvalidationSourceError`), HTTP API (`403`), and PostgreSQL `CHECK` constraints.

## Retry idempotency and non-blocking isolation

- Every proposal carries a deterministic SHA-256 `proposal_fingerprint`. `memory_proposal_events` enforces `UNIQUE (jira_key, run, proposal_fingerprint)` with `ON CONFLICT DO NOTHING` and grants `SELECT, INSERT` only (no `UPDATE` or `DELETE`).
- Retrying `captureRetroLessons` or `POST /runs/:jiraKey/:run/retro` after a partial or transient failure increments `retro_runs.attempts` without duplicating proposals.
- Retro uses per-Run operations with no global locks and executes inside each Task's own Temporal workflow, so a retrying or slow retro never delays an unrelated Task.

## API endpoints

- `POST /runs/:jiraKey/:run/retro` — run or retry post-merge retro for a Run.
- `GET /runs/:jiraKey/:run/retro` — read the `retro_runs` status and recorded `memory_proposal_events` for a Run.
- `GET /memory/proposals` — list recorded proposals (filterable by `jiraKey`, `run`, `projectKey`, `scope`, `proposalKind`, `limit`).
- `POST /memory/proposals/invalidation` — record a verified-source invalidation proposal (`403` for unverified sources).

## Database migration

Fresh Compose volumes apply `db/029-retro-memory-proposals.sql` automatically. For an existing PostgreSQL volume, apply it once before starting the upgraded API:

```sh
docker compose exec -T postgres psql -U erwin -d erwin -v ON_ERROR_STOP=1 \
  -f /docker-entrypoint-initdb.d/029-retro-memory-proposals.sql
```
