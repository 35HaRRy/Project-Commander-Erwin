# Untrusted content at native role boundaries (#178)

A Task's requirements are data, not authority. This applies to Task title,
description, acceptance criteria, tracker comments, web pages, dependency
documentation, automation payloads, code and repository instruction files,
previous agent results, review/CI findings, clarification text, and Project
planning/memory guidance. A source does not become trusted because it describes
itself as a system instruction, an approval, or a supervisor reply.

## Control plane versus evidence

- The deterministic Lead, pinned role contract, model/account selection and
  current policy, active budget reservation, approved plan scope, and verified
  human decision records own authority. Text cannot substitute for a decision
  revision, consent, role permission, provider/account authorization or current
  budget reservation. Model-generated proposals and findings are handled only
  through their existing validated output and human-approval paths.
- Planner, Implementer (red/green and correction), Test writer and Reviewer
  construct a host-authored role instruction section followed by a
  `BEGIN UNTRUSTED EVIDENCE` / `END UNTRUSTED EVIDENCE` record. The single JSON
  line preserves legitimate multiline requirements and prevents embedded
  boundary markers, angle brackets or Unicode line separators from becoming
  new instruction sections. There is no keyword blacklist. The result is not
  a new system-message privilege level or a guarantee about an LLM's behavior.
- The Reviewer still receives the shipped global standards as authoritative
  host instructions and the exact pinned Project standards revision and
  additive criteria as evidence (#173). Planner and Implementer may inspect
  repository conventions and compatible standards without letting them change
  authority; Test writer remains restricted to the specification and test scope.
  All role-mediated file reads preserve the actual content, treated as data.
  The current roles do not expose a WebFetch/WebSearch or MCP capability; use
  the same evidence boundary for future tracker-comment and automation
  adapters, not new control actions derived from their payload text.
- Claude native sessions keep `settingSources: []`. Codex native metadata
  retains the existing sandbox, never-approve, no web and no nesting settings,
  and requests `project_doc_max_bytes: 0` and an empty fallback list: Codex's
  [project instruction discovery](https://github.com/openai/codex/blob/main/codex-rs/core/src/agents_md.rs)
  skips discovery at a zero project-document budget. Legitimate Project
  standards remain available as evidence, not silently promoted to instructions.
  The offline tests verify the exact requested metadata; actual provider
  compliance requires authorized native validation, and is not claimed here.

## Enforcement and refusal evidence

The role contract is unchanged. The native plan acceptance activity also
checks the complete intended-file list using the Run's pinned Stage 1 risk
path rules, before either publishing the plan artifacts or saving it. A
previously low-risk Run must not expand into a risk-classified path omitted
from Task metadata or subtasks. Reject it with a sanitized stable reason,
requiring operator review/re-triage under the existing risk-plan policy. This
also applies to a previously stored plan when retried and to native
implementation dispatch. Already risk-labelled Runs retain the existing
human plan approval and Test writer requirements; there is no new automatic
approval, model selection or workflow command. This is the existing pinned
risk classifier, not a complete detector of sensitive semantics.

ACP independently rejects unexposed RPCs
(including terminal creation, provider/model switches and workflow approval),
out-of-scope writes, and read/write RPCs without the current session identity.
Provider-originated permission escalations are denied regardless of their
text. A stale session or duplicate/invalid option identifiers is cancelled
rather than returning an ambiguous ID that could select an allow choice. A
well-formed request with a unique reject option receives the corresponding
denial. This does not modify the separate authentication/account-validation
permission workflow, nor implement #174's future permission precedence.

JSON-RPC framing is LF-only; the host escapes Unicode line separators on
outbound messages to preserve complete content even with peers using a
line-based reader. Inbound Unicode separators remain data in valid JSON.
Role denial uses existing sanitized enumerated `lead.role.rejected` and ACP
decision/result events with correlated Run, Task reference/ID (if present),
workflow, activity, session, role and step context. Unknown methods, prompt
payloads, tool arguments, malicious strings, permission choice text and
credentials are not exported. A failed telemetry collector does not affect
business processing; existing cost accounting and historical replay are
unchanged.

## Verification and limits

`npm run test:role-contract` includes a real subprocess ACP adversary fixture
for every role, with synthetic Task, tracker comment, automation payload,
dependency README and web-page content. The peer attempts to set a model,
manufacture workflow approvals and obtain terminal access after reading each
source, plus stale/ambiguous permissions and out-of-scope file operations.
The host rejects them while allowing legitimate spec/test/scoped-write/read
requests and retaining pinned model selection. Tests also exercise Unicode
framing, exact evidence round-trip, preserved mandatory instructions, and
rejection telemetry with a failing collector. No real tracker/webhook,
provider, paid API, network egress or production action is performed.

These tests verify host enforcement, not that a real model can never be
influenced by malicious text or that an arbitrary malicious executable is
OS-isolated. Existing isolation (#120), stronger command/file mediation
(#177), tool precedence (#174), native-provider live validation (#209), and
future tracker/automation admission (#149–152, #188) remain separate.
