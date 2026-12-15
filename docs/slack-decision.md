# Slack decision gate

An opt-in simulated Run pauses at human approval. The Lead sends the configured supervisor a Slack DM through n8n with the Jira key and Run, the reason, an evidence link, and the actions the gate allows. The Lead accepts one valid reply for the Run, gate and revision. Duplicate or stale buttons report the current outcome and cannot change it.

The Lead writes the actor, outcome, decision time and any rejection reason to the append-only `human_decisions` table before it proceeds. A simulated approval continues; a rejection ends the simulation without reaching the merge step. Neither sends a Jira or GitHub update. The ordinary simulation and Jira intake are unchanged. The real clarity and reviewed-PR steps can use the same gate when they are added.

An unanswered request stays pending indefinitely. The Lead reminds at 24 hours and every seven days after that. If Slack delivery fails, Temporal retries it without deciding or cancelling the Run. An interrupted response after Slack posts a DM can leave two copies; both are bound to the same decision and cannot advance the Lead twice.

## Configure an authorized test workspace

1. Install a Slack app in the test workspace with the bot scopes `im:write` and `chat:write`, and enable Interactivity. Identify the workspace ID and the supervisor's Slack user ID.
2. Import both [delivery](../n8n/slack-decision-delivery.json) and [interactions](../n8n/slack-decision-interactions.json) into n8n. On the delivery webhook configure a Header Auth credential named `Authorization` with value `Bearer <delivery token>`. On the three Slack Web API request nodes configure a separate Header Auth credential with value `Bearer <Slack bot token>`. Publish both workflows.
3. Route only `POST /webhook/slack-decision-interactions` through HTTPS from Slack to n8n. Set the Slack Interactivity Request URL to that route. Keep the delivery webhook, Fastify API, n8n editor, and Temporal internal. The interaction workflow forwards the original form bytes and Slack signature; Fastify verifies them and checks the workspace and supervisor before dispatch.
4. If the local PostgreSQL volume already exists, apply the migrations as the local database owner (fresh volumes do this automatically):

   ```sh
   docker compose exec -T postgres psql -U erwin -d erwin -v ON_ERROR_STOP=1 < db/004-human-decisions.sql
   docker compose exec -T postgres psql -U erwin -d erwin -v ON_ERROR_STOP=1 < db/005-lead-event-duration.sql
   ```

5. Supply `SLACK_SIGNING_SECRET`, `SLACK_TEAM_ID`, `SLACK_SUPERVISOR_ID`, and `N8N_DECISION_TOKEN` through the environment. The delivery token must match n8n's delivery credential. Start the local stack with the Slack overlay:

   ```sh
   docker compose -f compose.yaml -f compose.slack.yaml up --build --wait
   ```

Use a new Jira key and Run number for each simulation. Start one from the local API:

```sh
curl --fail-with-body http://127.0.0.1:3000/simulated-runs \
  -H 'Content-Type: application/json' \
  --data '{
    "jiraKey": "DEMO-7", "run": 1,
    "decision": {
      "gate": "human-approval", "revision": "demo-r1",
      "reason": "Review the simulated change",
      "evidenceUrl": "https://example.com/decision",
      "actions": ["approve", "reject"]
    }
  }'
```

Click **Approve**, or click **Reject** and supply a reason. Click the same button again to see the decision status. Read the simulated timeline at `/simulated-runs/DEMO-7/1/events`. If a communication failure leaves Slack reporting an error, retry the same button; a response already recorded remains final.

## Verify without Slack credentials

`npm test` covers the decision contract, signed interaction handler and delayed reply after 24-hour and seven-day reminders using a deterministic clock. Build the local image first (`docker compose build`), then run `npm run test:slack-compose` for a separate Compose stack with real n8n, Fastify, Temporal, and PostgreSQL and a fake Slack API. It checks an interrupted send, supervisor authorization, stale revision, simultaneous clicks, a duplicate reply after completion, and rejection with a reason. The test owns and removes its Docker volumes.
