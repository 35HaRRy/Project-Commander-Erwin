# Master CI

The `CI` workflow (`.github/workflows/ci.yml`) runs on every pull request, merge group and push to `master`. It has one job, so `master` needs one required check.

## Required branch configuration

A repository administrator sets this under **Settings → Branches** (or as a ruleset) for `master`:

| Setting | Value |
| --- | --- |
| Require a pull request before merging | on |
| Require status checks to pass | on |
| Required check | `simulated-task` (GitHub Actions) |
| Require branches to be up to date | on |
| Allow force pushes and deletions | off |

The workflow file cannot enforce these settings. Read the current state with:

```sh
gh api repos/35HaRRy/Project-Commander-Erwin/branches/master --jq '{protected, protection}'
```

`protected` must be `true` and `protection.required_status_checks.contexts` must contain `simulated-task`. Renaming the job requires updating the required check as well.

## Database disconnects

The API checks a reused PostgreSQL connection before giving it to a request, and replaces it if PostgreSQL has closed it. It never replays a caller's statement: if the connection is lost while a statement runs, the request fails. The Jira webhook acknowledges a delivery only after Temporal holds the Run, so a failed delivery can be sent again; the Workflow ID and `jira_runs` prevent a second Run.
