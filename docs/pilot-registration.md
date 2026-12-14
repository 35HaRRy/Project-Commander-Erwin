# Register the pilot project

Run this local operator command with Node.js 24 or later. It reads GitHub and Jira Cloud; it does not create a Task, write to either service, or deploy anything. The Compose simulation remains independent of the pilot.

1. Save the pilot settings to a local JSON file, outside the repository. Use a deploy target alias, not deploy credentials.

   ```json
   {
     "repository": "example/pilot",
     "jira": { "baseUrl": "https://pilot.atlassian.net", "projectKey": "PILOT" },
     "confidential": true,
     "permittedProviders": ["anthropic", "openai"],
     "budget": { "monthlyUsd": 100, "perTaskUsd": 10 },
     "deploy": { "enabled": false, "target": null }
   }
   ```

   Budget values are API-equivalent USD (ADR-0009). Set `enabled` to `true` and supply a target alias only for a configured deployment. Registration records these settings; it does not validate provider accounts or deploy targets.

2. Supply already-authorized credentials in the environment, not in either file: `GH_TOKEN` (or `GITHUB_TOKEN`) and `JIRA_EMAIL` with `JIRA_API_TOKEN`. The GitHub identity must have repository write access and be able to read repository metadata, branch protection and rules, checks, and commit statuses. For fine-grained GitHub tokens, reading classic branch protection requires repository Administration read access. Jira credentials must authenticate and be able to see the configured project. For scoped Jira Cloud tokens, the command discovers the site's Cloud ID and retries through the Atlassian API gateway when the site rejects direct authentication.

3. Build and run the command, with an existing parent directory for the output:

   ```sh
   npm ci
   npm run build
   node dist/register-pilot.js /path/to/settings.json /path/to/pilot-record.json
   ```

The command prints a JSON result and saves one pilot record without credentials. Use the same record path to re-register; the command rechecks readiness and atomically replaces the previous result, including when the project becomes blocked. Keep this file outside version control. Exit `0` means `canAcceptWork: true`; exit `1` means the record was saved with `canAcceptWork: false`. Exit `2` means the attempt did not produce a usable result; do not act on a previous ready record when the command fails.

Readiness checks access, the default branch's protection and required CI contexts, and successful checks or statuses on its observed head. The report distinguishes GitHub Merge Queue eligibility from issues such as a missing rule, insufficient access, or a temporary API failure. A supported repository must have a native queue configured. Configure its GitHub Actions workflows to also run on `merge_group` so the queue can receive required results; a default-branch CI result is not proof of a queue run. A repository confirmed to be ineligible must enforce strict, up-to-date required checks to use the serialized merge path in [ADR-0012](architecture/0012-merge-without-native-queue.md). Unknown eligibility, a failed probe, and a branch with no required checks all block work.

This is a point-in-time readiness result, not permission to bypass GitHub rules. Real Task intake must reject a blocked project, and the applicable branch rules must be checked again before merging.

To exercise registration, re-registration, and a failed readiness check without external credentials:

```sh
PILOT_EVIDENCE=1 npm run test:pilot
```
