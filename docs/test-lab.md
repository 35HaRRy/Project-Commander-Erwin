# Integration Test Lab — offline readiness v1

This is an **operator-run test tool**, not a production agent or VM administrator. It uses a dedicated, pre-provisioned, disposable Linux VM under a nonzero UID on a local rootless Docker daemon. It never creates a VM, loads/builds/pulls images, edits network policy, connects to a remote daemon, accesses provider credentials, or sends Slack messages. Use #234's separately approved live workflow and independently managed test network only after actual readiness is proved. This profile alone does not satisfy #234's live-delivery acceptance or #128 production recovery targets.

## Operator prerequisites

- Explicitly designate the disposable VM and non-root test account; network, VM and host administration remain the operator's responsibility. No production data, volumes, credentials, privileged Docker socket or unrelated services in this fixture. Independently verify isolation; the tool does not certify an external VM/firewall.
- A clean, exact repository checkout of the reviewed source, a local rootless Docker daemon socket owned by that UID at `/run/user/<uid>/docker.sock`, and the Docker Compose CLI available through the system PATH. At least 2 GiB of free RAM and 5 GiB of available disk at both evidence and rootless storage locations. Rootless storage is under the test account's home.
- Stage trusted CI build artifacts for that exact reviewed commit using the existing sealed build procedure (`manifest.json`, `compiled.tar`, `image.tar`), and preload the exact approved Erwin, PostgreSQL 18, Temporal 1.29.1 and n8n 2.50.11 images. The owner supplies verified content IDs. The tool checks the archive hashes, exact commit, image identity and local availability, not provider or registry availability. It will never fetch missing images. Do not treat an arbitrary local manifest as a trusted CI artifact.
- Create one separate private evidence directory outside the checkout, owned by the test account. Retain it for all runs; choose a unique run ID per attempt. Do not manually reuse or remove an in-progress run's claim.

## Request contract

Store an operator-reviewed JSON request outside the checkout. Supply schemaVersion `1`, profile `backup-alert-readiness-v1`, a unique lowercase `runId`, opaque `environmentId`, exactly expected Linux `hostname`, nonzero expected `uid`, exact 40-character `commit`, canonical `projectKey`, positive `issue` and `pr` numbers, and four exact local `images` content IDs keyed `erwin`, `postgres`, `temporal` and `n8n` (`sha256:` plus 64 lower-case hex characters). Unknown keys and live profiles are rejected. No arguments, external URLs or credentials are permitted.

With the approved dedicated VM and exact source/artifact verified, the operator invokes:

```sh
node scripts/test-lab.mjs /path/to/request.json /path/to/private-evidence /path/to/sealed-artifacts
```

The initial profile only starts PostgreSQL, Temporal, migrations, maintenance API and n8n on its own internal Compose network. No published UI or backend ports, host bind mounts, arbitrary workflows, real credentials or external sends. The readiness check observes service health, migration exit, exact container image IDs and internal network identity, and the expected private API authorization rejection from the n8n fixture. A later explicitly approved live profile is a different operation and must not weaken this one.

## Evidence / interruptions

The run exclusively claims its own evidence directory and records the generated Compose project name, profile, commit, safe resource observations and fixed redacted result. Status `passed` means this offline readiness check only, not actual live Slack delivery (`externalDelivery: not-tested`). Model is `not-recorded` unless separate trusted development provenance exists; do not invent a model from a runtime fixture. Exit `0` means readiness verified and cleanup confirmed; `1` means blocked/failed; `2` means invalid request or evidence could not be recorded. Raw subprocess output, tokens and arbitrary payloads are not printed or recorded.

A started attempt stops its own project, not other Compose projects. Named data volumes are deliberately retained for operator inspection; operator retires them separately after review. A forced termination can leave the unique project/claim behind; absence of final evidence is never success, and the same run ID is refused. The operator checks the named project in `plan.json` and uses their approved local Docker tooling to inspect/recover that exact project. Do not clean the whole daemon or delete unrelated volumes. If cleanup is incomplete, retain evidence and report it.

## Verification status

The Node contract/runner tests work without Docker and run in ordinary CI. CI additionally normalizes the fixed profile with the official Compose CLI, without starting containers; the real CLI identity-rejection path is exercised without contacting Docker. A real VM launch and actual positive service-health result must be verified in a separately approved disposable rootless environment. The existing local VM acceptance, independent guest firewall and controlled Slack access are separate operational proofs. No simulated result is treated as a real delivery receipt.

## Read-only dashboard (issue #238)

The **Test Lab** dashboard at `/dashboard/test-lab` reads an administrator-staged, redacted snapshot; it never contacts the VM, runs a command, uploads data, or edits the evidence directory. It is unregistered by default. An operator may use the existing #237 verified evidence, keeping the original immutable file outside the application.

Set `ERWIN_TEST_LAB_SNAPSHOT_PATH` on the API process to one absolute path inside a dedicated read-only, operator-managed directory. For a container deployment, an operator can supply a separate approved Compose override with only that directory mounted read-only:

```yaml
services:
  api:
    environment:
      ERWIN_TEST_LAB_SNAPSHOT_PATH: /run/erwin-testlab/snapshot.json
    volumes:
      - /operator/approved/test-lab-dashboard:/run/erwin-testlab:ro
```

This is a configuration example, not a deployment instruction or authorization. The directory must not contain credentials, raw logs, or other application data. Ensure the API user can read the regular snapshot file; it must not be group- or world-writable and must not be a symbolic link. The server refuses a snapshot larger than 2 MiB, unknown fields, duplicate identities, malformed dates/IDs, future timestamps, or inconsistent evidence. It exposes a generic unavailable response, never the snapshot path or raw error.

Snapshot v1 consists of exactly three keys: `schemaVersion: 1`, `environments: []`, and `runs: []`. Each environment row is scoped to a Project and contains ONLY these fields, populated from the operator's genuine observation:

```json
{
  "projectKey": "EXAMPLE",
  "environmentId": "test-vm",
  "observedAt": "2027-01-01T09:00:00.000Z",
  "runtime": "rootless-verified",
  "freeMemoryBytes": 3221225472,
  "freeDiskBytes": 8589934592,
  "availability": "available"
}
```

This sample is illustrative, not actual environment evidence. Use `runtime: "unverified"` and/or `availability: "unverified"` with null resource readings where verification is missing. Explicit `unavailable` and readings below 2 GiB RAM / 5 GiB disk remain unavailable. Observations over five minutes old are stale, even when the previous result was available. The dashboard clock advances freshness without performing network probes. Refresh requests read the current snapshot; authorization loss clears the shown data. Historical pass records are not a current live health/capability claim.

Populate `runs` with the exact JSON records from #237's final `evidence.json` files (not claim/plan files). Do not modify evidence, add arbitrary fields, enter real tokens, or mark missing evidence as passed. To assemble a snapshot from a separately maintained JSON array of environment observations and exact final evidence records, on the operator's controlled machine use, for example:

```sh
node --input-type=module -e 'import {readFileSync,writeFileSync} from "node:fs";const [env,...runs]=process.argv.slice(1);const read=p=>JSON.parse(readFileSync(p,"utf8"));writeFileSync("snapshot.new.json",JSON.stringify({schemaVersion:1,environments:read(env),runs:runs.map(read)},null,2)+"\n",{flag:"wx",mode:0o600});' environments.json /operator/reviewed/evidence.json
```

Review the output and preserve the original evidence; atomically stage the reviewed snapshot in the dedicated directory (do not overwrite a newer snapshot accidentally). The dashboard does not import, alter, or deduplicate unrelated files on its own. If the snapshot isn't configured, it shows no registered environments. If a final run has no currently registered environment, its environment is explicitly unregistered; the run's immutable result still means only the prior offline verification.

Authenticated human Project viewers receive only authorized Projects and exact Project/environment/run evidence URLs. Filters are Project, result and the fixed offline readiness profile. The separate evidence endpoint never accepts filesystem paths, and raw model payloads/credentials do not enter the view; v1 runner model provenance is displayed as unknown where not recorded. The profile lists resource prerequisites and time bounds; no control buttons and no live Slack integration are added. #239 covers any future separately authorized start/stop control. Existing dashboard fixture/baseline routes are unchanged.

### Scoped offline request lifecycle (#239, first phase)

Select one Project in Test Lab. A verified global administrator can register the exact reviewed commit/issue/PR and environment from the fresh staged snapshot, using the only supported profile `backup-alert-readiness-v1`. Registry metadata is not VM access. A verified fresh Project operator may record a request; a human Project administrator approves that exact request revision. Both require CSRF and current authorization. Stop before admission cancels; stop after admission only requests stop and cannot certify cleanup. A reserved environment remains reserved until verified terminal cleanup, including after service restart or uncertain synthetic results. Existing control holds block new request/approval; no production Run is modified. Registration reconfiguration cannot override active reservations; disabling remains available and prevents approval without certifying any stop. Every durable transition has an append-only audit record.

**Runner not connected:** the UI and API persist offline requests only. The runner-side lifecycle contract is exercised by controlled synthetic fixtures (including real PostgreSQL concurrency/recovery in CI). There is no runner HTTP endpoint, generic command input, remote execution, network connection, VM credential, automatic external action or actual production deployment in this phase. A separate specifically authorized runner connection and real VM acceptance are required before dispatching an actual test; historical evidence is not proof of current readiness.
