# Documentation index and review

Release guidance refreshed 18 December 2026 against the published v0.1.7 artifacts and their source. The separate local MCP working tree remains at the 15 November 2026 reconciliation boundary. [v0.1.7 release](https://github.com/m1ngshum/alert-lab/releases/tag/v0.1.7) · [Release source](https://github.com/m1ngshum/alert-lab/tree/9cf4d47270e3b0b98c0a6fbc7852eeb06eaada74)

| Document | Purpose and review result |
| --- | --- |
| [README](README.md) | Public playground, replay contract, v0.1.7 chart inspection, patched-image installation guidance and bounded shadow-route guide. |
| [Roadmap](ROADMAP.md) | Published service releases, separate optional internal Jev and public MCP tracks, acceptance gates and deferred work. |
| [Contributing](CONTRIBUTING.md) | Regression, policy-preservation and CI expectations (Node, Python, demo static-tree parity and chart/security checks). No incidental automation of operational actions. |
| [Operations](OPERATIONS.md) | Backup/restore, single-replica/PVC lifecycle, shadow-route boundaries, schema-3/legacy timestamp handling and protected artifact publishing with a v0.1.7 verification example. |
| [Security](SECURITY.md) | Supported scope, dated findings, [runtime pins by revision](SECURITY.md#release-and-runtime-boundaries), superseded release runs and the npm bootstrap. |
| [Review record](REVIEW.md) | Historical Astra review and validation snapshots (6–12 November 2026). Each pending status describes the candidate reviewed on that date. |
| [Isolated lab](examples/dogfood/README.md) | Host isolation, real rechecks, UI/replay/comparison, cursor pagination and teardown. The 15 November review recorded the v0.1.2 pins and performed no host or VM operations. The launcher pins the v0.1.4 chart and image, including the image used for offline replay. |

## Separate MCP/plugin documentation and implementation

The 15 November 2026 reconciliation checkpoint published [MCP guidance](mcp/README.md), [Worker operations](mcp/OPERATIONS.md) and [the dated MCP review record](mcp/REVIEW.md). The Worker implementation, package manifests, scripts and plugin package remain in a separate local working tree and are not on the default branch. The documented package commands require that implementation checkout; dedicated MCP CI remains an open milestone.

The source/metadata review covers deterministic supplied sanitized evidence, a simulated classifier, no private-runtime connector and no operational actions. Recorded 13–14 November evidence describes deployment and automated draft scans; the owner chose ready without submitting. This documentation reconciliation does not rerun those checks or establish native host behavior, current health, external approval or publication. Earlier candidate-pending statements remain historical, and any future runtime source publication requires exact source/artifact and current receipt reconciliation.

## Maintenance

Update current user guidance when behavior changes; retain dated review evidence and label its limits. New model behavior must update runtime configuration, security/privacy guidance, replay/version compatibility and local UI docs together. Verify official provider contracts during implementation, keep secrets server-side and use recorded results for offline replay. Private delivery tracking records owner, milestone, dependencies, acceptance, blockers and exact review/check evidence; public documentation contains no operator credentials or real evidence.
