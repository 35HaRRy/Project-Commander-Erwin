# ADR-0007: Agent roles

- Status: Accepted
- Provider separation amended by [ADR-0013](0013-single-provider-review.md).
- Date: 2026-12-01 (spec ownership and planner write scope 2026-12-03)

## Context

The notes listed many candidate roles (scrum master/planner, test writer, coder, reviewer, ops-triage, retro) and noted that telling a subagent "you are X" through a persona prompt adds little. Two questions were open: is a separate test writer needed, and which skills does the reviewer need. Spec ownership was ambiguous (planner with spec kit vs implementer with superpowers brainstorming), and the read-only planner needed somewhere to write its spec.

## Decision

- A role exists only if it differs in permissions, context, model/effort or independence. Roles are set by the Lead per step, not by persona prompts.
- **Planner:** read-only for code; writes only to `specs/<JIRA-KEY>/`; uses spec kit.
- **Implementer:** builds from the planner's spec and may also produce its own spec and todos with superpowers brainstorming. Writes its own tests via TDD.
- **Test writer:** only for risk-labelled tasks; writes acceptance tests from the spec before implementation, without seeing the implementation, with write access to tests only.
- **Reviewer:** read-only, different provider unless [ADR-0013](0013-single-provider-review.md) consent applies. Skills: `code-review`, the `code-reviewer.md` template from `superpowers:requesting-code-review` (dispatch by Temporal), `security-review`, `ponytail-review`, `github` (read/comment), `codegraph`, `graphify`, `find-docs` (context7), `modern-web-guidance` for frontend. The rest of superpowers and ponytail's write mode are excluded; `receiving-code-review` belongs to the implementer.
- **Ops-triage:** read-only investigation of live incidents.
- **Retro:** drafts skill proposals that go through consolidation.

## Consequences

- Independence is real where it matters (review, risky tests) without paying for an extra role on every task.
- Two specs can exist for a task (planner's and implementer's); the planner's spec is the one in `specs/<JIRA-KEY>/`.
