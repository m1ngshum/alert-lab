# Alert Lab

From alert evidence to accountable follow-up: an interactive playground, deterministic replay tool and deployable **shadow-mode** service.

The service receives Alertmanager webhooks, reads explicitly configured Prometheus evidence, records recommendations and performs bounded rechecks. It never changes workloads, silences alerts, pages responders or calls a model. Keep your existing paging path active.

## Roadmap and documentation

See [ROADMAP.md](ROADMAP.md) for delivered features and the planned optional Jev/OpenRouter classifier. No decision model is connected today. [DOCUMENTATION.md](DOCUMENTATION.md) indexes the documentation and records its review boundaries.

## Playground and replay

Open the [public playground](https://alert-lab.m1ngshum.com), or serve `web/` with `python3 -m http.server 8771 --directory web`.

Choose one of five scenarios, edit evidence, inspect the decision and simulate rechecks. Import JSON to replay ordered evidence snapshots separately from the sliders. Export current evidence or download JSON/Markdown results. The public demo uses synthetic evidence and makes no connection to a deployed runtime. The authenticated local lab stays inside its isolated VM. Cloudflare manages the demo subdomain DNS.

With the Node version pinned in `.node-version`:

```sh
node bin/replay.mjs web/examples.json
node bin/replay.mjs web/examples.json --format markdown
```

Replay needs no dependencies. Format: `{"schemaVersion":1,"cases":[{"id":"example","steps":[{"evidence":{...},"expectedKind":"observe"}]}]}`. Use `web/examples.json` for complete valid evidence. Each step needs explicit `rechecks`; `expectedKind` is optional (`observe`, `review`, `security`, `page`, `resolved`). An omitted expectation is reported as unasserted. The policy and format have separate versions. Reports have no runtime timestamps.

Try the [paired HTTP 400 exercise](examples/http400/README.md) to compare one Prometheus alert with four replay follow-ups.

The CLI and playground reject repeated field names within any JSON object, even if the values match. Names are compared exactly after decoding JSON escapes, without Unicode normalization. Separate objects can reuse names.

The `expectedKind` assertion checks only the decision kind. Check the owner, deadline, reasons and any parallel security task separately. The report’s `policyVersion` identifies the evaluator running the replay. An episode export does not record the original evaluator version.

Limits: 1 MiB input, 1,000 total steps, unique case IDs. Exit codes: 0 success, 1 expectation mismatch, 2 input/usage error. Input is data, never executable code. Markdown reports escape imported strings.

## Alert Evidence Review plugin

The isolated [remote MCP service and plugin package](mcp/README.md) replay supplied sanitized evidence and compare recommendations under this project's narrow reference policy. They do not connect to the private Alert Lab service. Deployment and directory review status are recorded in [the review record](mcp/REVIEW.md); local validation does not establish a live or published plugin.

## Install the service

The [roadmap](ROADMAP.md) tracks source/release automation, monitoring, capacity, recovery and a host pilot. The public MCP Worker has a separate [operations runbook](mcp/OPERATIONS.md); SQLite/Helm instructions below apply only to the internal service.

The latest published OCI image is `ghcr.io/m1ngshum/alert-lab:0.1.4` (Linux amd64/arm64), and the latest published chart is `oci://ghcr.io/m1ngshum/charts/alert-lab`, version `0.1.4` (see [GitHub Releases](https://github.com/m1ngshum/alert-lab/releases); `0.1.7` is prepared on `main` and not yet published). Pin the image digest from the release for reproducible installations.

For the v0.1.4 install below, use the tagged [evidence configuration](https://github.com/m1ngshum/alert-lab/blob/v0.1.4/README.md#evidence-configuration), [backup](https://github.com/m1ngshum/alert-lab/blob/v0.1.4/OPERATIONS.md#backup), and [upgrade and rollback](https://github.com/m1ngshum/alert-lab/blob/v0.1.4/OPERATIONS.md#upgrade-rollback-and-uninstall) instructions. Before upgrading, resolve all firing episodes under the previous version, verify a pre-upgrade backup, and review the release’s per-architecture security reports.

The v0.1.4 backup command opens the final path on the PVC before copying. Wait for the command to succeed before exporting the file, since an interrupted backup can leave an incomplete file at that path. The [main runbook](OPERATIONS.md#backup) describes atomic publication of the completed on-volume backup.

Use a patched Helm 4 client. CI and the lab guest bootstrap pin [Helm 4.3.3](https://helm.sh/blog/security-release-v4.3.3-v3.22.2/) in [tools.lock.json](tools.lock.json). Check `helm version --short` on existing installations. Updating the checkout does not upgrade an installed client.

Helm does not revalidate cached charts after an upgrade. If you used an affected Helm 4 client, review the path from `helm env HELM_CONTENT_CACHE` and follow [Helm’s guidance on clearing the content cache](https://github.com/helm/helm/security/advisories/GHSA-7jrj-346p-74mh) before reusing it.

Save this example as `my-values.yaml`. Adjust the selector to match your shadow route and use the Prometheus URL and queries for that service. Helm reads the service settings from `config`. Supplying the [evidence JSON](#evidence-configuration) at the top level can silently leave the default `AlertLabSpike` selector and empty queries in place.

```yaml
credentials:
  existingSecret: alert-lab-auth
config:
  selector:
    alertname: Api400Spike
    service: example-api
  prometheus:
    url: http://prometheus.monitoring.svc:9090
    queries:
      cpu:
        query: 'example_api_cpu_percent{service="example-api"}'
        freshnessQuery: 'time() - timestamp(example_api_cpu_percent{service="example-api"})'
        maxAgeSeconds: 120
```

Render the chart before installation. In the `alert-lab-config` ConfigMap, check that the `config.json` entry under `data` contains the intended selector, Prometheus URL and query mappings. For this example, expect both selector labels and the `cpu` mapping with its freshness query.

```sh
helm template alert-lab oci://ghcr.io/m1ngshum/charts/alert-lab --version 0.1.4 -n alert-lab -f my-values.yaml
```

Review your kubeconfig and context before creating resources. Create a namespace and a Secret using a token file containing 32–512 random visible ASCII characters without spaces. Unpadded base64url is one suitable alphabet. Do not place tokens in Helm values or command-line literals.

```sh
kubectl create namespace alert-lab
kubectl -n alert-lab create secret generic alert-lab-auth --from-file=service-token=/private/path/service-token
helm install alert-lab oci://ghcr.io/m1ngshum/charts/alert-lab --version 0.1.4 -n alert-lab -f my-values.yaml
```

The chart installs one replica with Recreate updates, a retained 1 GiB PVC and a ClusterIP service. No ingress, Kubernetes API access or generated credentials. Existing PVCs and Prometheus credential Secrets are supported; see the [v0.1.4 chart values](https://github.com/m1ngshum/alert-lab/blob/v0.1.4/charts/alert-lab/values.yaml). Choose storage that supports [SQLite WAL](https://www.sqlite.org/wal.html#overview) and local filesystem locking. Avoid shared network filesystems such as NFS. Kubernetes 1.35+ and Helm 4 are the supported baseline; the integration test pins Kubernetes 1.37.

The [bounded shadow-route example](examples/alertmanager-shadow.yml) targets `alert-lab.alert-lab.svc:8080` for the Service and namespace created above. With standard Linux Pod DNS, an Alertmanager in `monitoring` can use this address across namespaces. The short name `alert-lab` looks up a Service in the sender’s own namespace. Use it only when both run in the same namespace. If you change the release name or namespace, update the destination to match and [verify DNS from the sender](https://kubernetes.io/docs/concepts/services-networking/dns-pod-service/#namespaces-of-services) before sending credentials or evidence.

Mount the bearer token at the example's `credentials_file` path. The sample uses plain HTTP. Protect bearer tokens in transit on both the webhook and authenticated Prometheus connections, for example with a TLS gateway and verified upstream certificates. Keep your existing primary receiver and grouping. Alert Lab must not become your sole notification receiver.

### Bound the shadow route independently

The receiver accepts at most 100 alerts per complete batch. `max_alerts: 0` disables Alertmanager's truncation; it does **not** split a large group into supported batches. A 101-member notification is rejected in full with HTTP 400. A positive `max_alerts` can truncate a group, which is also rejected. Do not use truncation to fit the receiver.

The example gives only the shadow child `group_by: ['...']`, disabling aggregation across distinct label sets. Each shadow notification contains one alert identity, including its resolution. Match the same service/alert labels as the deployment's evidence selector. Use a new wrapper root: the first child is the shadow route with `continue: true`; the second child is your **entire original root route**, including its receiver, grouping, timing and child tree unchanged. Keep existing receivers, inhibition and silence settings. Do not append a new catch-all inside the original tree: that can add primary notifications when an existing child uses `continue: true`. The separate original subtree preserves its own child matching and parent fallback. The file is an illustrative merge pattern, not a replacement for your production configuration.

This trades grouped shadow notifications for more requests: 101 distinct alert identities can produce 101 firing and 101 resolved shadow notifications, plus retries/repeats. Normal Alertmanager silences/inhibition and timing still apply. Each notification must still fit the 1 MiB body and field-validation limits; the service retains its 1,000-open-episode bound. This recipe prevents the group-count mismatch for supported inputs, not every possible delivery failure. Keep high-volume shadow selection narrow and monitor delivery errors and episode capacity.

Before reload, run `amtool check-config` and use `amtool config routes test` to compare receiver selection against the original file. The wrapper changes the primary routes' group keys because Alertmanager includes the matcher path in each key. Existing notification history uses the old keys. On reload or rollback, active alerts can notify again, and downstream receivers that track incidents by group key may split an existing incident or miss its resolution. Test the transition with your actual receiver type in staging. Before wrapping or rolling back, wait for affected primary alerts to resolve, their resolution notifications to be delivered, and any downstream incidents to close. If group-key continuity is required, keep the primary tree in place and feed a separate shadow Alertmanager from the same alert source. See the pinned [group-key implementation](https://github.com/prometheus/alertmanager/blob/v0.35.1/dispatch/route.go) and [notification history lookup](https://github.com/prometheus/alertmanager/blob/v0.35.1/notify/dedup_stage.go).

Before relying on shadow delivery, send one fresh synthetic firing alert with the configured labels through the route in staging. HTTP 202 can include ignored alerts. For a first delivery containing just that new alert, expect `accepted: 1` and `ignored: 0` if you can inspect the webhook response. Use the [authenticated API](#episodes-and-api) to follow all pages of `GET /v1/episodes`, then confirm the normalized `starts_at`, stored labels and `source_status` in `GET /v1/episodes/{id}`. Send the matching resolution and verify that the same episode changes from `firing` to `resolved`. Check primary delivery independently. For multiple alerts, compare the fingerprints and start times in the synthetic webhook deliveries with the sender’s expected set. The episode API exposes the derived ID and start time, so retain the synthetic identities for reconciliation.

The pinned-sender regression uses 101 selected identities plus an unrelated primary-only alert. It checks distinct fingerprints, primary grouping, final source states and a 503 retry. Run it from the repository root with the [pinned Node](.node-version) and [npm](package.json) versions.

```sh
npm ci
python3 scripts/install-tools.py alertmanager amtool
ALERT_LAB_AM_DIR="$PWD/.tools" node --test test/alertmanager-route.test.mjs
```

The test uses loopback, temporary synthetic credentials/storage and a standalone Alertmanager process; it does not access Docker or kubeconfig. The repository pins Alertmanager v0.35.1 and archive checksums. Root `npm test` skips the real-sender test unless `ALERT_LAB_AM_DIR` is set; hosted CI explicitly installs and runs it. See upstream [routing](https://prometheus.io/docs/alerting/latest/configuration/#route) and [webhook configuration](https://prometheus.io/docs/alerting/latest/configuration/#webhook_config) (checked 12 December 2026).

Watch Alertmanager notification failures and its logs; an HTTP 400/413 is a terminal notification failure, not a retryable queue. Invalid or truncated batches write nothing, but earlier smaller snapshots may already have stored some episodes; a partial list is not proof of complete delivery. Storage/capacity failures return 503 for sender retry. On unsupported grouping or payload errors, fix and validate the shadow route before reloading, then reconcile missed fingerprint/start-time identities and source status against the authoritative source. Reload alone does not restore a dropped delivery. Arrange replay of known complete source events through the authenticated webhook under operator control; do not invent resolutions or treat a missing episode as healthy. If a missed resolution cannot be reconstructed, keep the incomplete history explicit. Existing paging remains the operational path throughout recovery.

## Evidence configuration

The JSON below is the service configuration. For Helm, put its contents under `config` in [the installation values](#install-the-service).

One deployment has one exact-match alert-label selector and one fixed Prometheus base URL. Each mapping needs `query`, `freshnessQuery` and `maxAgeSeconds` (1–3600). Queries never come from alerts and cannot interpolate labels. Scope every query to the same service/traffic window represented by the configured selector; deploy separately for other services.

```json
{
  "selector": {"alertname":"Api400Spike","service":"example-api"},
  "prometheus": {
    "url":"http://prometheus.monitoring.svc:9090",
    "queries": {
      "cpu": {
        "query":"example_api_cpu_percent{service=\"example-api\"}",
        "freshnessQuery":"time() - timestamp(example_api_cpu_percent{service=\"example-api\"})",
        "maxAgeSeconds":120
      }
    }
  }
}
```

Query results must contain one finite scalar or one instant-vector float sample with a decimal value. Histograms and responses with warnings or info annotations are rejected. `freshnessQuery` returns **source data age in seconds**. Account for original samples when using aggregations/recording rules; their evaluation timestamp alone does not establish freshness. Negative age, old data, ambiguity, failure or missing mappings remain unknown and require review. Requests have individual timeouts, a total collection budget and response-size limits; redirects are rejected and TLS validation stays enabled.

If a proxy sits in front of Prometheus, allow the request method your version uses for `/api/v1/query` under the configured base URL. The published v0.1.4 collector uses `GET` with the expression in the `query` URL parameter. The collector on `main` uses form-encoded `POST` with the expression in the request body to avoid URL length limits.

Numeric fields: `rate`, `success`, `cpu`, `memory` are percentages (0–100); `latency` is p95 milliseconds (0–10,000). Boolean fields: `logs`, `samples`, `metrics`, `journeys` accept 0/1. Categorical fields require an explicit `values` map, such as `{"0":"unknown","1":"suspicious","2":"confirmed"}` for `security`. Supported categories are visible in the playground. `consistency` is `consistent` or `conflicting`. The service supplies the recheck count and policy-only classifier gate internally; no inference occurs.

Do not configure constant healthy evidence in real deployments. An available metric cannot establish that rejection samples were inspected or that security evidence is clear. Those fields require actual instrumented evidence; omit them when unavailable. The example above intentionally cannot reach automatic observation by itself. All policy thresholds are illustrative and require service-specific evaluation before operational use.

## Episodes and API

`POST /v1/webhooks/alertmanager` accepts complete v4 batches of 1–100 alerts, up to 1 MiB. Accepted state and pending work are committed before HTTP 202. Invalid/truncated batches fail validation; storage failure or capacity exhaustion returns 503 so Alertmanager can retry.

[Alertmanager v0.35.1](https://github.com/prometheus/alertmanager/blob/v0.35.1/notify/webhook/webhook.go) sends `"truncatedAlerts": 0` for a complete batch. On `main`, an explicit `null`, nonnumeric or nonzero count returns HTTP 400 without storing any alerts. The receiver still accepts an omitted count for compatibility.

All `/v1/` endpoints require `Authorization: Bearer <token>`:

| Endpoint | Result |
|---|---|
| `GET /v1/episodes?cursor=0&limit=50` | Sequence-based pagination, maximum 100 |
| `GET /v1/episodes/{id}` | Source lifecycle, normalized evidence and decisions |
| `GET /v1/episodes/{id}/replay` | Recorded evidence and expected decision kinds, or HTTP 409 if no decisions exist |

`GET /healthz` and `/readyz` return status only. Readiness checks writable database storage. Detailed API responses may contain operational evidence: keep this service internal and use TLS termination when crossing a trust boundary. It is single-tenant; the bearer token grants ingestion and reading.

Episodes are identified by fingerprint plus normalized start time from a single trusted Alertmanager source. Retries do not duplicate episodes or reset deadlines. Observation rechecks after five minutes; two persistent rechecks end observation and recommend review. Other outcomes await a new source episode. Due work resumes after restart; stale in-flight work cannot overwrite source resolution.

Start times must include a UTC designator or numeric offset and may contain up to nine fractional digits. Equivalent UTC instants deduplicate. Existing millisecond episode IDs, links, and replay remain valid. If a finer-precision delivery overlaps an older row with the same fingerprint and millisecond, the receiver returns HTTP 409 and commits none of that batch. Drain all firing episodes before the schema-3 upgrade. See the [upgrade and rollback procedure](OPERATIONS.md#upgrade-rollback-and-uninstall) and [legacy timestamp reconciliation](OPERATIONS.md#legacy-timestamp-conflicts).

Resolved source events cancel rechecks and are retained independently of policy conclusions. They do not prove health. Completed source-resolved episodes are deleted after seven days. Unresolved episodes are retained, with a limit of 1,000 open episodes and backpressure at capacity. Only allowlisted labels (`alertname`, `service`, `namespace`, `severity`), normalized evidence and decisions are stored. Raw annotations/logs/credentials are omitted.

## Local Kubernetes verification

The kind installer supports Linux amd64 and arm64, and macOS arm64. Start Docker and put the [pinned Node version](.node-version), Python 3, kubectl and a patched Helm 4 client on `PATH`. Install kind in a separate directory so an older Helm in `.tools` does not take precedence.

```sh
helm version --short
ALERT_LAB_TOOLS="$PWD/.tools/verify" python3 scripts/install-tools.py kind
PATH="$PWD/.tools/verify:$PATH" node scripts/chart-check.mjs
docker build -t alert-lab:local .
PATH="$PWD/.tools/verify:$PATH" python3 scripts/kind-test.py
```

The test creates and deletes its own kind cluster and kubeconfig. Real Prometheus/Alertmanager use explicitly synthetic constant-vector evidence. It verifies webhook delivery, evidence collection, bounded follow-up, restart recovery and Helm upgrade persistence. Only its disposable test database clock is advanced to avoid a ten-minute wait; production intervals remain five minutes. Images are pinned in `examples/images.lock.json`.

For persistent manual dogfooding with real recheck intervals, see [the isolated full-VM lab](examples/dogfood/README.md).

## Development and release

Use the pinned current Node/npm versions in `tools.lock.json` and `package.json`, then `npm ci` and `npm test`. CI verifies tests, chart assertions, secret/dependency/image scans, real kind integration and CodeQL. Public-release workflow is manually invoked on protected `main`; it checks successful verification for that exact commit, publishes versioned multi-architecture images/OCI chart and attaches provenance and SBOMs.

The container builds a checksum-pinned Node source release and tests its bundled zlib directly. The source pin, binary digest and regression results are included in each image and release. Both architectures build and test natively. The first source build takes longer than pulling the upstream binary, and later builds reuse compilation layers. See [SECURITY.md](SECURITY.md) for the fix and maintenance scope.

No runtime credentials or evidence enter the public playground. Reporting reduced paging, incident accuracy or production readiness requires historical evaluation and shadow-operation evidence that this project does not yet have.

## Contact

For general enquiries, contact [hello@m1ngshum.com](mailto:hello@m1ngshum.com).
