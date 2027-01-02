# Alert Evidence Review

Recorded status as of 14 November 2026: release 0.1.0 was deployed and its OpenAI portal metadata, skill and MCP scans passed with no findings. This is dated evidence, not a fresh availability check. The owner chose to leave the plugin ready without submitting it. No legal submission attestations were accepted; no review is queued and no directory listing is published. See [the review record](REVIEW.md) for validation boundaries, [Worker operations](OPERATIONS.md) for release/recovery procedures, and [the roadmap](../ROADMAP.md) for planned work.

Isolated anonymous HTTPS MCP service and portable plugin for supplied, sanitized HTTP-400/rejection evidence. It reuses Alert Lab's pure evaluator; no private runtime, database, ingestion token, scheduler or live infrastructure connector is imported.

## Local checks

This source baseline includes the Worker implementation, package manifests, synthetic tests and packaging scripts, excluding generated outputs, dependencies, the rendered recording and the public domain-ownership challenge file (those separate assets must be supplied for asset-inclusive deployments). CI uses the repository's pinned Node 26.15.0 and npm 12.2.3 toolchain (the original release receipt was built with Node 26.13.0 and npm 12.2.2). From this directory, after verifying `package.json` names `alert-evidence-review`:

```sh
npm ci --ignore-scripts
npm test
npm run build
npm run package
```

The build receipt includes the base Git revision, a digest of the actual source and dependency lockfile, and the built policy version. The archive has an explicit six-file allowlist and excludes service code, receipts, dependencies and credentials. The source manifest targets the deployed production endpoint; its directory package remains an unsubmitted draft by owner choice. Packaging regenerates review cases but does not verify current endpoint health or portal state.

### Offline CPU benchmark

From `mcp/`, use the pinned toolchain and installed dependencies from Local checks.

```sh
node scripts/benchmark-cpu.mjs
```

The benchmark runs synthetic requests directly through the Worker with an in-memory limiter and the legacy MCP transport. It fully consumes each response and checks it against a verified reply. It measures ping, representative replay and comparison, a compact 100-step replay and a 100-step combined comparison. Each case is warmed up before repeated serial batches. The JSON output includes runtime versions, request and response sizes, response fingerprints, and the batch samples and median in microseconds of process CPU per completed request.

Use the same harness, toolchain and host on each revision. Compare response fingerprints before comparing timings. Request construction and reply assertions sit outside the timed intervals. The samples include Worker execution, response consumption, garbage collection and other process activity. They characterize this local Node process. Workerd, network latency and provider CPU limits require separate evidence.

## Deployment

`cloudflare.config.ts` isolates staging and production Workers/domains. It disables application observability, uses the Free plan's platform limits, and binds a 30-request/60-second limiter per client IP per Cloudflare location. The Free API rejects custom limits metadata, so none is submitted; the application implements no outward requests. Cloudflare rate limits are approximate, not a strict global spend cap. There is no account-plan upgrade in the deployment workflow. Verify the actual Workers billing plan first.

Build the source bundle before invoking project-local `cf`; it consumes `dist/worker.js` and does not run the package build script for you:

```sh
npm test
npm run build
./node_modules/.bin/cf deploy --dry-run --mode staging
```

The dry run validates the local provider configuration. For release work, follow [Worker operations](OPERATIONS.md#build-and-retain-the-candidate) to capture one private bundle, pin its separate receipt, and verify the target's approved asset before each manual rollout. Stage the retained Worker first, obtain exact-candidate Astra review and production authorization, then promote the same Worker bytes and repeat the checks. The SDK smoke client checks discovery, policy reading, five positive cases and two schema rejections. Exercise the host-only negative case separately.

Keep deployment and version IDs, hashes and recovery evidence with the trusted receipt. Roll back to the previous known-good version of the affected Worker. For the initial release, disabling its domain route is the emergency stop. The static playground and private service remain separate.

## Release gates

- Run the parent Node and Python tests and MCP suite before staging. Verify the exact retained Worker in real loopback [workerd](OPERATIONS.md#run-the-retained-worker-locally) with all seven SDK cases. Repeat the receipt-bound client checks on each authorized remote target.
- Public scope, support, privacy and terms pages identify the publisher. The owner approved the current terms/privacy; preserve that approval. Material changes require review. Legal directory-submission attestations are separate and have not been accepted.
- No application body logs or evidence persistence. Cloudflare security/network metadata and chat-host retention still apply.
- Retain five positive/three negative reviewer cases, a real demonstration URL and exact package identity. Refresh automated portal checks for changed inputs; prior passed scans do not establish external approval or publication.
- Reviewer account: none; the endpoint is anonymous. Never put credentials or reviewer instructions in the package.

Current recorded status is tracked in [REVIEW.md](REVIEW.md) and the release receipt. GitHub CI runs this nested package's install, tests, build and archive validation in a separate `mcp` job required by `verify`; root-only tests do not establish nested MCP coverage, and local results do not substitute for hosted CI evidence. See [contribution checks](../CONTRIBUTING.md#validate-the-surface-you-change). Local SDK tests do not establish OpenAI-host compatibility, production reliability, freshness, or directory acceptance.

## Public endpoint and reviewer access

Production is `https://alert-evidence.m1ngshum.com/mcp`; staging uses `alert-evidence-staging.m1ngshum.com`. The public recording is a rendered walkthrough of actual matching staging SDK receipts, at `https://alert-evidence-staging.m1ngshum.com/reviewer-walkthrough.mp4`, not a native chat-host screen recording.

The owner approved a configuration rule disabling Browser Integrity Check only for those two exact hostnames, because inherited BIC rejected ordinary Python clients with error 1010. Default Python requests passed after the scoped rule; global BIC remains on. Managed WAF, DDoS protection and the Worker limiter were not disabled. Ruleset `07ea29093a0846a6ad10884352f3fdcc`, rule `598604b108ed418795d2e5371d873aa7`; delete that rule to roll back the exception. Preserve other rules if the ruleset later changes.

OpenAI's public domain-ownership proof is a static file under `public/.well-known/`; keep it in future production asset manifests. Asset uploads use short-lived scoped sessions in memory/stdin. The helper rejects redirects and does not save session credentials. Never display its machine-only completion-token output.
