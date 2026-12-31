# Workflow step controls (#176)

The authoritative controls are persisted in PostgreSQL. A global setting and a
Project setting are independent. Disabling a step does not change a Run's
plan, mark the step complete, revoke previous approvals, or cancel work.
A held step does not enter its execution or budget reservation. Admission is checked before **each** reservation attempt, including after a budget increase is approved. An admitted step retains the reservation for its in-flight work; it is not re-reserved or double charged. Subsequent review/approval
attempts and merge admission re-check the controls. The merge step also waits
when independent review or human approval is disabled: existing gates and
revision-bound approval evidence are still mandatory after a hold is lifted.

## API for Apps (#146)

- `GET /api/emergency-controls/steps?projectKey=DEMO`: returns active
  `restrictions`, `effectiveProjects[].steps[].reasons` (emergency stop first,
  then emergency pause, then applicable step holds), and actual `waiting`
  checkpoints with Project, Task reference, Run, execution, workflow and step.
  Pause Intake is present in restrictions but not execution reasons; it affects
  new Run admission only. A Project viewer sees only the Projects they may read,
  plus global controls. The existing emergency status endpoint continues to
  show separately requested emergency pause checkpoints.
- `POST /api/emergency-controls/steps`: body
  `{"scope":"project","projectKey":"DEMO","step":"verify","disabled":true,"actor":"operator","confirmation":"disable-step:DEMO:verify","reason":"Maintenance"}`.
  To enable, use `disabled:false` and `enable-step:DEMO:verify`.
  Global settings use `scope:"global"`, omit projectKey, and use the scope
  key `global` in the confirmation. The established emergency control RBAC,
  fresh-auth and CSRF policy applies. Audit actor comes from verified identity.

The gate polls only while blocked. Each gate call has an execution-local durable
checkpoint identity and uses Temporal timers/history, so lost worker state and
activity retries cannot skip steps or execute a step a second time. The final
unblocked snapshot is the admission boundary. Clearing one hold cannot clear
another. Broader emergency pause's explicit resume still applies independently.
Emergency Stop retains its existing cancellation behavior; clearing a hold does
not restart cancelled Runs. Changes to the controls and actual waiting/release
transitions have atomic append-only audit rows; unchanged polls do not generate
extra audit entries. Telemetry records redacted checkpoint activity/attempt,
duration and transition identifiers, not free-form reasons or provider payloads.
No new model calls or usage/cost allocation are introduced by the gate.
