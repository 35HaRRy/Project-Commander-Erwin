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
