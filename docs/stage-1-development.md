# PC Erwin Stage 1 development plan

Build a supervised path from one Ready Jira Task to a merged GitHub PR in one project. Extend that path to multiple projects after demonstrating the first Run. Use the [project brief](PC%20Erwin.md) for the vocabulary, lifecycle, role permissions and operating rules. GitHub Issues track the engineering work to build PC Erwin. Jira supplies the Tasks PC Erwin processes.

## Development loop

1. Pick an open GitHub issue whose blockers have closed. Read its acceptance criteria and the relevant architecture decisions. Use one small, demonstrable behavior as the unit of delivery.
2. Write the first failing test for that behavior, implement it through the real entry point and refactor with passing tests. Keep external services replaceable in repeatable tests. For integration work, demonstrate the same scenario against an authorized test project.
3. Run type checks, lint, tests and the applicable integration or visual checks. Show the observable result in the PR, including how to reproduce it. For external writes, exercise duplicate delivery and recovery after an interrupted response.
4. Have a human review the change and its evidence. Close the issue when its behavior is verified and delivered. Record the developer's design choice separately for each UI comparison.

## First delivery

Run a single-user installation locally with Docker Compose. Use TypeScript for the Temporal Lead, workers, Node.js Fastify API and React dashboard built with Vite. Share the Task status and decision contracts between the API and dashboard. Store the append-only event log in PostgreSQL. Keep the dashboard and internal services local. Expose only the webhook endpoints required for enabled integrations.

Start with a simulated Run through the eleven lifecycle steps. Replace the simulated actions with real integrations in small increments. A simulated Run must be distinguishable from real work. Rehearse retries, worker restarts and duplicate events before allowing the pilot to change a repository.

The pilot uses a single ready project and a low-risk Task. Demonstrate the following sequence.

1. A Jira change reaches n8n and starts a Lead for the Jira key and Run number. Duplicate events resolve to the same Run. Temporal owns state and projects it to Jira.
2. Stage 1 rules record triage and routing decisions. The Lead checks readiness, requests clarification when needed and dispatches the Planner. The Planner writes its specification within its permitted scope.
3. The Implementer works in an isolated worktree and sandbox with a reserved budget. It tests the change and opens one PR. CI and a fresh, independent Reviewer validate the change. Show at least one correction returning to implementation within the same Run.
4. The supervisor inspects the evidence in Task detail and decides through the dashboard or a Slack direct message. A rejection carries a reason. Approval permits the [applicable merge path](architecture/0012-merge-without-native-queue.md).
5. Record the post-merge summary, metrics and retro proposals, complete the Run and confirm Done in Jira. Demonstrate the first delivery without a deploy label. Exercise deployment separately on a configured target.

## Human decisions

The human queue shows the project, Jira key, reason and elapsed wait. Task detail shows the current step, plan, PR, CI results and independent review. T3 Code provides access to agent threads for supervision and intervention.

Fastify and Slack via n8n forward decisions to the same Lead. Bind each request to its Run, gate and revision. Check the supervisor's identity in each channel. The Lead accepts the first valid reply, records who decided what and returns the current result to duplicate or stale callers. For example, rejecting a PR on the dashboard invalidates the old Slack approval button. A revised PR receives a fresh request. Use the [reminder and cancellation rules](architecture/0011-no-automatic-cancellation.md) while waiting.

Start with the queue and Task detail as one design comparison. Apply the [dashboard design workflow](dashboard-design-workflow.md) to every subsequent screen, including Agents and Subscriptions. The project implementation and AI Studio alternative use equivalent scenarios. The developer controls selection and manual reference import.

## Agents and Subscriptions

Use Claude Code for the Planner and Implementer and Codex for the Reviewer by default. Drive headless sessions through ACP. Before enabling a provider, verify supported subscription use, authentication, automation terms and quota visibility for the actual account type. Record available capabilities and the verification date. Treat unverified providers as unavailable.

- **Connect.** Let the operator sign in through the provider's supported flow, test the connection and disconnect. Show the account alias, provider, usable capabilities and connection state. If subscriptions cannot support the required operation, explain the limitation. Switching to paid API access requires an explicit choice.
- **Select.** Set an agent, model and connected account per role globally. Allow individual projects to override those defaults and return to inheritance. Preview the effective assignment and the source of each setting.
- **Validate.** Apply project confidentiality and provider restrictions, role permissions, model evaluation requirements and [routing rules](architecture/0006-llm-routing-and-escalation.md). Validate independence against the actual Implementer provider, including after fallback. Two accounts at the same provider cannot satisfy that requirement.
- **Activate.** Submit routing changes through a human-approved PR. Store account references separately from credentials. Pin approved versions when a Run starts. Disconnecting an account removes access immediately. If a pinned assignment becomes unusable, follow the approved fallback and escalation policy, preserving the operator's billing choice.

## Extending the pilot

- **Supervise several projects.** Prove onboarding and offboarding, concurrency limits, Jira dependencies, module serialization, recovery commands and reconciliation with two projects. A failure in one Run must leave independent work able to progress.
- **Handle higher-risk work.** Exercise human plan approval, independent acceptance tests, child workflows, controlled follow-up Tasks and review of each risky subtask. Preserve the final independent review for every execution mode.
- **Control spending.** Enforce [budget and quota](architecture/0009-budget-vs-provider-quota.md) independently. Surface remaining quota, pace, budget decisions and failure reasons. Measure cost per merged PR and review role scorecards before changing routing.
- **Operate the service.** Exercise labelled deploys, smoke checks, human-approved rollback, incident triage, reminders, cancellation, maintenance schedules and recovery from backup. Document the actual backup, log retention and stuck-workflow settings with their operational checks.
- **Learn from Runs.** Apply [single-writer consolidation](architecture/0003-memory-single-writer-consolidation.md). Verify that approved learning reaches the next Task. Keep the Stage 1 decision history for later evaluation under [ADR-0002](architecture/0002-rules-first-then-jev.md). JEV and OpenHands belong to Stage 2.
