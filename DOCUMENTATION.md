# Documentation index and review

Release, replay and deployment guidance checked 12 December 2026 against [product source](https://github.com/m1ngshum/alert-lab/tree/245b73d783922229b1ffd741b9ef24c1fa1151c0), GitHub release runs and published tags. The separate local MCP working tree remains at the 15 November 2026 reconciliation boundary. This is a documentation/source reconciliation, not a new security scan, architecture test, deployment or plugin submission.

| Document | Purpose and review result |
| --- | --- |
| [README](README.md) | Current public playground, replay contract, latest published release (`v0.1.4`) install commands (noting `v0.1.7` is prepared on `main` and not yet published), and bounded shadow-route guide. |
| [Roadmap](ROADMAP.md) | Delivered `v0.1.4` baseline, pending release status on `main`, separate optional internal Jev and public MCP tracks, acceptance gates and deferred work. |
| [Contributing](CONTRIBUTING.md) | Regression, policy-preservation and CI expectations (Node, Python, demo static-tree parity and chart/security checks). No incidental automation of operational actions. |
| [Operations](OPERATIONS.md) | Backup/restore, single-replica/PVC lifecycle, shadow-route boundary pointer, schema-3/legacy timestamp handling and protected artifact publishing (updated chart verification example to published `v0.1.4`). |
| [Security](SECURITY.md) | Supported scope, dated `v0.1.0`–`v0.1.3` findings, [runtime pins by revision](SECURITY.md#release-and-runtime-boundaries), including Node `26.13.1` on the queued v0.1.7 commit and `26.15.0` on the later `main` revision. |
| [Review record](REVIEW.md) | Historical Astra review and validation snapshots (6–12 November 2026). Earlier pending statements describe their dated candidate, not current release status. Publication of `v0.1.4` was verified through the GitHub release record; no historical review evidence rewritten. |
| [Isolated lab](examples/dogfood/README.md) | Host isolation, real rechecks, UI/replay/comparison, cursor pagination and teardown. The 15 November review recorded the v0.1.2 pins and performed no host or VM operations. The launcher and offline replay now pin the published v0.1.4 artifacts. |

## Separate MCP/plugin documentation and implementation

The 15 November 2026 reconciliation checkpoint published [MCP guidance](mcp/README.md), [Worker operations](mcp/OPERATIONS.md) and [the dated MCP review record](mcp/REVIEW.md). The Worker implementation, package manifests, scripts and plugin package remain in a separate local working tree and are not on the default branch. The documented package commands require that implementation checkout; dedicated MCP CI remains an open milestone.

The source/metadata review covers deterministic supplied sanitized evidence, a simulated classifier, no private-runtime connector and no operational actions. Recorded 13–14 November evidence describes deployment and automated draft scans; the owner chose ready without submitting. This documentation reconciliation does not rerun those checks or establish native host behavior, current health, external approval or publication. Earlier candidate-pending statements remain historical, and any future runtime source publication requires exact source/artifact and current receipt reconciliation.

## Maintenance

Update current user guidance when behavior changes; retain dated review evidence and label its limits. New model behavior must update runtime configuration, security/privacy guidance, replay/version compatibility and local UI docs together. Verify official provider contracts during implementation, keep secrets server-side and use recorded results for offline replay. Private delivery tracking records owner, milestone, dependencies, acceptance, blockers and exact review/check evidence; public documentation contains no operator credentials or real evidence.
