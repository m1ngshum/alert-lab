# Alert Evidence Review operations

This runbook covers only the public stateless Cloudflare Worker. It has no SQLite database, Helm release, ingestion token or Prometheus connector. The internal service has a separate [runbook](../OPERATIONS.md).

## Current operating boundary

Production: `https://alert-evidence.m1ngshum.com/mcp`. Staging: `https://alert-evidence-staging.m1ngshum.com/mcp`. The plugin is version 0.1.0; directory submission is on owner hold. Last recorded functional/portal evidence is from 13–14 November 2026, not a current health guarantee.

Application limits are 1 MiB per request, 100 combined steps per call and 512 KiB per response. The native limiter is configured for 30 requests per 60 seconds per client IP, approximately and separately per Cloudflare location. Shared proxy IPs can cause users to share that allowance. It is neither authentication nor a global quota/spending cap. Rejected requests can still consume platform requests.

The last recorded billing check showed Workers Free. No paid upgrade is authorized. Recheck entitlement and account-wide usage before capacity decisions. Platform runtime limits and shared quotas can cause failure even within application limits.

## Before a release

### Build and retain the candidate

1. Select the authorized full source commit in a dedicated clean checkout. Use the Node and npm versions in the root `tools.lock.json` (26.15.0 and 12.2.3 at writing) and verify `mcp/package.json` names `alert-evidence-review` before running npm. From `mcp/`, populate a private npm cache with `npm ci --ignore-scripts --no-audit --no-fund` if needed and run `npm test`. Record applicable hosted CI and local checks separately.
2. Obtain the approved production proof and staging walkthrough from operator custody. Record each SHA256 from the approved inventory independently of the supplied file. Confirm the proof is current for the production domain. Check recording playback, provenance and whether the walkthrough still represents the candidate and package review cases. If a recording was made from an earlier source, record the reviewed source and approval to reuse it, or stop until a current asset is available. File hashes establish identity. The operator verifies the contents and applicability.
3. Build once, with the same npm cache and the asset paths outside the release bundle. The helper reinstalls the locked dependencies from cache, builds the Worker and packages the plugin. A cache miss stops the build. Use a unique name per attempt and avoid running other build or package commands in this checkout during capture.

   ```sh
   umask 077
   python3 scripts/release.py build "$RELEASE" --commit "$COMMIT" \
     --recording "$RECORDING" --recording-sha256 "$APPROVED_RECORDING_SHA" \
     --proof "$PROOF" --proof-sha256 "$APPROVED_PROOF_SHA"
   ```

4. Retain `results/$RELEASE/` with its four files (`worker.js`, `build.json`, `package-lock.json`, `plugin.zip`). The ZIP retains the built plugin bytes under a fixed local filename. Move the separate `results/$RELEASE.receipt.json` into protected release records and pin the printed receipt SHA256 and commit in the independently maintained approval record. Keep the approved assets in their existing custody. Restrict access to the bundle, receipt, npm cache and operator evidence. Discard an incomplete attempt without a trusted receipt. After an interrupted build, confirm the process has exited before clearing its `results/.release-build/` lock. Never refresh hashes from replacement files to make verification pass.

### Stage the sealed Worker

1. Obtain explicit staging authorization for the exact receipt and account. Inspect actual Workers Free entitlement, custom domains, direct provider ingress, scoped BIC exception, observability and current bindings. Identify the current known-good staging and production deployment/version IDs, their expected source revisions and hashes/MIME of required assets. Confirm rollback versions are selectable and preserve rollback bundles and receipts where available. Stop if rollback or target configuration cannot be established.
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

   - POST the complete target asset manifest to `/accounts/{account_id}/workers/scripts/{script_name}/assets-upload-session`. Use the verified path and byte count. The API manifest hash accepts up to 32 hex characters. Use the first 32 hex characters of the receipt's asset SHA256 as the provider key for direct upload. Keep the full SHA256 as the release integrity check. If the target needs other assets, stop and reconcile the manifest before continuing.
   - For the requested single-file bucket, use `scripts/upload-asset.py --account ACCOUNT --file VERIFIED_ASSET --hash PROVIDER_KEY --content-type MIME`. Feed the upload JWT over stdin and consume its output directly in the version request client. If the bucket list is empty, the manifest response already contains the completion JWT. Stop for unexpected bucket contents, errors or expired sessions. Keep authorization headers and JWTs in memory and out of arguments, logs, files and receipts.
   - POST multipart to `/accounts/{account_id}/workers/scripts/{script_name}/versions` to create a version without changing traffic. Supply the verified `$BUNDLE/worker.js` as the `worker.js` ES module part with MIME `application/javascript+module`, and a JSON metadata part with `main_module: "worker.js"`, `compatibility_date: "2026-11-13"`, and the completion JWT in `assets.jwt`. Preserve static asset routing so these paths are served directly and MCP requests go to the Worker. Set `ALLOWED_HOSTS` as a `plain_text` binding and `RATE_LIMITER` as a `ratelimit` binding with the table's `namespace_id` and `simple: { "limit": 30, "period": 60 }`. Preserve the reviewed settings and omit custom limits. Reconcile any discrepancy before changing traffic. Do not substitute a CLI deploy, which may bundle code again.
   - Record the upload request's verified module SHA256, asset identity, redacted metadata and returned version ID. Read back that version and compare its configuration. Stop on drift or an ambiguous result and inspect existing versions before retrying. After verifying the intended version and target, deploy that explicit version at 100% using the dashboard or the deployment API. Record the deployment ID. [Cloudflare direct asset upload](https://developers.cloudflare.com/workers/static-assets/direct-upload/) · [Version upload API](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/versions/methods/create/) · [Deployment management](https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/)

4. After propagation, perform the checks below on staging. Keep the exact candidate, checks and rollback plan ready for Astra review before production.

### Verify the active version

- In Cloudflare, read back the active deployment for the intended Worker and confirm the expected version has 100% of traffic. Record the deployment/version IDs, reviewed settings and timestamp. Use the verified multipart module hash and resulting provider version ID to bind the upload to the release receipt. The provider ID and public source string alone do not establish a byte checksum.
- Fetch HTTPS `/health` and `/policy` on the intended custom hostname without following redirects. Require HTTP 200, healthy status on `/health` and an exact match for the receipt's `sourceRevision` on both. Confirm the expected policy version.
- Run `npm run smoke -- "$ORIGIN/mcp"` from the candidate checkout. Require successful MCP initialization and discovery of both expected tools, policy resource read with the same source and policy versions, all five positive cases and both SDK schema rejections. Save `results/latest-smoke.json` under a distinct private filename per target before the next run overwrites it. Exercise the host-only operational-action refusal separately when validating the plugin host. The SDK transcript does not cover that case.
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

On a release-related identity, asset or behavior failure, halt promotion and identify the active deployment and the last known-good **version for that same Worker**. Confirm its bindings, asset set and eligibility before taking traffic. With rollback authorization, select that exact version in Cloudflare's Deployments dashboard and roll back at 100%. Record the new deployment ID and repeat the active-version checks against the rollback identity, including SDK and asset checks. If the version is unavailable, stop and obtain approval to restore from the retained verified bundle or invoke the emergency stop. A rollback drill is pending. [Cloudflare rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)

For active abuse or a harmful release, prepare disabling the production custom-domain route as the emergency stop; this intentionally makes the service unavailable. Record the incident and require a verified candidate before restoration. Never redirect plugin traffic to an unreviewed hostname. Do not run an availability drill against production.

There is no evidence database to back up. Preserve reviewed source, lockfiles, build/deployment receipts and required public assets. Keep credentials and scoped upload sessions out of files, commands, tracking and logs.

## Security and support

Use the private reporting path in [SECURITY.md](../SECURITY.md). Ordinary support examples must be minimal and synthetic. No review proves absence of all vulnerabilities. The focused 14 November source review did not validate adversarial load, provider retention or actual host rendering/instruction handling.

Remaining work is in [the roadmap](../ROADMAP.md); current task status and detailed operator evidence belong in the private delivery tracker.
