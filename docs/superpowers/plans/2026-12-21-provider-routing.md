# Provider Routing for Retries, Outages, and Escalations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Resolve Tier, model, and effort for every step across normal dispatch, retries, provider outages, and lost connections, enforcing adapter/terms/pricing/data-use/evaluation gates for optional models (including OpenCode routes), permitted fallbacks, confidential promotion past free models, actual provider independence after switching, effort and Tier escalation with fresh-session handoffs, and human intervention when no eligible option exists.

**Architecture:** Pure routing, model enablement gating, confidential promotion, independence checking, escalation, and fresh-session handoff logic live in `src/provider-routing.ts`. PostgreSQL schema in `db/030-provider-routing.sql` stores the model catalog with verification/evaluation evidence, provider health state (healthy/outage/connection-lost/rate-limited), immutable routing sessions with handoff summaries, and human-intervention records. Store logic lives in `src/provider-routing-store.ts`, exposed via Fastify routes in `src/provider-routing-api.ts` and registered in `src/api.ts`.

**Tech Stack:** TypeScript, Node.js 24, Fastify 5, PostgreSQL 18 (`pg`), Docker Compose, `node:test`.

**Spec:** GitHub issue #39, `docs/architecture/0006-llm-routing-and-escalation.md`, `docs/architecture/0007-agent-roles.md`, `docs/PC Erwin.md` (§6.1, §8.1, §8.2), `docs/stage-1-development.md`.

## Global Constraints

- Zero new dependencies; use existing `fastify`, `pg`, Node 24 built-ins.
- Zero merge-conflict risk with parallel issues #24 (`db/028`), #40 (`db/029`), and #35 (`db/025`): use `db/030-provider-routing.sql`, put new logic in new files, keep shared-file edits (`src/api.ts`, `compose.yaml`, `package.json`) minimal and isolated.
- Optional and new models (including OpenCode routes) cannot be enabled or routed until supported adapter, current terms, current prices, data-use policy, and an evaluation pass are all verified and recorded.
- Only permitted fallbacks (in project provider allowlist, matching billing choice, healthy) may be selected; confidential projects never use free models or models that train on customer data, promoting cheap-tier work to mid/top tier instead.
- Reviewer independence is enforced against the actual Implementer provider (including after fallback/outage switches); two accounts at the same provider never satisfy independence.
- Model and effort never change mid-session: every escalation or provider switch closes/hands off the prior session and opens a fresh session with a structured handoff summary.
- When top tier fails or no eligible option exists, routing stops and records a human intervention request.
- English docs, comments, commits, and PR. Fixtures only, no real credentials.

## Review Focus

- Enabling an optional OpenCode route (`opencode:DeepSeek V4.1 Flash Free`) with verified terms/prices/data-use/adapter but missing evaluation (or vice versa): must reject with HTTP `422` listing exact missing requirements and remain unroutable.
- Confidential cheap-tier task when `anthropic` has an outage and `opencode:DeepSeek V4.1 Flash Free` is verified and enabled: must skip the free OpenCode model (`confidential-free-model-disallowed`) and promote the task to an eligible non-free `mid` (or `top`) tier model.
- Implementer starts on `anthropic`, hits an outage, and switches to `openai`; subsequent `reviewer` routing must read the actual implementer provider (`openai`) and reject `openai` candidates (`reviewer-independence-violated`), even when `implementerActualProvider` is not explicitly passed.
- CI failure on `low` effort escalates to `medium` on the same model in a fresh session (never mutating the original session), and review rejection on `mid` escalates to `top` in a fresh session; review rejection on `top` triggers human intervention (`top-tier-exhausted`).
- Provider outage or lost connection when all permitted fallbacks are unavailable or violate reviewer independence: records a persisted human intervention (`no-eligible-provider`) and marks the session `escalated-to-human`.

---

### Task 1: Pure provider routing, gating, and escalation domain logic (`src/provider-routing.ts`)

**Files:**
- Create: `src/provider-routing.ts`
- Test: `test/provider-routing.test.mjs`

**Interfaces:**
- Produces:
  - `routingTiers`, `routingEfforts`, `routingRoles`, `routingBillingChoices`, `supportedAdapters`, `providerHealthStates`, `escalationTriggers`
  - `ProviderRoutingInputError`
  - `RoutingModelRecord`, `ModelEnablementCheck`, `ProviderHealthSnapshot`, `ResolveStepRouteInput`, `StepRouteResult`, `EscalationInput`, `EscalationPlanResult`, `SessionHandoffSummary`
  - `defaultRoutingModelCatalog(): RoutingModelRecord[]`
  - `validateModelEnablement(model: RoutingModelRecord): ModelEnablementCheck`
  - `tierForWorkType(workType?: string | null): RoutingTier`
  - `startingEffortForTier(tier: RoutingTier): RoutingEffort`
  - `minimumTierForRole(role: RoutingRole, securitySensitive?: boolean): RoutingTier`
  - `nextEffort(effort: RoutingEffort): RoutingEffort | null`
  - `nextTier(tier: RoutingTier): RoutingTier | null`
  - `resolveStepRoute(input: ResolveStepRouteInput): StepRouteResult`
  - `planEscalation(input: EscalationInput): EscalationPlanResult`

- [ ] **Step 1: Write failing unit tests in `test/provider-routing.test.mjs`**
- [ ] **Step 2: Run `npm run build && node --test test/provider-routing.test.mjs` and confirm RED**
- [ ] **Step 3: Implement `src/provider-routing.ts`**
- [ ] **Step 4: Re-run `npm run build && node --test test/provider-routing.test.mjs` and confirm GREEN**

### Task 2: Database migration `db/030-provider-routing.sql` and PostgreSQL store (`src/provider-routing-store.ts`)

**Files:**
- Create: `db/030-provider-routing.sql`
- Create: `src/provider-routing-store.ts`

**Interfaces:**
- Consumes: `src/provider-routing.ts`
- Produces:
  - `pgProviderRoutingStore(pool: Pool)` with:
    - `listModels()`
    - `getModel(modelKey: string)`
    - `registerModel(input)`
    - `recordModelVerification(modelKey, input)`
    - `recordModelEvaluation(modelKey, input)`
    - `setModelEnabled(modelKey, enabled, actor)`
    - `setProviderHealth(provider, input)`
    - `listProviderHealth()`
    - `resolveAndStartSession(input)`
    - `escalateSession(sessionId, input)`
    - `getRunRoutingState(jiraKey, run)`
    - `listHumanInterventions(jiraKey?, run?)`

- [ ] **Step 1: Write `db/030-provider-routing.sql` with tables, seeded catalog rows, constraints, indexes, and role grants**
- [ ] **Step 2: Implement `src/provider-routing-store.ts`**
- [ ] **Step 3: Run `npm run typecheck && npm run lint`**

### Task 3: Fastify API, Compose wiring, and Documentation

**Files:**
- Create: `src/provider-routing-api.ts`
- Create: `docs/provider-routing.md`
- Modify: `src/api.ts`, `compose.yaml`, `package.json`

**Interfaces:**
- Produces HTTP endpoints:
  - `GET /provider-routing/models`
  - `POST /provider-routing/models`
  - `POST /provider-routing/models/:modelKey/verification`
  - `POST /provider-routing/models/:modelKey/evaluation`
  - `POST /provider-routing/models/:modelKey/enable`
  - `POST /provider-routing/models/:modelKey/disable`
  - `PUT /provider-routing/providers/:provider/health`
  - `GET /provider-routing/providers/health`
  - `POST /provider-routing/resolve`
  - `POST /provider-routing/sessions/:sessionId/escalate`
  - `GET /runs/:jiraKey/:run/provider-routing`
  - `GET /provider-routing/interventions`

- [ ] **Step 1: Implement `src/provider-routing-api.ts`**
- [ ] **Step 2: Register routes in `src/api.ts`, mount `db/030-provider-routing.sql` in `compose.yaml`, add `test:provider-routing` in `package.json`**
- [ ] **Step 3: Document provider routing in `docs/provider-routing.md`**
- [ ] **Step 4: Run `npm run typecheck && npm run lint`**

### Task 4: Compose End-to-End Tests & Full Verification

**Files:**
- Create: `test/provider-routing-compose.test.mjs`

- [ ] **Step 1: Write end-to-end Compose tests covering every acceptance criterion:**
  - Optional OpenCode and new model enablement blocked until adapter, terms, prices, data-use policy, and evaluation are verified; enabled once complete
  - Permitted fallback selection on provider outage and lost connection, rejecting unpermitted providers and billing mismatches
  - Confidential work promoted past eligible free OpenCode models to mid/top tier
  - Actual provider independence preserved for Reviewer after Implementer switches providers due to outage/lost connection
  - Effort escalation (CI failure: same model, higher effort, fresh session with handoff summary)
  - Tier escalation (review rejection: higher tier, fresh session with handoff summary)
  - Human intervention recorded when top tier fails or when no eligible option exists
  - Persistence across API restart
- [ ] **Step 2: Run `docker compose up --build --wait`, `npm run test:provider-routing`, `npm run typecheck`, `npm run lint`, `npm test`, `npm run test:replay`, `npm run test:slack-compose`**
- [ ] **Step 3: Rebase on `origin/master`, open PR with `Closes #39`, settle CI & Devin Review**
