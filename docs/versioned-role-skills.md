# Versioned native role skills (#172)

The Lead resolves the immutable, code-owned `stage1-skills@1.0.0` registry and
role contract `1.0.0` from the persisted Run Stage 1 bundle. A missing,
inconsistent or unsupported pin blocks a new native role activity. Provider
responses, Task text, Project files and mutable memory are not a skill registry.
A new registry version requires a new release/pin; existing Runs keep the exact
old instructions on retry. Historical workflow command sequences are unchanged.

The four reusable phases are:

- `planner-clarity@1.0.0`: use the readiness and operator clarification
  evidence to produce a scoped specification, observable acceptance criteria,
  and verification plan. Existing host plan, scope and risk gates apply.
- `implementer-red@1.0.0`: tests first; the host observes a real failing
  test, not a setup failure or model assertion.
- `implementer-green@1.0.0`: scoped smallest change; the host observes
  positive passed-test evidence, zero failed tests and an evidence reference
  before publishing. Previously saved checkpoints must also satisfy the
  evidence rule.
- `review-acceptance@1.0.0`: independent fresh, read-only review of the
  currently verified head against criteria and CI; stale head/base or
  missing verified evidence cannot authorize review completion.

Instructions are outside the untrusted JSON evidence envelope. They add no tool,
permission, account, budget, branch or orchestration authority. A skill
invocation represents a logical host-issued phase attempt; a later authorization
denial still prevents model dispatch. Before each native prompt the worker
records a stable logical-phase ID in the existing append-only
`skill_invocation_events` ledger. The ID combines Run, step, versioned skill
and hashed logical revision (plan inputs, plan/correction or review round/head).
Activity retries/re-executions of that phase do not increase the count. Changed
plan inputs, correction rounds, and fresh reviewed revisions are distinct.
The external reporting endpoint cannot claim the reserved worker skill names
or IDs. Reports use the existing deduplicated skill counts and never apportion
a shared ACP session's token/cost measurements among skills.

`lead.skill.invoked` (once on ledger insertion) and `lead.skill.verified`
(host result with stable logical key) emit only fixed skill names, role/version
and scoped Run/step metadata through the best-effort OTLP exporter. No prompt,
file contents, account alias, or additional usage/cost is emitted. A collector
failure does not change the business result. The same Temporal Lead activities
continue to own gate decisions, model accounting, worktrees, checkpoints,
verification, corrections and delivery.
