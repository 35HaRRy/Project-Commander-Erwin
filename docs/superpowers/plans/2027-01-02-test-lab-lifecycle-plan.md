# Test Lab lifecycle implementation plan

> Implement test-first, in isolated checkout. Synthetic execution only.

**Goal:** Add durable, scoped offline test request and lifecycle contract without a remote executor.
**Architecture:** Fixed profile, exact immutable binding, registration and state journal; existing session/auth and read-only evidence. No external transport.
**Tech Stack:** TypeScript, Fastify, PostgreSQL, React, node:test.
**Spec:** docs/superpowers/specs/2027-01-02-test-lab-lifecycle-design.md

1. Add `test/test-lab-lifecycle.test.mjs` red tests for invalid data, stale revision, exact identity, exclusive admission, stop/uncertainty and cleanup. Implement `src/test-lab-lifecycle.ts` pure contract.
2. Add new migration and `src/test-lab-lifecycle-store.ts`: transactions, registry lock, CAS, unique reservation and append-only audit. Exercise actual PostgreSQL in CI, fail closed on unavailable database. No mutable foreign scope.
3. Extend auth route policies and add `src/test-lab-lifecycle-api.ts` with strict request validation, current verified human roles and fresh CSRF, locked down exact route selectors. UI lists registered configuration/requests with explicit confirmation, never dispatches real work. Test denial/revocation/invalid input and mobile view.
4. Document synthetic-only operation and remaining live integration approval. Build, lint, typecheck, targeted tests, CI/Codex exact commit before critical owner approval. Keep issue open if operational proof remains absent.
