# Domain Docs

How the engineering skills should consume this repo's domain documentation.

## Before exploring, read these

- **Glossary**: `docs/PC Erwin.md`, section **2. Glossary**. That table is the single home for project vocabulary; do not create a second copy.
- **ADRs**: `docs/architecture/` (numbered `0001`–`0011`). Read the ones that touch the area you're about to work in.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront.

## File structure

Single-context repo:

```
/
├── AGENTS.md                  ← agent config, points at docs/agents/
├── CLAUDE.md                  ← @AGENTS.md
├── docs/
│   ├── PC Erwin.md            ← project brief + glossary (§2)
│   ├── 02-pc-erwin-yol-haritasi.md
│   ├── architecture/          ← ADRs 0001–0011
│   └── agents/                ← this folder
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in the glossary. Don't drift to synonyms the glossary explicitly avoids — e.g. the glossary retires "story", "ticket", "issue" in favour of **Task**, and "main-scrum agent" / "Lead Agent" / "Orchestrator agent" in favour of **Lead**.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0001 (deterministic central orchestration), but worth reopening because…_
