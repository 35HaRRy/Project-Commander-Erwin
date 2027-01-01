# Enable Jira intake for the pilot project

For production, follow [secure dashboard and evidence links](secure-dashboard-origin.md): Jira sends signed POSTs directly to the one HTTPS origin at `/webhooks/jira`; the n8n editor and transport routes remain private, and Jira comments and remote links point to authenticated Task detail (not Temporal). The local pilot below is unchanged.

The default [Compose simulation](local-simulation.md) does not enable Jira intake. With the Jira overlay, Jira calls n8n, which forwards the original bytes and signature to the private API. A verified delivery queues a Temporal Lead attempt; HTTP 202 acknowledges delivery, not admission. A completed signed byte-for-byte redelivery is acknowledged with `X-Erwin-Webhook-Replay: true` before entering allocation or edit handlers, using a shared durable receipt. See [HTTP/webhook security](http-webhook-security.md). The Lead checks the current Task, not the event's status or labels. It admits only a matching Run number on a Ready Task in the registered ready project without the `disengaged` label.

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

   The `migrate` service applies `db/002-jira-runs.sql` automatically, including on an existing volume. Do not delete the existing volume.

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

## Managed Project Run allocation and safety gates (issue #142)

A signed Ready webhook requests a targeted Jira reconciliation, which shares the same
allocation path as the periodic reconciliation. Before writing the Run field the worker
rereads the current issue against the registered Project, then verifies the resulting
Run field and Ready eligibility before queueing. The PostgreSQL advisory lock uses
the existing Jira reopen allocation lock. A reserved reopen number is not applied
until the Task returns to Ready; reconciliation avoids changing the prior Run status
while a pending allocation exists. Status corrections hold the same advisory
key with a session-scoped lock: correction markers and comment reservations
commit through that checked-out connection before Jira writes, preserving
webhook suppression and ambiguous-response deduplication without requiring a
second pool connection. The scheduler continues to own dispatch and its
dependency, WIP, emergency-control, budget and capacity gates.

Managed Projects may set an optional `jira.triggerLabel` at onboarding. No label is
required by default; a configured label is checked again by Lead at admission. Tasks
labelled `disengaged` or with invalid Run values remain excluded. Initial allocation
is limited to blank Runs without local Run history and with evidence that the Task was
created or genuinely transitioned to Ready after Project registration. Legacy pilots
keep the existing manual numbered-Run workflow.

**Existing Ready backlog requires explicit approval.** The authenticated Project admin
can list up to 500 observed candidates with
`GET /reconciliation/jira/backlog/:projectKey` and explicitly approve a selected set
of action IDs with `POST /reconciliation/jira/backlog/:projectKey/approve`
(body: `{"actionIds":["123","124"]}`). The action requires a fresh human admin
session and CSRF token. Approval persists the verified actor, exact observed Task/Run,
and Project connection timestamp. Repeated approval is idempotent; stale and
cross-Project selections are rejected. If the Run changes, the latest observation
is listed again for a fresh administrator approval. The prior receipt remains
immutable for audit, but only the newest approved observation grants admission. The next reconciliation verifies current
Ready eligibility and the Run before queuing. No generic Project resume, onboarding
completion or service token implies backlog approval.

**Missed reopen webhook recovery.** For a managed Project, reconciliation may
recover a missing reservation from the tenant's authenticated
[issue changelog endpoint](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-changelog-get).
It requires an admitted, terminal Temporal Run with a known close time, a
complete and continuous post-close status history ending at the current
Ready or Waiting status, and the Jira changelog ID and actor. It bounds
pagination to 20 pages of 50 entries, rejects duplicate IDs, changing totals,
ambiguous histories and changes during the read, and checks the ledger for
reconciler-generated transitions. A recovered reservation uses the same key
lock and unique previous Run as the webhook. It commits before the normal
allocation path writes the Run field or dispatches. Missing permissions,
expired Temporal history, ambiguous events or incomplete history do not
authorize a new Run. Legacy pilots retain the manually numbered workflow.