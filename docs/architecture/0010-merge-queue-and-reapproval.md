# ADR-0010: Merge queue and re-approval after conflicts

- Status: Accepted
- Date: 2026-12-14

## Context

A PR's CI passes against the main branch as it was when the PR was opened. While the PR waits for human approval (hours or days), other PRs merge. Two changes can each be correct but break main together without any git conflict (e.g. one renames a function, the other adds a call to the old name). With parallel agents this is frequent, and a broken main makes every other task's CI fail, burning their 3-round limits.

Options considered:
- **Our own rebase + CI before merge:** keeps main green but rewrites commits, which needs a force push to the PR branch (conflicts with the no-force-push rule) and needs serial merges to avoid re-staling.
- **Merge main into the PR branch:** no force push, but adds merge commits and still needs serialization.
- **GitHub merge queue:** tests each PR combined with the latest main, serializes merges, needs no force push.

## Decision

- Use the GitHub merge queue.
- If a merge conflict is resolved, the resolved code is new code the human has not seen: the task goes back through independent review (step 7) and human approval (step 8).
- Two tasks touching the same module never run in parallel; the Lead orders them by the planner's file list.

## Consequences

- Main stays green; the approved code is tested against the code it actually merges with.
- Extra CI runs per merge.
- Availability of the merge queue on our GitHub plan and for private repos must be verified.
