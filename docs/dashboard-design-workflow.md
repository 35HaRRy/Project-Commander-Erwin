# Dashboard design and selection

The developer chooses one visual language for the PC Erwin dashboard. The first comparison covers the human queue and Task detail together. Later comparisons explore how to arrange information and complete a specific action within that language.

## First comparison

Start with the same scenario in both candidates. A supervisor has two Tasks awaiting a decision. One needs approval of a risk-labelled plan. The other has passed CI and independent review and needs PR approval. Show how long each has been waiting. Open the latter, inspect the evidence, reject it with a reason and return to the queue. Repeat with approval, then try acting on a decision already answered in Slack.

Evaluate the queue, navigation and detail view as one experience. Can the supervisor identify the oldest request, tell a plan approval from a PR approval, find the relevant evidence and understand the result of acting? Use the [Task statuses in the project brief](PC%20Erwin.md#41-task-statuses) throughout.

## GitHub issue sequence

Create a working UI issue and two companion issues for the initial pair. Repeat this sequence for each subsequent screen. Link all three and use the same scenarios in each. The development process uses [Google AI Studio](https://aistudio.google.com/) during design. The running dashboard has no dependency on it.

**Working UI.** The implementation agent delivers a functional React and TypeScript view in the Vite app, backed by the Fastify API. Verify real interactions and capture reproducible screenshots with synthetic data. Keep this version usable throughout the comparison.

### AI Studio step 1 — Prepare the prompt and record the choice

The LLM produces a ready-to-paste English prompt and a list of the reference images to attach. Include the following in the prompt package.

- Describe the supervisor's goal, starting state, actions, outcomes and fields shown. Supply the same synthetic example data and viewport sizes used for the working UI.
- Request a React and TypeScript prototype with local sample data. Include loading, empty, failure and stale-decision states where applicable. Use synthetic content for screenshots and examples.
- For the initial pair, request one coherent proposal covering both views and their navigation. For later screens, provide the approved reference screenshots, theme values and shared component rules. Identify which placement or interaction the alternative should explore.

The developer runs the prompt in AI Studio and compares both results side by side at matching sizes. Record the chosen version, reason, screenshots and any changes needed in the comparison issue. The choice belongs to the developer.

### AI Studio step 2 — Adapt selected reference files

If the developer chooses the working UI, close the companion integration issue as skipped with a link to the decision. No export or file import is required. Continue with the working version.

If the developer chooses AI Studio, the developer exports and manually adds the selected files to the project as references, then records their location in the issue. The implementation agent adapts the chosen layout and interactions into the relevant production views using shared components, real API data and the existing decision flow. Keep the reference files outside the runtime build. Re-run the working UI scenarios and attach the results.

The comparison depends on the working UI. Integration depends on the recorded choice and starts only after the selected files are available. For the initial pair, publish the shared baseline when that branch is resolved, either by skipping integration or by completing it. Subsequent screens use this baseline. Independent work can proceed during a comparison.

## Shared baseline and acceptance checks

Capture the selected pair as reference screenshots. Define colors, type, spacing and corner radii as shared theme tokens. Implement navigation, tables, status labels and approval dialogs as reusable React components. For example, a later design may group CI results by failing check while retaining the same status labels and decision controls.

Apply these checks across the three linked issues.

- [ ] The first implementation PR captures the working pair. The comparison shows both candidates at matching viewport sizes. Later UI PRs show the new screen beside the approved reference views.
- [ ] The screen uses the shared navigation, theme and components. Any new shared pattern includes examples of its states.
- [ ] Tests cover the screen's primary action and relevant alternate states. Both candidates preserve the same decision semantics.
- [ ] Visual regression tests use fixed data and time. A shared component change runs checks on every affected screen, including the original pair. The developer reviews intentional screenshot differences before updating the baseline.
