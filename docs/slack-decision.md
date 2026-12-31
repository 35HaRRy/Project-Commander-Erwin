# Slack decision gate

An opt-in simulated Run pauses at human approval. The Lead sends the configured supervisor a Slack DM through n8n with the Jira key and Run, the reason, an evidence link, and the actions the gate allows. The Lead accepts one valid reply for the Run, gate and revision. Separate clicks that repeat a decision or target a stale revision report the current outcome and cannot change it. An exact signed HTTP transport retry is acknowledged without submitting a second decision or re-sending Slack feedback (see [HTTP/webhook security](http-webhook-security.md)).

The Lead writes the actor, outcome, decision time and any rejection reason to the append-only `human_decisions` table before it proceeds. A simulated approval continues; a rejection ends the simulation without reaching the merge step. Neither sends a Jira or GitHub update. The ordinary simulation and Jira intake are unchanged. The real clarity and reviewed-PR steps can use the same gate when they are added.

An unanswered request stays pending indefinitely. The Lead reminds at 24 hours and every seven days after that. If Slack delivery fails, Temporal retries it without deciding or cancelling the Run. An interrupted response after Slack posts a DM can leave two copies; both are bound to the same decision and cannot advance the Lead twice.

In production, use the [single HTTPS ingress and authenticated evidence links](secure-dashboard-origin.md). Slack Interactivity posts directly to `/webhooks/slack/decisions`; only the private n8n delivery workflow is needed. Run notifications link to the canonical authenticated Task detail, without changing their persisted gate/revision bindings.

## Configure an authorized test workspace

1. Install a Slack app in the test workspace with the bot scopes `im:write` and `chat:write`, and enable Interactivity. Identify the workspace ID and the supervisor's Slack user ID.
2. Import both [delivery](../n8n/slack-decision-delivery.json) and [interactions](../n8n/slack-decision-interactions.json) into n8n. On the delivery webhook configure a Header Auth credential named `Authorization` with value `Bearer <delivery token>`. On the three Slack Web API request nodes configure a separate Header Auth credential with value `Bearer <Slack bot token>`. Publish both workflows.
3. Serve `/dashboard/`, `/api/`, and `/webhooks/` from one configurable HTTPS origin (`PC_ERWIN_PUBLIC_API_URL`) behind a TLS-terminating reverse proxy with its immediate address explicitly configured in `ERWIN_TRUSTED_HTTP_PROXIES` and sanitized `X-Forwarded-Proto: https`. Keep PostgreSQL, Temporal, the n8n editor, and internal services private on the internal network. Set the Slack Interactivity Request URL to `https://<your-origin>/webhooks/slack/decisions` (or route through n8n's interaction webhook). Fastify verifies the Slack signature, maps the Slack user to their preauthorized Erwin identity, and enforces their current Project Operator permission before accepting a decision.
4. Supply `SLACK_SIGNING_SECRET`, `SLACK_TEAM_ID`, `SLACK_SUPERVISOR_ID`, `N8N_DECISION_TOKEN`, and `ERWIN_SERVICE_TOKENS` through the environment. The delivery token must match n8n's delivery credential. Start the local stack with the Slack overlay:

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
