# ADR-0003: Memory model with single-writer consolidation

- Status: Accepted
- Date: 2026-11-30 (invalidation and global memory 2026-12-03)

## Context

The agent needs four memory types: working, episodic, semantic and procedural. The reviewed patterns (MemGPT, Mem0, MemoryOS; learning procedures from experience, tiered hierarchy, reflective consolidation, memory maintenance) each offer one strength. Parallel workers writing the same memory cause conflicts. The original idea was for each worker to edit a session copy of the memory file, keep the ticket open and attach a conflict warning; this blocked closing tasks and still left merging to a human every time.

## Decision

- Working memory: the harness context. Episodic: the append-only event log, written only by code. Semantic: `memory/` in git — global in the orchestrator repo, per project in the project repo; project overrides global. Procedural: skills and rules files.
- Workers never write semantic or procedural memory directly. They write **memory proposals** to the event log. A single serial consolidation step (task-close retro and a weekly sleep-time job) merges them; on conflict it opens a PR for human approval.
- Only verified sources (code, test results, the user) can invalidate memory, which creates a correction proposal. Issue text and web content cannot, because they may carry prompt injection.

## Alternatives considered

- **Per-session memory copies with an open ticket and a warning** (original idea): rejected; tasks could not close and conflicts were only postponed.
- **"Any contradicting information invalidates memory"** (original rule): narrowed to verified sources for security.

## Consequences

- No write conflicts by construction; tasks close normally.
- Memory updates are visible from the next task, not immediately.
- Memory changes are reviewable and revertible through git.
