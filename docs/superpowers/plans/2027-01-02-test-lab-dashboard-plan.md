# Test Lab Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax.

**Goal:** Expose read-only, Project-scoped environment, profile and run evidence from the verified offline Test Lab.

**Architecture:** Operator-managed bounded JSON snapshot, read-only API and redacted contract, protected by existing session guard and path-bound authorization. Dashboard consumes it without network/VM control.

**Tech Stack:** Fastify, TypeScript, React, node:test, existing Chrome harness.

**Spec:** docs/superpowers/specs/2027-01-02-test-lab-dashboard-design.md

## Constraints and review focus

- No credential, remote execution, admin provisioning, network action, arbitrary path, write routes or live provider/Slack action.
- Reject malformed/future observations, unsupported profile, duplicate identities, unknown/secret-bearing fields; expired or missing environment never shown as healthy. No cross-Project authorization from query or session UI state.
- Retain evidence only as historical results; clear stale data on 401/403; no old scope after filter/session change. No horizontal page overflow at 390px.

## Tasks

1. RED: `test/test-lab-dashboard.test.mjs` verifies authorized projection, missing/stale/foreign environment, strict redaction/rejection, no scope leak, exact path evidence, duplicate rejection, revoked session.
2. GREEN: `src/test-lab-dashboard-contract.ts` defines strict snapshot parser, profile metadata, projected list and evidence. `src/test-lab-dashboard-api.ts` reads only trusted local snapshot; `src/api.ts` registers GET routes. Test via `npm run build && node --test test/test-lab-dashboard.test.mjs`.
3. RED: `test/dashboard-test-lab-behavior.test.mjs` verifies navigation, 390px, filter/status, history and empty/failure/revocation. GREEN: `dashboard/src/TestLabPage.tsx`, App route/nav, responsive styles, UI-only read with no stale data on auth denial.
4. Add both tests to dashboard CI invocation. Document exact snapshot contract and manual offline staging, no write or credentials. Run typecheck, lint, build, targeted and existing dashboard tests; record actual limitations; publish one PR with exact model attribution and official review.
