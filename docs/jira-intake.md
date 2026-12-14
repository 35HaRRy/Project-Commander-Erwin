# Enable Jira intake for the pilot project

The default [Compose simulation](local-simulation.md) does not enable Jira intake. With the Jira overlay, Jira calls n8n, which forwards the original bytes and signature to the private API. A verified delivery queues a Temporal Lead attempt; HTTP 202 acknowledges delivery, not admission. The Lead checks the current Task, not the event's status or labels. It admits only a matching Run number on a Ready Task in the registered ready project without the `disengaged` label.

## Jira and Temporal setup

1. [Register the pilot](pilot-registration.md). Save the output as `pilot-record.json` in a private directory readable by the Compose worker (UID 1000). Mount the directory rather than the file, so the worker sees atomic re-registrations. If registration fails without replacing the output, remove the stale record before accepting new deliveries.
2. In the pilot project, configure a **Number Field** for the Run number and a visible **Text Field (single line)** for the current Lead step. Note their REST field IDs (`customfield_…`). Set Run number to **1** before the Task first becomes Ready. To reopen it for a new Run, increment the number and set the Task to Ready. The fields must be available on the relevant issue types and the step field must be editable by the integration account.
3. Configure the Jira workflow with statuses named **Ready** and **In Progress**, and make the transition from Ready to In Progress available to the integration account. Grant that account browse, transition, edit issue, add comment and edit own comment permissions, and permission to manage remote issue links.
4. Supply the following through a private environment file or your local secret store. Do not commit credentials.

   | Variable | Value |
   | --- | --- |
   | `JIRA_PILOT_DIR` | Absolute path to the directory containing `pilot-record.json`. |
   | `JIRA_WEBHOOK_SECRET` | The secret used by the signed Jira webhook. |
   | `JIRA_RUN_FIELD`, `JIRA_STEP_FIELD` | The Number Field and Text Field REST IDs, respectively. |
   | `JIRA_EMAIL`, `JIRA_API_TOKEN` | Jira Cloud integration account and token. |
   | `JIRA_CLOUD_ID` | Optional. For a scoped Cloud token, set the Cloud ID of the same site registered in the pilot record. Omit for direct site authentication. |
   | `TEMPORAL_UI_URL` | Operator-accessible base URL of your Temporal UI, used for the output links. The overlay does not expose the UI. |

5. Start the overlay:

   ```sh
   docker compose -f compose.yaml -f compose.jira.yaml up --build --wait
   ```

   For an existing local simulation database, apply the new table migration before enabling the overlay. Compose runs it automatically on fresh volumes. Do not delete the existing volume.

   ```sh
   docker compose up -d --wait postgres
   docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U erwin -d erwin \
     -f /docker-entrypoint-initdb.d/002-jira-runs.sql
   ```

## Webhook setup

Import [the transport workflow](../n8n/jira-intake.json) into the loopback n8n editor and publish it. Configure a Jira Cloud webhook for issue-created and issue-updated events with the signing secret above; keep the body enabled. Use a Jira project filter to limit traffic, not as an authorization check. Preserve `X-Hub-Signature` and the body through the TLS reverse proxy. Publish **only** `POST /webhook/jira-intake` to n8n (loopback port 5678); do not publish the n8n editor, test webhooks, Fastify, Temporal, or PostgreSQL.

## Expected result and retries

A new admitted Run has Temporal workflow ID `jira-lead/<jira-key>/<run>`. Repeating the delivery, including after Temporal history expires, cannot create another admitted Run because the PostgreSQL Run record is retained. A rejected attempt does not reserve the Run number; a later Ready update can admit it. Jira gets native **In Progress** status, an `intake` step field, a history link, and one comment containing the status, step and link. This slice stops at intake and does not dispatch triage.

The Lead retries transient Jira errors with backoff for up to one day. It checks current Jira state before retrying a transition and upserts the history link by stable ID. It finds its comment by the `pc-erwin-run` property and edits it in place; an ambiguous create response triggers read-only reconciliation for that comment (no second create). A rate limit or a known connection refusal before sending allows another create attempt. If Jira never returns the marked comment after an ambiguous write, the Lead eventually fails visibly in Temporal. Investigate in Jira before repairing the comment; sending the webhook again does not create another Run. Jira does not provide an idempotency key for comment creation.

The repository check uses synthetic signed deliveries and a mocked Jira REST API:

```sh
npm run build
node --test test/jira-intake.test.mjs
```
