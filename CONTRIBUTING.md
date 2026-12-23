# Contributing

Open an issue describing the problem and evidence. For changes, use a branch and pull request, run the affected-surface checks below, and add a meaningful regression test for behavior changes. Keep the public playground synthetic. Never include credentials, real logs or customer data in fixtures, screenshots, issues or PRs.

Policy changes must show replay differences and retain urgent-evidence precedence, uncertainty handling, parallel security follow-up and bounded observation. Changes to runtime behavior need relevant durability/integration tests. CI must pass and discussions must be resolved before merge; this repository allows the owner to merge their own PRs.

Tool/action updates must update immutable pins and checksums. Avoid adding dependencies to browser or replay code. Do not enable automatic paging, alert suppression or remediation as an incidental change.

## Validate the surface you change

Root `npm test` covers the internal service, replay and playground/dogfood JS tests (`test/alertmanager-route.test.mjs` skips unless `ALERT_LAB_AM_DIR` is set after installing `alertmanager` and `amtool`). Also run `python3 -m unittest discover -s test -p "*_test.py"` for launcher, release-artifact and security-report unit tests, `npm run build:demo && diff -qr web dist` for public demo static-tree parity, and relevant chart assertions (`node scripts/chart-check.mjs`) and durability/integration checks (`python3 scripts/kind-test.py`) for container or chart changes.

Verify that `mcp/package.json` has `"name": "alert-evidence-review"` before running nested npm commands. Without a local manifest, npm can select the root package. If the manifest is missing or the name differs, stop before running the commands below and report MCP coverage as unverified for that checkout.

Run the MCP checks from `mcp/`:

```sh
npm ci --ignore-scripts --no-audit
npm test
npm run build
npm run package
```

`npm run package` regenerates the synthetic review cases before packaging. Changes to shared `web/policy.js` or `web/replay.js` require both root and MCP suites, with replay/expectation differences reviewed. Follow [MCP local checks](mcp/README.md#local-checks) and [Worker operations](mcp/OPERATIONS.md) for build receipts, dry runs and separately authorized runtime/deployment checks.

GitHub CI runs the nested MCP suite/build/package in the dedicated `mcp` job, required by `verify`. Do not substitute local results for hosted checks or claim either proves native plugin-host behavior.

## CI and dependency updates

CI installs with `--no-audit` so each package has a separate, explicit audit. Run `npm audit --audit-level=high` at the root and again in the verified MCP package. Both jobs must pass. Only newer runs for the same pull request cancel earlier CI. Keep push CI for each main commit so the release guard can check its exact run and attempt.

CI runs five file-based [OpenSSF Scorecard v5.7.0 checks](https://github.com/ossf/scorecard/blob/v5.7.0/docs/checks.md) on the checkout. The [release](https://github.com/ossf/scorecard/releases/tag/v5.7.0) fixes local execution error reporting and [security issues](https://github.com/ossf/scorecard/security/advisories). The Linux amd64 CLI uses the [upstream checksum](https://github.com/ossf/scorecard/releases/download/v5.7.0/scorecard_checksums.txt) in `tools.lock.json`. Tool failure fails CI. Individual scores are diagnostic. Local mode needs no token, publishes no results and cannot assess host settings such as branch protection.

[Dependabot](.github/dependabot.yml) is the sole configured updater. Weekly version checks cover Actions, both npm lockfiles, the root Dockerfile and the chart directory. The chart currently has no subcharts. GitHub documents Helm v3 and referenced image discovery. Review any image suggestion against the coordinated release version and validate with the pinned Helm 4 toolchain. Review tool archives, runtime source and Debian checksums, matching action pins in `tools.lock.json` and other embedded versions manually. Removing Renovate configuration leaves existing PRs and externally managed apps or organization presets untouched. Check those separately if duplicate updates continue.

Checked 23 December 2026 against [GitHub workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax), [supported ecosystems](https://docs.github.com/en/code-security/dependabot/ecosystems-supported-by-dependabot/supported-ecosystems-and-repositories), [schedules](https://docs.github.com/en/code-security/dependabot/working-with-dependabot/dependabot-options-reference) and [npm audit](https://docs.npmjs.com/cli/v12/commands/npm-audit). The ten existing action commits match the upstream tag refs and release records for the versions listed in [the tool lock](tools.lock.json). Keep full commit pins and their version comments together.
