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

## Monitoring to establish before broad launch

Track availability, invocation errors, CPU, latency, traffic, quota use and rate-limit responses. External checks use synthetic evidence only. `/health` checks reachability/source identity; it does not exercise initialization, discovery, resource reading or tools. It cannot replace a complete MCP synthetic.

Application observability/body logging is currently disabled. Design metrics and failure alerts without storing evidence, bodies, credentials or identifying labels. Review Cloudflare operational metadata and retention separately from application non-retention. A monitoring destination or recurring notification needs explicit setup authorization. Monitoring and alert delivery are not implemented or verified by this document.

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
