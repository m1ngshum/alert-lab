# Alert Evidence Review operations

This runbook covers only the public stateless Cloudflare Worker. It has no SQLite database, Helm release, ingestion token or Prometheus connector. The internal service has a separate [runbook](../OPERATIONS.md).

## Current operating boundary

Production: `https://alert-evidence.m1ngshum.com/mcp`. Staging: `https://alert-evidence-staging.m1ngshum.com/mcp`. The plugin is version 0.1.0; directory submission is on owner hold. Last recorded functional/portal evidence is from 13–14 November 2026, not a current health guarantee.

Application limits are 1 MiB per request, 100 combined steps per call and 512 KiB per response. The native limiter is configured for 30 requests per 60 seconds per client IP, approximately and separately per Cloudflare location. Shared proxy IPs can cause users to share that allowance. It is neither authentication nor a global quota/spending cap. Rejected requests can still consume platform requests.

The last recorded billing check showed Workers Free. No paid upgrade is authorized. Recheck entitlement and account-wide usage before capacity decisions. Platform runtime limits and shared quotas can cause failure even within application limits.

## Before a release

### Build and retain the candidate

1. Select the authorized full source commit in a dedicated clean checkout. Use the Node and npm versions in the root `tools.lock.json` (26.15.0 and 12.2.3 at writing) and verify `mcp/package.json` names `alert-evidence-review` before running npm. Run the root Node and Python tests in [CONTRIBUTING.md](../CONTRIBUTING.md#validate-the-surface-you-change). From `mcp/`, use `umask 077` and set `npm_config_cache` to a private cache path. Prime it with `npm ci --ignore-scripts --no-audit --no-fund --include=dev` before running `npm test`. Use that same cache for release capture. Record applicable hosted CI and local checks separately.
2. Obtain the approved production proof and staging walkthrough from operator custody. Record each SHA256 from the approved inventory independently of the supplied file. Confirm the proof is current for the production domain. Check recording playback, provenance and whether the walkthrough still represents the candidate and package review cases. If a recording was made from an earlier source, record the reviewed source and approval to reuse it, or stop until a current asset is available. File hashes establish identity. The operator verifies the contents and applicability.
3. Build once, with the same npm cache and the asset paths outside the release bundle. The helper reinstalls the locked dependencies from cache, builds the Worker and packages the plugin. A cache miss stops the build. Use a unique name per attempt and avoid running other build or package commands in this checkout during capture.

   ```sh
   umask 077
   python3 scripts/release.py build "$RELEASE" --commit "$COMMIT" \
     --recording "$RECORDING" --recording-sha256 "$APPROVED_RECORDING_SHA" \
     --proof "$PROOF" --proof-sha256 "$APPROVED_PROOF_SHA"
   ```

4. Retain `results/$RELEASE/` with its four files (`worker.js`, `build.json`, `package-lock.json`, `plugin.zip`). The ZIP retains the built plugin bytes under a fixed local filename. Move the separate `results/$RELEASE.receipt.json` into protected release records and pin the printed receipt SHA256 and commit in the independently maintained approval record. Keep the approved assets in their existing custody. Restrict access to the bundle, receipt, npm cache and operator evidence. Discard an incomplete attempt without a trusted receipt. After an interrupted build, confirm the process has exited before clearing its `results/.release-build/` lock. Never refresh hashes from replacement files to make verification pass.

### Run the retained Worker locally

Before staging, verify the sealed bundle against the trusted receipt and approved staging asset. In a shell with `set -eu` and `umask 077`, run from `mcp/` with a new run directory and receipt name.

```sh
RUN_DIR="results/$LOCAL_RUN"
mkdir "$RUN_DIR"
python3 scripts/release.py verify staging "$BUNDLE" "$TRUSTED_RECEIPT" \
  --commit "$COMMIT" --receipt-sha256 "$APPROVED_RECEIPT_SHA" --asset "$RECORDING" \
  > "$RUN_DIR/verified.json"
cp test/retained-workerd.capnp "$RUN_DIR/"
cp "$BUNDLE/worker.js" "$RUN_DIR/worker.js"
cmp "$BUNDLE/worker.js" "$RUN_DIR/worker.js"
chmod 400 "$RUN_DIR/worker.js"
./node_modules/.bin/workerd serve "$RUN_DIR/retained-workerd.capnp"
```

In a second shell from `mcp/`, with the same pinned tools and run directory:

```sh
umask 077
SOURCE_REVISION="$(jq -er .sourceRevision "$RUN_DIR/verified.json")"
POLICY_VERSION="$(jq -er .policyVersion "$RUN_DIR/verified.json")"
npm run smoke -- http://127.0.0.1:8788/mcp "$SOURCE_REVISION" "$POLICY_VERSION" "$LOCAL_RUN-smoke"
```

Require a successful exit and `passed: true` with seven passing checks in the new private `results/$LOCAL_RUN-smoke.json`. Stop workerd when finished. The test harness listens on loopback, uses the unchanged Worker module and denies Worker egress. It replaces the provider limiter with a local stub. Cloudflare's actual bindings, routing and assets need their own checks after staging.

### Stage the sealed Worker

1. Obtain explicit staging authorization for the exact receipt and account. Require the root, MCP and retained-byte workerd checks above. Inspect actual Workers Free entitlement, script settings, custom domains, direct provider ingress and the scoped BIC exception. Identify the current known-good staging and production deployment/version IDs, their expected source revisions and hashes/MIME of required assets. Confirm rollback versions are selectable and preserve rollback bundles and receipts where available. Stop if rollback or target configuration cannot be established.
2. Verify the **retained** bundle with the independently pinned receipt and the staging recording immediately before upload. Keep the verified inputs read-only from verification through upload.

   ```sh
   python3 scripts/release.py verify staging "$BUNDLE" "$TRUSTED_RECEIPT" \
     --commit "$COMMIT" --receipt-sha256 "$APPROVED_RECEIPT_SHA" --asset "$RECORDING"
   ```

3. Use Cloudflare's direct asset upload and version APIs manually through the approved operator client. The following values are from [cloudflare.config.ts](cloudflare.config.ts) and the receipt.

   | Target | Worker | `ALLOWED_HOSTS` | Limiter namespace | Required asset |
   | --- | --- | --- | --- | --- |
   | Staging | `alert-evidence-review-staging` | `alert-evidence-staging.m1ngshum.com` | `2026111301` | `/reviewer-walkthrough.mp4` (`video/mp4`) |
   | Production | `alert-evidence-review` | `alert-evidence.m1ngshum.com` | `2026111302` | `/.well-known/openai-apps-challenge` (`text/plain`) |

   - POST the complete target manifest to `/accounts/{account_id}/workers/scripts/{script_name}/assets-upload-session` with a JSON body of the form `{"manifest": {"/path/from-receipt": {"hash": "PROVIDER_KEY", "size": 123}}}`. Replace `123` with the verified raw byte count and use a leading slash in the path. Cloudflare accepts even-length hexadecimal hashes up to 32 characters. This workflow uses the first 32 hexadecimal characters of the approved asset SHA256 for the provider key and the full SHA256 for release verification. Stop if the target requires extra paths and reconcile the approved manifest before continuing.
   - For a response with `result.buckets: [[PROVIDER_KEY]]`, feed the upload JWT from `result.jwt` to `python3 scripts/upload-asset.py --account ACCOUNT --file VERIFIED_ASSET --hash PROVIDER_KEY --content-type MIME` over stdin. The helper returns JSON with a `completion` field. Pass that field directly to the version client as `assets.jwt`. When `result.buckets` is `[]`, use the manifest response's `result.jwt` as `assets.jwt` and skip the file upload. The upload token and the completion token each have a one-hour validity window. Stop for unexpected buckets, errors or expired tokens. Keep authorizations and JWTs in memory and out of arguments, logs, files and receipts.
   - Create a version without changing traffic. POST multipart to `/accounts/{account_id}/workers/scripts/{script_name}/versions` with a `worker.js` part of type `application/javascript+module` containing the verified bytes, plus the JSON `metadata` part below. Replace placeholders with the values for the selected Worker. This routing serves only manifest matches as assets and sends other paths, including `/mcp`, to the Worker. Omit `keep_assets`, custom limits and any additional bindings.

     ```json
     {
       "main_module": "worker.js",
       "compatibility_date": "2026-11-13",
       "compatibility_flags": [],
       "bindings": [
         {"name": "ALLOWED_HOSTS", "type": "plain_text", "text": "TARGET_HOST"},
         {"name": "RATE_LIMITER", "type": "ratelimit", "namespace_id": "TARGET_NAMESPACE", "simple": {"limit": 30, "period": 60}}
       ],
       "assets": {
         "jwt": "IN_MEMORY_COMPLETION_TOKEN",
         "config": {"run_worker_first": false, "html_handling": "none", "not_found_handling": "none"}
       }
     }
     ```

   - Read back the returned version ID and its versioned code metadata, bindings and compatibility settings before changing traffic. Retain the upload's module SHA256, asset identity and redacted metadata against that version ID. Check script-level observability separately, including disabled logs, invocation logs, persistence and traces. Read back routing separately and confirm `workers.dev` is disabled and only the approved custom hostname fronts each Worker. In the zone, confirm the existing BIC configuration rule still exempts only the two named hosts and the global control remains enabled. Retain these settings and stop on drift. Version creation and rollback do not reconcile script-level, domain or zone settings.
   - After verifying the version and settings, deploy the explicit version at 100% through the dashboard or deployment API and record the deployment ID. On ambiguous upload or deployment results, read back current versions and traffic before retrying. [Direct asset upload](https://developers.cloudflare.com/workers/static-assets/direct-upload/) · [Version upload API](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/versions/methods/create/) · [Asset routing](https://developers.cloudflare.com/workers/static-assets/routing/) · [Script settings](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/settings/methods/get/) · [Custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) · [BIC](https://developers.cloudflare.com/waf/tools/browser-integrity-check/) · [Deployment management](https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/)

4. After propagation, perform the checks below on staging. Keep the exact candidate, checks and rollback plan ready for Astra review before production.

### Verify the active version

- In Cloudflare, read back the active deployment for the intended Worker and confirm the expected version has 100% of traffic. Record the deployment/version IDs, reviewed settings and timestamp. Use the verified multipart module hash and resulting provider version ID to bind the upload to the release receipt. The provider ID and public source string alone do not establish a byte checksum.
- Fetch HTTPS `/health` and `/policy` on the intended custom hostname without following redirects. Require HTTP 200, healthy status on `/health` and an exact match for the receipt's `sourceRevision` on both. Require the trusted receipt's `policyVersion` on `/policy`.
- Use `umask 077` and run `npm run smoke -- "$ORIGIN/mcp" "$SOURCE_REVISION" "$POLICY_VERSION" "$SMOKE_RUN"` from the candidate checkout. Take both expected identities from the verified receipt output for the target and use a fresh name on every attempt. Require successful exit and a new `results/$SMOKE_RUN.json` with `passed: true`, five positive cases and two SDK schema rejections. The smoke command verifies identities in the policy resource and every positive result. Endpoint-only invocations are for diagnostics. Failed runs and any evidence from other attempts block this gate. Exercise the host-only operational-action refusal separately when validating the plugin host.
- Fetch the table's asset over HTTPS without following redirects. Require HTTP 200, the expected MIME (a charset parameter on plain text is fine), and the exact raw byte length and full SHA256 in the receipt. On staging confirm playback and match the packaged plugin's recording URL. In production confirm the domain-proof path and confirm the staging recording referenced by the package remains intact. Compare the ZIP SHA256 to the trusted receipt before any package handoff. Keep only the result and digest in the evidence record.

### Approve and promote the same bundle

1. Stop after staging. Obtain exact-candidate Astra review of the commit, trusted receipt SHA256, Worker and plugin hashes, both asset identities, staging version and verification evidence, production settings and rollback candidate. Resolve findings and repeat the affected gates for any changed input. Obtain separate explicit production authorization tied to the reviewed receipt and target before creating a production version or changing traffic.
2. Confirm the reviewed staging version and recording are still active. Run the following verification and repeat the direct upload and version/deployment procedure above with the production row. Use the same `worker.js`, build metadata and plugin ZIP from staging. Production receives its own static asset and target bindings.

   ```sh
   python3 scripts/release.py verify production "$BUNDLE" "$TRUSTED_RECEIPT" \
     --commit "$COMMIT" --receipt-sha256 "$APPROVED_RECEIPT_SHA" --asset "$PROOF"
   ```

3. Repeat all active-version, identity, SDK, asset and package checks after production propagation. A mismatch stops further activity and triggers recovery assessment. Refresh portal checks only with authorization when their inputs change. The directory submission hold and terms/privacy gates still apply.
4. Retain the commit, receipt SHA256, artifact hashes, provider IDs, private checks, reviews, approvals and rollback reference together in the operator records. Record upload, activation and verification outcomes independently.

Provider interfaces checked on 19 December 2026 using Cloudflare's direct upload, version, deployment and rollback documentation. The local helper uses the existing pinned npm and Node and opens no provider connections.

## Private operational monitoring (disabled by default)

`/health` checks reachability and `sourceRevision` only; it does not exercise MCP initialization, discovery, resource reads or tool validation, and cannot replace a full MCP synthetic check. `scripts/monitor.mjs` (`npm run monitor`) provides a stateless, disabled-by-default one-shot synthetic monitor and an offline failure-notification rehearsal using the pinned `@modelcontextprotocol/client` SDK and the synthetic cases in `review/cases.mjs` (`runSmoke`). No recurring schedule, external notification sender or Worker `observability` setting is enabled in this repository.

### Operator flow and local rehearsal

1. **Offline failure-notification rehearsal (no network calls):** verify sanitized alert formatting, threshold handling and sink-failure exit escalation against the in-memory fake sink before any live check:

   ```sh
   npm run --silent monitor -- --rehearse-failure timeout
   npm run --silent monitor -- --rehearse-failure rate_limited
   npm run --silent monitor -- --rehearse-failure identity_mismatch
   npm run --silent monitor -- --rehearse-failure sink_failure
   ```

2. **One-shot probe against loopback `workerd` or an authorized target:** probes stay disabled unless `ALERT_LAB_MONITOR_ENABLED=1` is set in the environment. Targets are restricted to the fixed names `local` (`http://127.0.0.1:<port>/mcp`, default port `8788`), `staging` (`https://alert-evidence-staging.m1ngshum.com/mcp`) and `production` (`https://alert-evidence.m1ngshum.com/mcp`); arbitrary URLs, redirects, off-endpoint fetches and SDK transport retries (`maxRetries: 0`) are refused. Supply `--source-revision` and `--policy-version` from the active trusted receipt to enforce deployment identity across `alert-lab://policy/current` and all five positive tool results:

   ```sh
   ALERT_LAB_MONITOR_ENABLED=1 npm run --silent monitor -- \
     --target local \
     --source-revision "$SOURCE_REVISION" \
     --policy-version "$POLICY_VERSION"
   ```

   To rehearse alert generation against a local `workerd` failure without external sending, pass `--rehearse-sink` (accepted only with `--target local`), `--prior-failures` (`0`–`100`) and `--failure-threshold`. The CLI defaults to `--target local`, persists no cross-run state, includes no remote or production alert sender, and emits only a single `mcp_synthetic_status` JSON line.

3. **Deterministic thresholds, exit status and non-retention:**
   - **Completeness:** enforces the exact 13-request wire sequence—`initialize` (`200`), one `notifications/initialized` (`202`), one completed stateless `GET /mcp` (`405`), single-page `tools/list` (`compare_replays`, `replay_evidence`) and `resources/list` without `nextCursor` pagination (`200`), `resources/read` (`alert-lab://policy/current`, `200`) and all `7` SDK tool checks (`5` positive replays/comparisons + `2` schema rejections, `200`), plus exact `sourceRevision` and `policyVersion` matches when supplied.
   - **Timing:** awaits the SDK background `GET /mcp` probe within the same overall deadline, fails with `latency_exceeded` when total duration exceeds `--max-latency-ms` (default `5000` ms) and aborts in-flight requests at `--timeout-ms` (default `10000` ms, bounded `50`–`30000` ms) with `timeout`, closing the client and transport in `finally`.
   - **Alert gating and failure ceiling:** integrity and contract failures (`identity_mismatch`, `contract_mismatch`, `redirect_blocked`) use an immediate threshold of `1` (`critical`). Availability and performance failures (`timeout`, `latency_exceeded`, `rate_limited`, `http_error`, `transport_error`) default to `--failure-threshold 2` consecutive failed windows (`high`) to suppress single-window edge jitter. Accepted `priorFailures` and emitted `consecutiveFailures` share a ceiling of `100`, saturating at `100` on sustained outages so carried counts never wrap or become invalid next-run inputs.
   - **Exit codes:** `0` (`ok`), `1` (`failed` probe or threshold breach), `2` (`disabled` by default or `invalid_config`), `3` (`alertStatus: "failed"` unless an attached `alertSink` resolves within `sinkTimeoutMs` to an object with `ok === true`).
   - **Zero evidence persistence or raw-error emission:** `scripts/monitor.mjs` performs no filesystem writes, prevents SDK diagnostic console output in imported `runMonitor` calls via strict capability and legacy single-page client options without patching global `console` (while muting process console streams in the standalone CLI), and validates output records (`mcp_synthetic_status` and `mcp_synthetic_alert`) against fixed field and enum allowlists. Request/response bodies, synthetic evidence payloads, raw exceptions, revision SHAs, Ray/deployment/session IDs, credentials, arbitrary labels and full URLs are never logged or emitted.
   - **Approved-use limits:** run only the built-in synthetic fixtures from `review/cases.mjs`; never submit real incident evidence, customer data, credentials or raw logs. Use `--target local` (`127.0.0.1`) for local verification and probe `staging` or `production` only under explicit owner authorization—never for load generation, capacity/stress testing (scoped separately for staging only, never production availability) or sub-minute retry loops. Do not enable Worker body/header logging, automatic paging, alert suppression or automatic remediation.

### Minimal aggregate metrics and actionable thresholds

Keep `observability` disabled (`enabled: false`, `logs.enabled: false`, `invocationLogs: false`, `persist: false`, `traces.enabled: false` in [cloudflare.config.ts](cloudflare.config.ts)) and combine one-shot synthetic checks with Cloudflare's built-in aggregate dashboard and GraphQL metrics (no request or response bodies stored). Distinguish dashboard panels from GraphQL API fields and convert units explicitly:

| Signal | Aggregate source (bodies disabled) | Actionable threshold |
| --- | --- | --- |
| Traffic | Dashboard Workers **Metrics** (`Invocations`, `Responses by status code`), Zone **Workers Analytics**, GraphQL `workersInvocationsAdaptive` (`sum.requests`), GraphQL `httpRequestsAdaptiveGroups` (`count`) | Unexpected sustained drop to `0` during active synthetic schedules, or unplanned surge toward daily Free quota. |
| Errors | Synthetic `status: "failed"`, dashboard Workers **Metrics** (`Error rate`, `Errors by outcome`: `Uncaught exception`, `Exceeded CPU limit`, `Exceeded memory limit`, `Internal error`, plus HTTP `5xx` rate), GraphQL `workersInvocationsAdaptive` (`sum.errors`), GraphQL `httpRequestsAdaptiveGroups` (`edgeResponseStatus >= 500`, `requestSource: "eyeball"`) | Immediate (`1` run) on `identity_mismatch`, `contract_mismatch` or `redirect_blocked`; `2` consecutive failed synthetic windows; any `sum.errors > 0` or dashboard `Uncaught exception` / `Exceeded CPU limit` / `Exceeded memory limit` / `Internal error`; or HTTP `5xx` rate `>= 1%` (with `>= 5` errors in `15` min). |
| CPU and memory | Dashboard Workers **Metrics** (`CPU time` P50/P90/P99 in `ms`, `Memory usage` percentiles), GraphQL `workersInvocationsAdaptive` (`quantiles.cpuTimeP50`, `quantiles.cpuTimeP99` in **microseconds (`µs`)** — divide by `1000` to convert to `ms`) | Warn at `cpuTimeP99 >= 7 ms` (**`7,000 µs` in GraphQL**, `70%` of the `10 ms` / `10,000 µs` Free per-invocation cap); critical at `>= 9 ms` (**`9,000 µs`**) or any Error `1102` / `Exceeded CPU limit`. On dashboard **Memory usage**, warn at `P99 >= 96 MiB` (`75%` of the `128 MB` isolate limit). |
| Latency | Synthetic `elapsedMs` (primary), dashboard Workers **Metrics** `Wall time` (P50/P90/P99 in `ms`, where available), and `Request duration` (`Request duration P99` / added panel, subject to account and panel availability) | Synthetic `elapsedMs > 5000 ms` (`latency_exceeded`) or `>= 10000 ms` (`timeout`); dashboard `Wall time P99` (or `Request duration P99` where available) `>= 1000 ms` over `15` min. |
| Quota (Workers Free) | Account-wide Worker request count vs `100,000` requests/day cap (`00:00 UTC` reset; exhaustion returns Cloudflare Error `1027`) | Warn at `>= 50,000` account Worker requests/day (`50%`); critical / abuse triage at `>= 80,000` requests/day (`80%`) or any Error `1027`. Static assets with `run_worker_first: false` are free and unlimited. |
| `429` rate limits | Synthetic `failureCode: "rate_limited"` (`httpStatus: 429`), dashboard Workers **Metrics** (`Responses by status code` filtered to `httpResponseStatus = 429`), GraphQL `httpRequestsAdaptiveGroups` (`edgeResponseStatus: 429`, `requestSource: "eyeball"`) | Any `429` on the serialized synthetic runner (schedule overlap or shared-NAT contention), or `429` responses `>= 10%` of `/mcp` requests (with `>= 30` in `15` min). |

### Incident ownership and response

- **Incident owner:** `m1ngshum` owns alert review, triage, rollback decisions and emergency-stop actions. No automated paging rotation, alert silencing or automatic remediation is used.
- **Immediate integrity alerts (`critical`, `1` failed run — `identity_mismatch`, `contract_mismatch`, `redirect_blocked`):** halt any pending promotion, read back the active Cloudflare deployment/version, bindings, custom-domain routing and two-host BIC rule, and compare against the pinned release receipt. Roll back to the last known-good Worker version or disable the custom-domain route if integrity cannot be confirmed.
- **Sustained availability/latency/quota alerts (`high`, `2` consecutive failed scheduled runs separated by `>= 60 s`, or `exitCode = 3` alert-sink failure):** check Cloudflare service status, account daily request usage (Error `1027`), CPU limit errors (Error `1102`), recent deployments and shared runner IP contention. Never enable body or header logging on live traffic to debug an incident; reproduce locally against `workerd` with synthetic inputs. If the notification sink fails (`exitCode = 3`), treat monitoring visibility as degraded and restore delivery before relying on scheduled checks.

### Quota and rate-limit cost

- **Exact MCP request count per run:** one complete synthetic run issues **`13` HTTP requests to `/mcp`** (`POST initialize` → `200`, `POST notifications/initialized` → `202`, SDK background `GET /mcp` SSE probe → `405`, `POST tools/list` → `200`, `POST resources/list` → `200`, `POST resources/read` → `200`, and `7` `POST tools/call` requests → `200` for the five positive cases and two schema rejections).
- **Per-IP rate-limit budget (`30` requests / `60` seconds per Cloudflare location):** `src/worker.js` evaluates `env.RATE_LIMITER.limit(...)` on `/mcp` before rejecting non-`POST` methods, so all `13` requests consume limiter tokens (`13 / 30` = **`43.3%`** of one client IP's 60-second allowance in that location). Two runs within 60 seconds consume `26 / 30` (`86.7%`), and three runs (`39 / 30`) self-induce HTTP `429`. Keep `maxRetries: 0`, serialize scheduled runs and wait at least **60 seconds** before any confirmation probe on the same target. Staging (`2026111301`) and production (`2026111302`) use separate limiter namespaces, but runners sharing a pooled NAT egress IP can still contend with concurrent callers.
- **Daily Workers Free quota (`100,000` account-wide Worker requests/day):** running the recommended `15`-minute `production` schedule (`96` runs/day × `13` requests) consumes **`1,248` requests/day (`1.25%` of Free quota)**, leaving `98,752` requests/day (`98.75%`) for user traffic and other account Workers. Manual on-demand `staging` checks around releases add `13` requests per invocation.

### Limitations and missing data

- **No dedicated dashboard counter for `ratelimit` bindings:** Cloudflare does not expose `RATE_LIMITER` binding counters in the dashboard, and its counts are approximate per location. Without enabling Workers Logs or adding a custom Analytics Engine binding, per-key and per-location limiter state is unavailable; only aggregate HTTP `429` status counts (which are adaptively sampled and combine Worker limiter `429`s with any edge/WAF `429`s) are observable.
- **API schema vs dashboard field availability:** the official GraphQL Workers tutorial documents `sum { requests errors subrequests }`, `quantiles { cpuTimeP50 cpuTimeP99 }` (in microseconds) and `dimensions { datetime scriptName status }` on `workersInvocationsAdaptive`. Do not assume dashboard-only panels (`Request duration P99`, `Wall time P99`, `Memory usage`, `Responses by status code` or specific `Errors by outcome` labels) appear as unverified `workersInvocationsAdaptive` GraphQL fields without introspecting the live account schema first; likewise discover SQL API tables dynamically through `/client/v4/analytics/sql/introspection`.
- **Sampling and aggregation delay:** `workersInvocationsAdaptive`, `httpRequestsAdaptiveGroups` and SQL API `events.*` datasets use adaptive sampling (unsampled individual events cannot be reconstructed), and short-window dashboard charts can lag by several minutes.
- **Pre-Worker edge rejections:** requests blocked before Worker execution (WAF, DDoS, BIC Error `1010` on rule drift, or post-quota Error `1027`) do not record normal Worker execution metrics; external synthetic runs and zone HTTP status metrics are required to detect them.
- **Free-plan platform constraints:** Workers Free enforces static caps (`100,000` requests/day, `10 ms` CPU/invocation) rather than usage-based billing spend alerts. Workers Trace Events Logpush requires Workers Paid, PagerDuty alert destinations require a Business or higher zone, and SQL API Monitor dataset availability depends on account/zone entitlements.
- **Scope of synthetic checks:** SDK probes validate anonymous stateless HTTP MCP protocol, policy identity and deterministic replay/comparison behavior on synthetic fixtures; they do not validate native ChatGPT/Codex host UI rendering, host-only operational-action refusal or universal client-network reachability.

### Recommended private destination and cadence (for owner decision only)

No recurring job, webhook or live destination is implemented here. Because the bare CLI defaults to `--target local`, persists no state and has no remote sender, the single recommended candidate below uses a small separately approved owner-only private wrapper awaiting explicit approval by `m1ngshum`, private secret custody outside source control, and one separate controlled live failure-delivery proof before activation:

- **Recommended private wrapper and destination:** in one serialized scheduled workflow in an owner-only private GitHub repository (never public `alert-lab` Actions where run logs and failure status are public), import `runMonitor` from `scripts/monitor.mjs` and call it with `enabled: true`, `target: "production"`, `expected: { sourceRevision, policyVersion }` pinned from the active trusted production release receipt, `failureThreshold: 2`, and `priorFailures` loaded from serialized persisted per-target state (`0`–`100`). Persist `0` **only** on healthy probe success (`exitCode === 0` and `summary.status === "ok"`); persist `summary.consecutiveFailures` (saturated at `100`) across probe failures (`summary.status === "failed"` and `failureCode !== "invalid_config"`), **including** failed alert deliveries (`exitCode === 3`, `alertStatus === "failed"`); and on `status === "disabled"` or `failureCode === "invalid_config"` (`exitCode === 2`), treat the wrapper run as a configuration error without clearing prior persisted failure state. Supply an `alertSink` callback that `POST`s **only** the allowlisted `mcp_synthetic_alert` JSON record over bounded HTTPS (`redirect: "error"`, no redirects, no raw error/response/URL logging) to **one dedicated owner-only private incoming webhook** stored solely as an encrypted repository secret, returning `{ ok: true }` **only** after a confirmed HTTP `2xx` response.
- **Recommended cadence:** **`production` every 15 minutes** (`*/15 * * * *` UTC, single-concurrency runner, `maxRetries: 0`, no sub-minute retry, `failureThreshold = 2` for transient categories and `1` for integrity/contract mismatches; `1,248` Worker requests/day = `1.25%` of the `100,000`/day Workers Free cap), keeping **`staging` manual/on-demand** around release verification.

### Cloudflare telemetry, retention and privacy assessment (checked 20 December 2026)

Official Cloudflare documentation verified on **20 December 2026**:

- **Aggregate metrics, units and retention:** the dashboard **Workers Metrics** tab (backed by the Analytics SQL API) retains selectable ranges up to **32 days** (including `Invocations`, `Responses by status code`, `Error rate`, `Errors by outcome`, `Wall time`, `CPU time` in `ms` and `Memory usage`, plus `Request duration P99` / optional `Request duration` panel where available on the account), and **Zone Workers Analytics** retains up to **30 days**. The GraphQL `workersInvocationsAdaptive` tutorial supports querying up to **one month** of data for dates up to **three months** ago (`300` GraphQL queries per 5-minute user-token quota, `1,200` global API requests per 5 minutes), returning `cpuTimeP50` and `cpuTimeP99` in **microseconds (`µs`)** (`1,000 µs = 1 ms`). GraphQL `httpRequestsAdaptiveGroups` is available on all plans (including Free) with at least **31 days** of adaptively sampled retention. Aggregate metrics do not store request or response bodies. [Workers metrics and analytics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/) · [Workers errors and outcomes](https://developers.cloudflare.com/workers/observability/errors/) · [GraphQL Workers metrics](https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-workers-metrics/) · [GraphQL datasets](https://developers.cloudflare.com/analytics/graphql-api/features/data-sets/) · [GraphQL limits](https://developers.cloudflare.com/analytics/graphql-api/limits/) · [Analytics SQL API datasets](https://developers.cloudflare.com/analytics/sql-api/datasets/) · [SQL API limits](https://developers.cloudflare.com/analytics/sql-api/limits/)
- **Plan limits, rate-limit bindings and notifications:** Workers Free includes **100,000 Worker requests/day** (account-wide, resetting `00:00 UTC`) and **10 ms CPU time per invocation**; static asset requests are free and unlimited, while Workers Trace Events Logpush is Workers Paid only. `ratelimit` bindings run on Free and Paid plans with approximate per-location counts and no native dashboard view. Cloudflare **Platform Notifications** and **Monitors** support email (up to 20 recipients) and webhook destinations across all plans; PagerDuty requires Business+, and monitor dataset selection is gated by account/zone plan availability. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) · [Platform Notifications](https://developers.cloudflare.com/notifications/notification-available/) · [Monitors](https://developers.cloudflare.com/notifications/monitors/)
- **Workers Observability metadata and 1 December 2026 retention model:** under Cloudflare Observability pricing effective **1 December 2026**, Free accounts share **0.5 GB/day** of ingestion with **7-day** default storage retention across Workers Logs, Workers Traces, Cloudflare Traces and Issues (ingestion halts when the daily 0.5 GB cap is hit and resumes at `00:00 UTC`). While Workers **Invocation Logs** (`$cloudflare.$metadata.type = "cf-worker-event"`) omit request bodies, response headers and response bodies, `$workers.event` and `$metadata` persist `request.url` (including query string), `request.method`, `request.headers`, `request.cf`, `response.status` and `rayId`/`traceId`/`requestId` for 7 days. Cloudflare explicitly warns that header/URL redaction is heuristic and can retain client IP addresses (such as `cf-connecting-ip`) and unmatched query parameters. [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) · [Cloudflare Observability pricing](https://developers.cloudflare.com/observability/pricing/)
- **Comparison with approved `/privacy` language ([src/pages.js](src/pages.js)):** `/privacy` states that the application processes supplied JSON in memory, stores no evidence, logs no request/response bodies, and uses no accounts or analytics scripts, while disclosing that *"network identifiers may be processed for rate limiting, security and operational metadata under Cloudflare’s policies"* and *"Application non-retention does not mean universal zero retention."*
  - **No `/privacy` change required for M2 aggregate + synthetic baseline:** keeping `observability` disabled (`false`) in `cloudflare.config.ts`, reading only Cloudflare's built-in aggregate metrics and running the external synthetic monitor with allowlisted non-identifying alert fields adds no application evidence storage, body logging or per-request log persistence. The existing owner-approved production `/privacy` and `/terms` disclosures remain accurate.
  - **Material review required before enabling per-request telemetry:** turning on Workers Logs, Invocation Logs, Traces or Issues (`observability.enabled = true`), OpenTelemetry/Tail export, or custom Workers Analytics Engine bindings would introduce 7-day+ application-configured per-invocation metadata retention (`cf-connecting-ip`, headers, URLs and Ray/Trace IDs). Treat any such change as material: obtain explicit owner approval, review whether `/privacy` requires an explicit 7-day invocation-log retention disclosure, and re-verify the resulting Worker configuration and bundle before activation.

## Offline functional boundary validation (no hosted capacity claimed)

`scripts/validate-offline.mjs` (`npm run validate:offline`) exercises the Worker HTTP boundary (`src/worker.js`), MCP server tool wrapper (`src/server.js`), strict Zod schemas and evaluator (`src/evidence.js`), existing SDK smoke cases (`scripts/smoke.mjs`, `review/cases.mjs`) and the checked-in synthetic HTTP-400 suite (`../examples/http400/replay.json`) strictly in memory using deterministic test doubles. It starts no server, blocks network egress, accepts no URLs or load/concurrency knobs, writes no files and makes **no hosted capacity, throughput or Cloudflare runtime performance claim**.

### Local execution

From `mcp/`, after verifying `mcp/package.json` names `alert-evidence-review` and installing locked dependencies (`npm ci --ignore-scripts`):

```sh
npm run --silent validate:offline
```

- **Fixed offline contract and exit codes:** accepts zero CLI arguments (`exitCode = 2` with `status: "invalid_args"` if any flag, URL or input argument is supplied, without echoing arguments), exits `0` (`status: "ok"`) only when all `11` deterministic scenarios match expected semantic or refusal outcomes, and exits `1` (`status: "failed"`) on any scenario mismatch or blocked egress/redirect attempt.
- **Privacy-preserving aggregate output:** emits one allowlisted `mcp_m3_offline_validation` JSON line reporting configured limits, scenario name, simulation mode (`in_memory_worker` vs `simulated_rate_limiter`), `expectedOutcome` vs `observedOutcome`, sorted HTTP status sets, request/step/UTF-8 byte counts, and advisory-only local Node `elapsedMs` and `cpuMicros` (`timingGate: "advisory_only"` — never used as a pass/fail timing gate). Request/response bodies, case IDs, URLs, IP keys, revision digests, stack traces and SDK console diagnostics are omitted.

### Reviewed configuration, separate limits and scenario coverage

Reviewed against [src/worker.js](src/worker.js), [src/server.js](src/server.js), [src/evidence.js](src/evidence.js) and [cloudflare.config.ts](cloudflare.config.ts):

- **UTF-8 input byte limit (`maxInputBytes = 1,048,576` bytes / `1 MiB`):** enforced on actual UTF-8 byte length rather than JavaScript UTF-16 `string.length`, via both `Content-Length` validation and streaming `readBounded` cancellation (`HTTP 413`) prior to JSON parsing (`input_bytes_exact_1mib` confirms semantic replay success at exact `1,048,576` UTF-8 bytes with multi-byte characters where `string.length < 1,048,576`; `input_bytes_over_1mib` confirms stream cancellation and `HTTP 413` at `1,048,577` UTF-8 bytes with no partial data).
- **Schema step limit (`maxSteps = 100` combined steps):** `mcp_smoke_and_example_replay`, `representative_compare`, `max_steps_replay_100` and `max_steps_compare_100` verify semantic decisions, expectation totals and change alignment for compact representative suites and `100` combined steps (`100`-step replay, `50 + 50` and `99 + 1` comparisons). `over_limit_steps_101` verifies `101` combined steps are refused for both tools (`HTTP 200` with MCP `isError: true` and no `structuredContent` or partial report). Callers and validators must check semantic MCP tool results rather than assuming success from `HTTP 200`.
- **Separate output caps — inner `toolResult` reply budget vs outer Worker `512 KiB` guard:**
  - **Inner MCP `toolResult` reply budget (`523,264` UTF-8 bytes / `maxOutputBytes - 1024` in `src/server.js`):** bounds serialized `{ content, structuredContent }` JSON. Overflow returns `isError: true` over `HTTP 200` with a fixed refusal message and no partial report (`output_cap_tool_reply_budget`). Because `replay_evidence` serializes both structured JSON and backslash-escaped Markdown, **not all schema-valid 100-step shapes fit within `523,264` bytes** (compact 100-step suites succeed around `188 KiB`, whereas verbose 100-step suites with long punctuation-heavy IDs and multi-reason decisions exceed `511 KiB` and are deterministically refused).
  - **Outer Worker HTTP envelope guard (`524,288` UTF-8 bytes / `512 KiB` in `src/worker.js`):** bounds the serialized HTTP/JSON-RPC response stream via `readBounded(response.body, maxOutputBytes)`. A tool reply within `523,264` bytes whose outer JSON-RPC framing pushes the HTTP response past `524,288` bytes is rejected with `HTTP 422` (`Report exceeds 512 KiB. Use a smaller suite.`) and zero partial report bytes (`output_cap_worker_envelope_422`).
- **Schema/HTTP boundary refusals and deployment config (`invalid_schema_and_http_fixtures`):** verifies MCP schema rejections (`200` + `isError: true` without echoing unrecognized secret values) alongside direct Worker HTTP rejections for disallowed `Host` (`403`, single-host `ALLOWED_HOSTS`, `workersDev: false`), disallowed `Origin` (`403`), non-`POST`/`OPTIONS` `/mcp` methods (`405`), non-`identity` encoding or non-JSON content types (`415`), malformed JSON or JSON-RPC batches (`400`) and missing `RATE_LIMITER` (`503`). `cloudflare.config.ts` keeps `observability` disabled (`false`), compatibility date `2026-11-13`, and omits custom limits metadata rejected on Workers Free.

### Approximate per-location limiter behavior, shared proxies and quota caveats

- **Simulated vs live rate limiting:** `simulated_shared_client_limiter` models `simple: { limit: 30, period: 60 }` with a small deterministic single-bucket stub (`simulation: "simulated_rate_limiter"`), confirming `src/worker.js` keys on `cf-connecting-ip` (fallback `'unidentified'`) and deducts tokens on `/mcp` before method/body checks (`2 × 13` MCP smoke requests + `4` tool calls = `30 / 30` allowed; request `31` returns `HTTP 429` with `Retry-After: 60`; an independent client key still succeeds; `+60 s` resets the simulated window). In production (`2026111302`) and staging (`2026111301`), Cloudflare `ratelimit` counts are **approximate and maintained separately per Cloudflare data center (colo)**, not a strict global per-IP cap.
- **Shared-proxy / NAT contention:** callers behind corporate proxies, carrier-grade NAT, VPNs or shared cloud/CI runners share one `cf-connecting-ip` allowance in a given colo (`3` standard 13-request MCP sessions within `60 s` = `39 > 30`, inducing `HTTP 429`).
- **Platform quota and runtime limits:** the limiter is neither authentication nor a global quota or spend control. Worker-handled rejections (`400`/`403`/`405`/`413`/`415`/`422`/`429`) still consume the **account-wide Workers Free `100,000` requests/day** cap (`00:00 UTC` reset; Error `1027` when exhausted), and valid requests within application limits can still fail if they exceed **Workers Free `10 ms` (`10,000 µs`) CPU/invocation** (Error `1102`) or **`128 MB` isolate memory**.

### Controls and provider measurements left unverified offline

Local in-memory execution does not verify:

1. Live Cloudflare TLS, custom-domain routing, disabled `workers.dev`, active version/asset parity, managed WAF/DDoS filtering or the two-host Browser Integrity Check (BIC) exception rule (`07ea29093a0846a6ad10884352f3fdcc` / `598604b108ed418795d2e5371d873aa7`).
2. Real Cloudflare `ratelimit` binding enforcement in a live colo and real edge `cf-connecting-ip` attribution.
3. Actual Cloudflare Workers Free isolate CPU (`workersInvocationsAdaptive` `quantiles.cpuTimeP50` / `cpuTimeP99` in `µs` against the `10,000 µs` cap), isolate memory against `128 MB`, and network/edge latency on `100`-step and `1 MiB` payloads (local Node `cpuMicros` and `elapsedMs` are not `workerd` or Cloudflare edge runtime measurements).
4. Current live account Workers Free plan status and remaining daily request headroom across the Cloudflare account.

### Proposed bounded staging validation scope and stop criteria (for owner decision only)

No remote target is contacted by `validate:offline`, and no staging capacity or boundary traffic is authorized here. If `m1ngshum` later authorizes a live M3 validation pass, keep it strictly bounded to **isolated `staging` (`https://alert-evidence-staging.m1ngshum.com/mcp`) — never `production`** — from one serialized operator client (`concurrency = 1`, `maxRetries = 0`, synthetic fixtures only, `observability` kept `false`, no stress/flood load and no WAF/limiter bypass testing):

- **Pre-check gate:** confirm active staging deployment/receipt parity (`/health`, `/policy`, staging recording asset SHA256), two-host BIC rule parity, and account-wide daily Worker requests `< 50,000 / 100,000` (`< 50%`).
- **Bounded request budget (hard cap `<= 80` total requests, `< 0.1%` of daily Free quota, split across two 60-second windows):**
  1. *Functional and payload-boundary window (`<= 22` requests, below the `30 / 60 s` limiter):* one 13-request receipt-bound `smoke`/`monitor` run (`13`), `1` compact 100-step `replay_evidence`, `1` compact `50 + 50` `compare_replays`, `1` `101`-step schema refusal (`200` + `isError: true`), `1` exact-`1 MiB` (`1,048,576`-byte) valid replay, `1` `1,048,577`-byte `413` refusal, `1` verbose 100-step `toolResult` refusal (`200` + `isError: true`), `1` outer `512 KiB` envelope `422` refusal, and `2` HTTP boundary refusals (disallowed `Origin` `403` and `PUT /mcp` `405`), followed by a `>= 65 s` cooldown.
  2. *Single-IP limiter window (`<= 36` requests after cooldown):* up to `35` serialized minimal synthetic `/mcp` POSTs within one `60 s` window from the single authorized operator IP to observe approximate per-colo `HTTP 429` (`Retry-After: 60`) onset near `~30` requests, followed by a `>= 65 s` cooldown and `1` recovery check (`<= 58` expected requests total; hard ceiling `80`).
- **Aggregate provider evidence to record (bodies disabled):** per-case status/semantic result and client elapsed time, plus post-window Cloudflare aggregate `workersInvocationsAdaptive` (`sum.requests`, `sum.errors`, `quantiles.cpuTimeP50` / `cpuTimeP99` in `µs` vs the `10,000 µs` Free cap) and `httpRequestsAdaptiveGroups` (`429` and `5xx` counts).
- **Immediate stop criteria (abort immediately with zero retries):** reaching the `80`-request hard cap; any `5xx`, Cloudflare Error `1102` (`Exceeded CPU limit`), memory error or Error `1027` (daily quota); account daily Worker usage reaching `>= 80,000 / 100,000` (`80%`) or any production monitor degradation; any `identity_mismatch`, `contract_mismatch`, redirect or unexpected `403` / BIC Error `1010`; or any target drift off `alert-evidence-staging.m1ngshum.com`.

## Incident triage

- **429:** inspect traffic and shared-client contention. Honor retry-after; do not routinely disable the limiter.
- **413 / output-limit rejection:** reduce suite size. Never silently truncate evidence or reports.
- **400 / validation error:** follow the policy schema. SDK errors can echo caller-controlled field/tool names; not every error is generic. Support reports must use synthetic evidence.
- **5xx / quota failure:** check provider status, account usage, resource errors, recent releases and configuration parity. Prepare rollback for release-related failures; do not enable body logs to debug evidence.
- **Host-specific 403:** check host/origin and the approved two-host BIC exception. Do not disable zone-wide controls or introduce browser challenges incompatible with MCP clients.

## Recovery and emergency stop

On a release-related identity, asset or behavior failure, halt promotion and identify the active deployment and the last known-good **version for that same Worker**. Confirm its bindings, asset set and eligibility before taking traffic. Cloudflare allows rollback to the 100 most recently published Worker versions. Versions older than 30 days may be deleted under its retention rules. The latest 100 and actively deployed versions are retained. With rollback authorization, select that exact version in Cloudflare's Deployments dashboard and roll back at 100%. Record the new deployment ID and repeat the active-version checks with the rollback candidate’s trusted source, policy and asset identities. Read back the script, custom domain and zone settings separately and reconcile drift under its own authorization. If the version is unavailable, stop and obtain approval to restore from the retained verified bundle or invoke the emergency stop. A rollback drill is pending. [Cloudflare rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) · [Version retention](https://developers.cloudflare.com/workers/versions-and-deployments/#version-retention)

For active abuse or a harmful release, prepare disabling the production custom-domain route as the emergency stop; this intentionally makes the service unavailable. Record the incident and require a verified candidate before restoration. Never redirect plugin traffic to an unreviewed hostname. Do not run an availability drill against production.

There is no evidence database to back up. Preserve reviewed source, lockfiles, build/deployment receipts and required public assets. Keep credentials and scoped upload sessions out of files, commands, tracking and logs.

## Security and support

Use the private reporting path in [SECURITY.md](../SECURITY.md). Ordinary support examples must be minimal and synthetic. No review proves absence of all vulnerabilities. The focused 14 November source review did not validate adversarial load, provider retention or actual host rendering/instruction handling.

Remaining work is in [the roadmap](../ROADMAP.md); current task status and detailed operator evidence belong in the private delivery tracker.
