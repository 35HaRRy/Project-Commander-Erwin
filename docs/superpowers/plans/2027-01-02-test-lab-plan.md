# Test Lab 1/3 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reproduce the isolated #234 readiness test safely with reviewed offline fixture and immutable evidence.

**Architecture:** A fixed profile contract and operator-run CLI, no arbitrary command input, using existing Erwin image and preloaded database/Temporal/n8n images; evidence is separate from fixture resources. A rootless-only local Docker adapter (no TCP/SSH daemon) is required for actual VM runs.

**Tech Stack:** Node.js 24, Git, rootless Docker Compose, node:test, existing CI.

**Spec:** `docs/superpowers/specs/2027-01-02-test-lab-design.md`.

## Global Constraints
Offline synthetic profile only. No public or loopback publishing in the first profile, no host bind, no production data, no automatic builds or pulls. No arbitrary commands, real provider credentials, network changes or Slack delivery. Evidence reflects actual observed state only, and rootless tests cannot stand in for actual VM acceptance.

## Review Focus
- Mismatched commit or profile cannot start.
- A pre-existing project or duplicate run must not be stopped/reused.
- Failure or timeout produces redacted evidence and bounded cleanup, not a false pass.
- Child output and unexpected fields never enter evidence.
- Runtime must not accept a privileged or remote daemon, inherited credential environment, or a mutable arbitrary image name.

## Tasks
- [ ] RED: add `test/test-lab.test.mjs` for request validation, fixed offline profile, safe evidence/duplicate refusal and scope. GREEN: implement fixed contract in `scripts/test-lab-contract.mjs` and test it.
- [ ] RED: add runner tests for no start on preflight failure, cleanup after failed start, no overlap or unowned cleanup, exact image and source, fixed outcomes. GREEN: implement bounded operator-run adapter and CLI in `scripts/test-lab.mjs`; rootless local runtime only, compose fixed synthetic fixture.
- [ ] Wire offline unit tests into existing CI, add operator runbook and README, test actual entry point (blocked cleanly where Docker or real VM is absent). Record actual limitations, no live Slack.
- [ ] Review branch, full exact GitHub CI and genuine review; real VM proof only after separate user approval, no premature closure.
