# Contributing

Open an issue describing the problem and evidence. For changes, use a branch and pull request, run the affected-surface checks below, and add a meaningful regression test for behavior changes. Keep the public playground synthetic. Never include credentials, real logs or customer data in fixtures, screenshots, issues or PRs.

Policy changes must show replay differences and retain urgent-evidence precedence, uncertainty handling, parallel security follow-up and bounded observation. Changes to runtime behavior need relevant durability/integration tests. CI must pass and discussions must be resolved before merge; this repository allows the owner to merge their own PRs.

Tool/action updates must update immutable pins and checksums. Avoid adding dependencies to browser or replay code. Do not enable automatic paging, alert suppression or remediation as an incidental change.

## Validate the surface you change

Root `npm test` covers the internal service, replay and playground/dogfood JS tests (`test/alertmanager-route.test.mjs` skips unless `ALERT_LAB_AM_DIR` is set after installing `alertmanager` and `amtool`). Also run `python3 -m unittest discover -s test -p "*_test.py"` for launcher, release-artifact and security-report unit tests, `npm run build:demo && diff -qr web dist` for public demo static-tree parity, and relevant chart assertions (`node scripts/chart-check.mjs`) and durability/integration checks (`python3 scripts/kind-test.py`) for container or chart changes.

On the default branch, `mcp/` currently contains only documentation. Publishing the implementation with dedicated hosted CI remains milestone M0.

In the separate implementation checkout, verify that `mcp/package.json` has `"name": "alert-evidence-review"`. Without a local manifest, npm can select the root package. If the manifest is missing or the name differs, stop before running the commands below and report MCP coverage as unverified for that checkout.

Run the MCP checks from `mcp/`:

```sh
npm ci --ignore-scripts
npm test
npm run build
npm run package
```

`npm run package` regenerates the synthetic review cases before packaging. Changes to shared `web/policy.js` or `web/replay.js` require both root and MCP suites, with replay/expectation differences reviewed. Follow [MCP local checks](mcp/README.md#local-checks) and [Worker operations](mcp/OPERATIONS.md) for build receipts, dry runs and separately authorized runtime/deployment checks.

The existing GitHub CI workflow does not yet install or run the nested MCP suite/build/package. A green root `verify` check therefore does not prove MCP coverage. Dedicated MCP CI is planned in the [roadmap](ROADMAP.md), not implemented by these instructions. Do not substitute local results for hosted checks or claim either proves native plugin-host behavior.
