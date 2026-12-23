# Internal shadow-service operations

This runbook covers the container and chart on `main`. Use the runbook from the exact tag for an installed release. The [earlier v0.1.7 candidate](https://github.com/m1ngshum/alert-lab/tree/8eb3b8b87d8f2307d7972fd08f549bd51a3ca685) predates the trusted-schema change, `absoluteFormOrigins`, the 64 MiB scratch limit and the optional NetworkPolicy. Check the [release and runtime boundaries](SECURITY.md#release-and-runtime-boundaries) before relying on these controls.

On that earlier revision, a backup using `SQLITE_USE_URI=1` and a `file:` URI with `mode=rw` fails. The webhook treats a null `truncatedAlerts` count as zero, and kind cleanup can modify the host kubeconfig. [PR #83](https://github.com/m1ngshum/alert-lab/pull/83) corrected all three issues. Use the corrected scripts on `main` for local tests.

The anonymous public MCP Worker has separate [operations](mcp/OPERATIONS.md), with no SQLite database, ingestion token or Prometheus connector. See the [roadmap](ROADMAP.md) for planned work.

Alert Lab is a single-replica shadow service. Keep primary paging unchanged. Monitor pod readiness, `storage_write_failed`/`worker_failed` events, PVC capacity and growing unresolved episodes. Logs contain event names and episode IDs, not tokens, queries or evidence. API evidence and the database can still be sensitive; apply cluster storage encryption and restricted access appropriate to your environment.

The service defaults to `/data/alert-lab.db`. If you set `DB_PATH`, use a path on persistent storage. With `SQLITE_USE_URI=1`, a `file:` URI must refer to an existing writable database file. Blank paths, `:memory:`, and URIs that open temporary databases fail startup before the service accepts alerts.

The service connection and the read-only backup source connection disable SQLite trusted schemas. This restricts which SQL functions and virtual tables database schema objects can invoke. Existing Alert Lab databases and backups use the same on-disk format.

## Recover from a rejected shadow notification

Alert Lab accepts complete batches of 1–100 alerts up to 1 MiB. Alertmanager's [`max_alerts`](https://github.com/prometheus/alertmanager/blob/v0.35.1/notify/webhook/webhook.go) controls truncation. It never splits a group. For a group of 101 alerts, `max_alerts: 0` sends all 101 and `max_alerts: 100` sends 100 with `truncatedAlerts: 1`. Within the body size limit, both deliveries receive HTTP 400 and write no episodes.

1. Check the shadow receiver's delivery error. Alertmanager retries HTTP 503. HTTP 400 (invalid batch) and 413 (body too large) are terminal for that notification.
2. For a group-count failure, keep `max_alerts: 0` and group by all labels with `group_by: ['...']` on the shadow child only. Follow the [primary group-key precautions](README.md#bound-the-shadow-route-independently) before changing routes. For HTTP 413, check the payload size even for a single alert.
3. Verify firing and resolution delivery with synthetic alerts. Reconcile affected fingerprints and start times against source history across all episode pages. Earlier notifications may already have written episodes. Never clear `truncatedAlerts` to force an incomplete batch through validation.

## Restrict absolute-form HTTP requests

If clients or a gateway send a full URL in the request line, set `absoluteFormOrigins` in the service JSON to list the origins this deployment serves. For example, these Helm values accept `GET http://alert-lab.alert-lab.svc:8080/healthz HTTP/1.1` and reject requests for other origins.

```yaml
config:
  absoluteFormOrigins:
    - http://alert-lab.alert-lab.svc:8080
```

Use a nonempty list of HTTP(S) origins with no trailing slash, credentials, wildcards, path, query or fragment. Invalid lists fail startup. The service compares scheme, host and effective port using [Node 26.15.0 URL origins](https://nodejs.org/download/release/v26.15.0/docs/api/url.html#urlorigin). Only list HTTPS origins behind a trusted TLS gateway that validates the original request and restricts direct access to the service.

An unlisted origin receives 421 before routing, authentication or `100 Continue`. The absolute URL supplies the origin even when the required HTTP/1.1 `Host` header differs. Omitting the list preserves the existing unrestricted origin selection. Ordinary paths such as `GET /healthz` remain unchanged. If a gateway rewrites URLs to paths, enforce the origin policy there. See [RFC 9112 §3.2.2](https://www.rfc-editor.org/rfc/rfc9112.html#section-3.2.2) and [RFC 9110 §7.4](https://www.rfc-editor.org/rfc/rfc9110.html#section-7.4), checked 12 December 2026.

## Pod network isolation

Set `networkPolicy.enabled: true` to isolate the Alert Lab pods for both ingress and egress. The chart defaults to leaving network access to the cluster's existing policies. When enabled, empty rule lists allow no traffic in their respective direction through this policy. An empty rule object (`{}`) allows all traffic in that direction. Other policies that select the same pods can grant additional access. Enforcement requires a network plugin that supports [Kubernetes NetworkPolicy](https://kubernetes.io/docs/concepts/services-networking/network-policies/).

The chart accepts Kubernetes ingress and egress rules. For example, with Alertmanager and Prometheus in the `monitoring` namespace and CoreDNS in `kube-system`:

```yaml
networkPolicy:
  enabled: true
  ingress:
    - from:
        - namespaceSelector:
            matchLabels: {kubernetes.io/metadata.name: monitoring}
          podSelector:
            matchLabels: {app.kubernetes.io/name: alertmanager}
      ports:
        - {protocol: TCP, port: 8080}
  egress:
    - to:
        - namespaceSelector:
            matchLabels: {kubernetes.io/metadata.name: monitoring}
          podSelector:
            matchLabels: {app.kubernetes.io/name: prometheus}
      ports:
        - {protocol: TCP, port: 9090}
    - to:
        - namespaceSelector:
            matchLabels: {kubernetes.io/metadata.name: kube-system}
          podSelector:
            matchLabels: {k8s-app: kube-dns}
      ports:
        - {protocol: UDP, port: 53}
        - {protocol: TCP, port: 53}
```

Match the actual labels and ports for DNS (including NodeLocal DNS if used), Prometheus, Alertmanager, and any clients that need the API or UI. The policy applies to the whole TCP service port, so keep application authentication in place. On your cluster, verify an authenticated shadow webhook, a Prometheus evidence query, and denial from an unlisted peer before relying on the policy.

## Backup

The image includes an online SQLite backup command. Run it within the pod, choosing a new path on the writable PVC:

```sh
pod="$(kubectl -n alert-lab get pod -l app.kubernetes.io/instance=alert-lab -o jsonpath='{.items[0].metadata.name}')"
kubectl -n alert-lab exec "$pod" -- node bin/backup.mjs /data/backup.db
```

With `SQLITE_USE_URI=1`, the backup command on `main` accepts the service's existing `DB_PATH`, including `file:/data/alert-lab.db?mode=rw`. It opens the source read-only using `mode=ro` because [SQLite URI access modes](https://www.sqlite.org/c3ref/open.html) cannot grant more access than the connection flags allow. A missing source still fails the backup.

After the backup command succeeds, download from the same pod. The local filesystem must support hard links.

```sh
(
  umask 077
  staging=$(mktemp -d ./.alert-lab-download.XXXXXX) || exit 1
  trap 'rm -f "$staging/backup.db"; rmdir "$staging"' EXIT
  trap 'exit 1' HUP INT TERM
  kubectl -n alert-lab exec "$pod" -- node -e 'require("node:stream/promises").pipeline(require("node:fs").createReadStream("/data/backup.db"),process.stdout).catch(()=>{process.exitCode=1})' \
    > "$staging/backup.db" &&
    test -s "$staging/backup.db" &&
    ln "$staging/backup.db" .
)
```

This creates `./backup.db` only after a successful, nonempty transfer and preserves any existing destination. If the download process is killed before cleanup, remove its private `.alert-lab-download-*` staging directory after confirming the process has stopped.

Store the backup securely off the PVC and remove the on-volume copy after verifying it. Never copy only the live `.db` file while SQLite WAL writes are active. The command publishes the completed mode-0600 snapshot with a hard link on the destination filesystem and refuses to replace an existing file. If the process is killed, a private `.alert-lab-backup-*` staging directory may remain beside the destination. Remove it after confirming its backup process has stopped. Periodic backups are the deployer's responsibility.

## Restore

1. Stop ingestion, scale the deployment to zero and wait for the pod to exit. Mount the same PVC in an administrative maintenance pod.
2. Locate the database file the service opens. The default is `/data/alert-lab.db`. If you set `DB_PATH`, use the corresponding file on the volume. For example, with `SQLITE_USE_URI=1` and `DB_PATH=file:/data/history.db?mode=rw`, restore to `/data/history.db`. If the configured file is missing, a plain path can yield a healthy, empty database while `mode=rw` prevents startup.
3. Move the current database and its `-wal` and `-shm` files together to a separate rollback location. Restore the verified backup at the identified path with UID/GID 1000 and mode 0600. Leave no old WAL or SHM files beside the restored database.
4. Remove the maintenance pod and start one replica. Check readiness and compare episode IDs and source states in `GET /v1/episodes` against the backup across all pages before resuming webhook delivery. Account for startup cleanup of episodes completed more than seven days ago. Due rechecks resume from persisted state.

The service rejects newer database schemas. Schema 3 marks the database as using precise timestamp identities so older writers refuse it. Advancing from schema 2 changes the SQLite version metadata without rewriting episodes or changing tables. Advancing from schema 1 also creates the evidence configuration record introduced in schema 2. Both paths preserve episode IDs, decisions, and replay.

## Upgrade, rollback and uninstall

Back up first. Review image digest, chart diff, policy version and schema compatibility. `Recreate` deliberately allows downtime so two replicas cannot share SQLite. Alertmanager retries must remain enabled. A rollback requires a compatible database schema or restoration of a pre-upgrade backup.

Before upgrading from schema 1 or 2, or changing the alert selector, Prometheus URL, query mappings, or Prometheus credential, let the original deployment receive source resolutions for every firing episode. An episode may still be firing after its last policy decision. Check `source_status` on all pages of `GET /v1/episodes` and keep resolution delivery enabled.

Once drained, pause delivery at the receiver boundary while keeping Alertmanager retries enabled. Confirm there are still no firing episodes and verify a final backup in the original schema before switching images. After a Prometheus Secret value change, explicitly restart the replica and verify readiness before resuming delivery.

On `main`, the service reads token files at startup and trims surrounding whitespace, including a final newline. The service token must then contain 32–512 visible ASCII characters. A configured Prometheus token must contain at least one visible ASCII character. Embedded whitespace, control characters and non-ASCII characters in either trimmed token prevent startup. For intentional anonymous access to Prometheus, omit `prometheusCredentials.existingSecret` in Helm or leave `PROMETHEUS_TOKEN_FILE` unset when running directly.

If startup reports a configuration conflict, restore the previous configuration and credential so the service can resume. If an upgrade refuses to start because episodes are still firing, the database keeps its original schema version. Redeploy the previous image with its original configuration on the same PVC, resolve the firing episodes, and retry the change. If the source cannot send resolutions, retain the old database for history and start the new configuration on a separate PVC.

After a successful schema-3 cutover, rolling back to an older writer requires restoring the compatible pre-upgrade backup. Preserve the schema-3 database for history and reconcile source events accepted after that backup before resuming collection on the old deployment.

Helm retains chart-created PVCs on uninstall. Do not delete a retained PVC until its history is backed up or intentionally discarded. Reinstall using `persistence.existingClaim` to reuse it. Scaling above one replica is unsupported and rejected by the chart.

## Legacy timestamp conflicts

New webhook deliveries use an RFC 3339 start time with a UTC designator or numeric offset and up to nine fractional digits. Equivalent representations deduplicate. Older rows keep their millisecond IDs and history. Millisecond-aligned deliveries still match those rows.

Schema 3 requires older firing episodes to resolve before cutover. An aligned delivery matching a retained legacy row is acknowledged as a duplicate of its resolved history. That row lacks the precision to distinguish the original start within the millisecond. Check the source history if an aligned event appears to have been missed.

If a finer-precision start falls in a legacy row's fingerprint and millisecond window, the receiver returns HTTP 409, logs `legacy_timestamp_conflict`, and rolls back the entire batch. Alertmanager treats this response as a terminal notification failure. Check the failed notification against authoritative source history and replay independently verified, unaffected events separately. A confirmed distinct event that must be collected before the legacy row expires needs a separate deployment and PVC. Normal retention still applies.

## Prepare a release

Use one reviewed stable `MAJOR.MINOR.PATCH` in the root package, both root lockfile version fields, chart version and appVersion, and default image tag. Add `release-notes/v<version>.md` with the heading `# Alert Lab v<version>`, a blank line and the changes for that version. Review the text against the previous published tag. The guard checks the filename, heading and presence of a body. The MCP package has its own version.

With the pinned Node and Helm on PATH, run `node scripts/release-guard.mjs check` offline and `node --test test/release.test.mjs` for mocked failures and success. Neither checks live availability. Dispatch Release manually only for an authorized unused version on the current main commit. Never reuse a published version even when package metadata still names it.

## Artifact verification

Use the versioned image digest in the GitHub release. Native build jobs attest their tested Docker image archives. The publishing job verifies those archives against the same source commit and release workflow, loads and rechecks them, and promotes the exact images without rebuilding. GitHub provenance covers the final image index, chart, SBOMs and Node build receipts. Verify image provenance with `gh attestation verify oci://ghcr.io/m1ngshum/alert-lab@sha256:<digest> --repo m1ngshum/alert-lab`. Download the release's chart archive and verify it with `gh attestation verify "alert-lab-$VERSION.tgz" --repo m1ngshum/alert-lab` using its numeric version. The release includes readable CycloneDX inventories and `node-build-amd64.json` / `node-build-arm64.json` with source pins, tested binary hashes and regression results. See SECURITY.md for the Node and bundled zlib maintenance scope.

The workflow uploads only to the reserved draft ID, checks the twelve assets by name, size and SHA-256 before publishing and reads them back with the release ID, notes and Git tag commit afterward. It checks the image index and both architecture tags against the pushed digests, pulls and compares the chart archive byte for byte, and verifies provenance for the index and all assets against the release workflow and main commit.

Checked 23 December 2026 against GitHub's [releases](https://docs.github.com/en/rest/releases/releases?apiVersion=2022-11-28), [asset digests](https://docs.github.com/en/rest/releases/assets?apiVersion=2022-11-28), [refs](https://docs.github.com/en/rest/git/refs), [Docker manifest inspection](https://docs.docker.com/reference/cli/docker/buildx/imagetools/inspect/) and [Helm OCI](https://helm.sh/docs/topics/registries/) references. Retain the [supported REST version](https://docs.github.com/en/rest/about-the-rest-api/api-versions) already used by the guard. Validate against the pinned Helm CLI as the registry guide flags Helm 4 documentation gaps.

## Failed release recovery

Before reserving a version, the publishing job requires a successful `CI` run triggered by a push to `main` for the release commit. The same attempt must contain successful `verify` and `codeql` jobs. If a partial CI rerun omits either job, rerun the full CI workflow before preparing a release.

The workflow verifies absence of a release, draft, Git tag, index, both architecture tags and chart before reserving a draft. The guard rechecks the main commit and Git tag absence immediately before and after reservation, before registry writes, before each asset upload and before publishing the draft. Each versioned registry push also requires an empty matching draft and an unused destination. Keep a single writer throughout promotion. A separate writer could still change a ref or registry tag between a check and a write. If readback fails, assume some or all artifacts may already be public. A rerun fails closed if any artifact or reservation exists. Do not delete the reservation and rerun after a partial publish: verify the existing digests and attestations, complete that same release manually, or choose a new version through a reviewed change. The workflow never intentionally overwrites a released version.

The publishing job waits at the `release` environment after both native image archives have been built, checked and attested. This repository configures that environment with the maintainer as required reviewer and protected branches only. Before approval, verify and inspect the artifacts from that exact run and obtain Astra's follow-up review, recording archive and Node binary hashes. The solo maintainer can approve their own manually invoked run; no external reviewer is required. The publishing job then independently verifies archive provenance and repeats image checks/scans before registry writes.

Native verification uploads are retained for 35 days to cover the 30-day environment approval window. Confirm both architectures' archives and evidence are available on the run before approval. The publishing job stops immediately after download if any required file is missing or empty. [GitHub Actions limits](https://docs.github.com/en/actions/reference/limits#existing-system-limits)
