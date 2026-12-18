# Security policy

Version 0.1.x is supported. Report vulnerabilities through this repository's private GitHub Security Advisories reporting feature. Do not post credentials, operational evidence or exploit details in public issues. If private reporting is unavailable, do not post sensitive details publicly.

## Separate deployment boundaries

The container/Helm service is an internal single-tenant shadow tool. Its bearer token grants both ingestion and reading; its Prometheus identity must have read-only query access. Deployers own TLS termination, network boundaries, credential rotation, storage encryption and backups. Alert payloads cannot configure queries, destinations or actions. No Kubernetes API permissions are needed.

Alert Evidence Review is a separate anonymous public Cloudflare Worker. It accepts supplied sanitized evidence for bounded deterministic replay/comparison; it has no private-service connector, ingestion credential or evidence database. Its application does not store evidence or log request/response bodies. Provider operational metadata and chat-platform retention remain separate. Public access and approximate per-IP/per-location rate limits are intentional; they are not authentication or an availability guarantee. See [Worker operations](mcp/OPERATIONS.md) and [its review record](mcp/REVIEW.md).

The browser playground uses synthetic evidence and does not connect to either runtime. The isolated dogfood VM also uses synthetic data, with sandbox-only credentials. Do not infer that container hardening or image scans cover the Worker or browser.

A focused source-only review on 14 November 2026, including Astra, found no confirmed reachable vulnerability in the scoped MCP/shared-evaluator paths. It did not execute target code or probe live endpoints, and did not verify deployed configuration parity, provider retention, adversarial-load resilience or native host rendering/instruction handling. This is not a security certification. Follow-up work is tracked in the [roadmap](ROADMAP.md).

Illustrative policy recommendations do not replace incident response, security investigation or existing paging.

The image/runtime findings below concern the internal container and retain their original assessment dates. They are not a current dependency scan of the public Worker.

## Initial image scan

The 6 November 2026 scan of v0.1.0 found two inherited high-severity Debian `zlib1g` findings with no vendor fix available: CVE-2026-76844 and CVE-2026-85091.

## v0.1.1 runtime patch

The runtime now uses pinned distroless `base-nossl-debian13`, which omits the unused system OpenSSL and its zlib dependency. Node uses its bundled OpenSSL. The three required GCC runtime libraries retain their Debian package metadata and copyright files for inventory and scanning. No vulnerability ignore rules or VEX exceptions are used. CI and releases reject **all** detected high/critical vulnerabilities and secrets, including vulnerabilities without vendor fixes.

That release removed the two reported **OS-package** findings. Its official Node 26.13.0 binary still embedded unpatched zlib gzip-file code. Node's JavaScript compression API did not expose those C file interfaces, and no Alert Lab call path was identified. The remaining bundled-code issue is addressed in v0.1.2 below; older release artifacts remain unchanged.

## v0.1.2 bundled-zlib backport

The v0.1.2 container uses a custom `v26.13.0-alertlab-zlib-df84af25` Node build. On 7 November 2026, Node 26.13.0 was still the latest stable upstream release and lacked the fix. We backport the exact three-line pointer reset from upstream zlib commit `df84af25dc1942490e1d1c899a07619152a46148`, the fixing change identified for both CVEs. The source archive, patch, and original/patched `gzwrite.c` are checksum-pinned in `runtime/node-source.json`. HTTPS verification remains enabled. The bundled zlib version string is unchanged; this is an explicit backport, not an upstream zlib version upgrade.

Native amd64 and arm64 builds must pass a test-only addon that resolves the running Node executable's own gzip symbols and verifies their owner. The official unpatched binary must exhibit the exact stale input pointer and length after both an `EPIPE` and an `EAGAIN` failure. The custom binary must clear the pending length, restore the internal pointer, and safely continue through the subsequent formatted write. The addon is not shipped in the runtime. Its checks do not rely on a clean package scan to infer the embedded-code fix.

Each image contains `/usr/share/doc/node/build.json`: source/patch pins, custom version, binary SHA-256, and both negative-control and fixed-binary results. Hardened image checks verify that receipt against the actual executable. Releases include both architecture receipts and identify the custom binaries and backport in the image SBOM. Native build jobs attest and transfer the exact tested image archives; the publishing job verifies their provenance, reloads, rechecks and scans them before exporting any image. It waits for the protected `release` environment approval after Astra reviews the prepared artifacts, and promotes those images without rebuilding. GitHub provenance binds the published image index and release assets to the reviewed main commit.

This fix applies to the published container. Host Node installations used for local development are not modified. The service-specific image omits npm and the Temporal API; Alert Lab does not use either. Its custom runtime does not provide full feature parity with the official Node distribution. A custom Node build adds maintenance responsibility: track upstream security releases and replace the backport when an official fixed release is adopted. No claim is made that these checks establish absence of all unrelated vulnerabilities.

References: [distroless image contents](https://github.com/GoogleContainerTools/distroless/blob/main/base/README.md), [upstream zlib fix](https://github.com/madler/zlib/commit/df84af25dc1942490e1d1c899a07619152a46148), [pinned Node gzip source](https://github.com/nodejs/node/blob/v26.13.0/deps/zlib/gzwrite.c), [Node compression API](https://nodejs.org/docs/latest-v26.x/api/zlib.html).


## v0.1.3 Debian/glibc security maintenance

This release retains supported Debian 13 glibc, the existing checksum-pinned Node/zlib backport and native amd64/arm64 builds. It fixes package-copy ordering: GCC libraries, package metadata and licenses are recaptured after apt installation, with SHA-256 receipts checked against the actual loaded libraries. Reviewed package versions are pinned in `runtime/debian.json`; a new vendor version requires review.

**No additional CVE removal is claimed.** On 9 November 2026 the current distroless Debian 13 digest already included glibc `2.41-12+deb13u4`; GCC packages were `14.2.0-19`. These were the Debian-stable versions on 9 November 2026. The available glibc fixes for [CVE-2026-5450](https://security-tracker.debian.org/tracker/CVE-2026-5450) and [CVE-2026-5928](https://security-tracker.debian.org/tracker/CVE-2026-5928) were already present in v0.1.2. The remaining findings have no fixed Debian 13 package version reported by the vendor-backed scanner. Upstream or newer Debian-branch fixes can exist without a stable package fix; no testing/sid packages or unqualified libc replacement are introduced.

The refreshed v0.1.2 arm64 baseline reports **40 package findings: 29 medium and 11 low, representing 28 unique CVEs**. The earlier 29-medium/8-low scan predates the GCC CVE-2026-115456 database entry, which is reported for all three copied GCC packages. These are package findings, not 40 distinct flaws. The exact release counts and package inventories for each architecture are in `scan-amd64.json`, `scan-arm64.json`, `security-amd64.md` and `security-arm64.md`; database updates can change counts. Per-architecture image SBOMs, Node build receipts and GCC library receipts accompany them and are attested. The supported maintenance choice retains these disclosed findings rather than asserting a clean scan.

CI and release validation scan all severities without ignore rules or VEX exceptions. They reject HIGH/CRITICAL vulnerabilities, secrets at any severity, and findings with an available vendor-fixed version. Before registry export, the exact native image IDs are rechecked and a fresh scan must match the reviewed finding inventory. Changed findings require another review. Publishing promotes the reviewed image archives without rebuilding; the protected release environment remains the final artifact-review gate.

### Residual vendor findings checked on 9 November 2026

All rows below remain disclosed with no fixed trixie package version. Status comes from the [Debian glibc tracker](https://security-tracker.debian.org/tracker/source-package/glibc) and [Debian GCC 14 tracker](https://security-tracker.debian.org/tracker/source-package/gcc-14), with the exact links below. “No DSA” is a vendor scheduling decision, not a fix. The scanner can attribute one source-package CVE to several binary packages; the lists preserve that attribution without declaring each binary exploitable. GCC header-template issues also cannot be repaired merely by replacing a shared library; no such remediation claim is made here.

| CVE | Scanner severity | Binary packages | Debian 13 fix |
| --- | --- | --- | --- |
| [CVE-2010-4756](https://security-tracker.debian.org/tracker/CVE-2010-4756) | LOW | libc6 | Unavailable |
| [CVE-2018-20796](https://security-tracker.debian.org/tracker/CVE-2018-20796) | LOW | libc6 | Unavailable |
| [CVE-2019-1010022](https://security-tracker.debian.org/tracker/CVE-2019-1010022) | LOW | libc6 | Unavailable |
| [CVE-2019-1010023](https://security-tracker.debian.org/tracker/CVE-2019-1010023) | LOW | libc6 | Unavailable |
| [CVE-2019-1010024](https://security-tracker.debian.org/tracker/CVE-2019-1010024) | LOW | libc6 | Unavailable |
| [CVE-2019-1010025](https://security-tracker.debian.org/tracker/CVE-2019-1010025) | LOW | libc6 | Unavailable |
| [CVE-2019-9192](https://security-tracker.debian.org/tracker/CVE-2019-9192) | LOW | libc6 | Unavailable |
| [CVE-2026-102010](https://security-tracker.debian.org/tracker/CVE-2026-102010) | MEDIUM | libatomic1, libgcc-s1, libstdc++6 | Unavailable |
| [CVE-2026-114690](https://security-tracker.debian.org/tracker/CVE-2026-114690) | MEDIUM | libatomic1, libgcc-s1, libstdc++6 | Unavailable |
| [CVE-2026-114691](https://security-tracker.debian.org/tracker/CVE-2026-114691) | MEDIUM | libatomic1, libgcc-s1, libstdc++6 | Unavailable |
| [CVE-2026-115455](https://security-tracker.debian.org/tracker/CVE-2026-115455) | MEDIUM | libatomic1, libgcc-s1, libstdc++6 | Unavailable |
| [CVE-2026-115456](https://security-tracker.debian.org/tracker/CVE-2026-115456) | LOW | libatomic1, libgcc-s1, libstdc++6 | Unavailable |
| [CVE-2026-18374](https://security-tracker.debian.org/tracker/CVE-2026-18374) | MEDIUM | libc6 | Unavailable |
| [CVE-2026-19499](https://security-tracker.debian.org/tracker/CVE-2026-19499) | MEDIUM | libc6 | Unavailable |
| [CVE-2026-19542](https://security-tracker.debian.org/tracker/CVE-2026-19542) | MEDIUM | libc6 | Unavailable |
| [CVE-2026-5435](https://security-tracker.debian.org/tracker/CVE-2026-5435) | MEDIUM | libc6 | Unavailable |
| [CVE-2026-6238](https://security-tracker.debian.org/tracker/CVE-2026-6238) | MEDIUM | libc6 | Unavailable |
| [CVE-2026-6368](https://security-tracker.debian.org/tracker/CVE-2026-6368) | MEDIUM | libc6 | Unavailable |
| [CVE-2026-6791](https://security-tracker.debian.org/tracker/CVE-2026-6791) | MEDIUM | libc6 | Unavailable |
| [CVE-2026-77117](https://security-tracker.debian.org/tracker/CVE-2026-77117) | MEDIUM | libc6 | Unavailable |
| [CVE-2026-80489](https://security-tracker.debian.org/tracker/CVE-2026-80489) | MEDIUM | libc6 | Unavailable |
| [CVE-2026-84243](https://security-tracker.debian.org/tracker/CVE-2026-84243) | MEDIUM | libc6 | Unavailable |
| [CVE-2026-8674](https://security-tracker.debian.org/tracker/CVE-2026-8674) | MEDIUM | libc6 | Unavailable |
| [CVE-2026-86805](https://security-tracker.debian.org/tracker/CVE-2026-86805) | MEDIUM | libc6 | Unavailable |
| [CVE-2026-89092](https://security-tracker.debian.org/tracker/CVE-2026-89092) | MEDIUM | libc6 | Unavailable |
| [CVE-2026-95619](https://security-tracker.debian.org/tracker/CVE-2026-95619) | MEDIUM | libatomic1, libgcc-s1, libstdc++6 | Unavailable |
| [CVE-2026-95818](https://security-tracker.debian.org/tracker/CVE-2026-95818) | MEDIUM | libc6 | Unavailable |
| [CVE-2026-97399](https://security-tracker.debian.org/tracker/CVE-2026-97399) | LOW | libc6 | Unavailable |

Application reachability for these residual CVEs has not been established or ruled out. The service runs non-root with a read-only root filesystem, no shell or package manager, no Kubernetes permissions, authenticated fixed-path ingestion and operator-owned queries; these boundaries are not substitutes for library fixes. Continue tracking Debian stable updates. The scanner inventory does not prove absence of unrelated or embedded-code vulnerabilities. Existing direct bundled-zlib regressions remain required.

## Node 26.13.1 security maintenance

Checked 1 December 2026. The container source pin moved to [Node 26.13.1 LTS](https://nodejs.org/en/blog/release/v26.13.1), which includes upstream security fixes for HTTP, HTTP/2, TLS and other Node components. The verified builder already used 26.13.1. The runtime build verified the upstream archive checksum and applied the existing bundled-zlib backport. Both native builds required the official binary control and the patched binary regression.

Published image digests retain their original Node builds. Check the image's provenance and Node build receipt for its exact version.

## Release and runtime boundaries

**Critical Node.js advisory (CVE-2026-143945).** The v0.1.7 image ships Node.js 26.15.0. The upstream advisory identifies Node.js 26.x through 26.15.0 as affected and 26.15.1 as the first fixed version on that line. Use a patched Alert Lab artifact for new deployments or upgrades. For an existing affected deployment, verify the replacement image's Node build receipt before upgrading and follow the backup and rollback procedures. [Node.js advisory](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability) · [Upgrade and rollback](OPERATIONS.md#upgrade-rollback-and-uninstall)

Checked 18 December 2026. The v0.1.7 tag and `main` both pointed to `9cf4d47270e3b0b98c0a6fbc7852eeb06eaada74` at verification. Use the workflow commit and image digest to identify the runtime. The Node.js 26.15.1 update is tracked separately in PR #100, outside the v0.1.7 release. [v0.1.7 release](https://github.com/m1ngshum/alert-lab/releases/tag/v0.1.7) · [PR #100](https://github.com/m1ngshum/alert-lab/pull/100)

| Revision | Node runtime | Debian 13 libc6 | Delivery |
| --- | --- | --- | --- |
| [v0.1.7](https://github.com/m1ngshum/alert-lab/releases/tag/v0.1.7) at `9cf4d47` | 26.15.0 with upstream zlib fix | `2.41-12+deb13u6` | Published, [run 50261134816](https://github.com/m1ngshum/alert-lab/actions/runs/50261134816) |
| [v0.1.4](https://github.com/m1ngshum/alert-lab/releases/tag/v0.1.4) | 26.13.0 with zlib backport | `2.41-12+deb13u4` | Published release pinned by the dogfood lab |
| [Superseded v0.1.7 run](https://github.com/m1ngshum/alert-lab/actions/runs/48234291113) at `8eb3b8b` | 26.13.1 with backport | `2.41-12+deb13u6` | Cancelled before publication |
| [Superseded v0.1.6 run](https://github.com/m1ngshum/alert-lab/actions/runs/47025722809) at `e6e7703` | 26.13.1 with backport | `2.41-12+deb13u5` | Cancelled before publication |

The earlier v0.1.7 candidate used a 26.14.0 builder and compiled Node 26.13.1. That revision predates the npm archive checksum, Actions CodeQL coverage and Node 26.15.0 update. [Earlier candidate's Node source pin](https://github.com/m1ngshum/alert-lab/blob/8eb3b8b87d8f2307d7972fd08f549bd51a3ca685/runtime/node-source.json)

### Maintenance on main

- **Node.** Check the runtime source pin and local toolchain pin for the checkout you are using. The v0.1.7 release uses Node.js 26.15.0, which incorporates the upstream zlib fix that replaced the local backport. Native builds verify both `EPIPE` and `EAGAIN` against the built binary and record the results with its SHA-256. The image and release SBOM checks require those results. [Runtime source pin](runtime/node-source.json) · [Local Node pin](.node-version) · [Upstream zlib source in Node.js 26.15.0](https://github.com/nodejs/node/blob/v26.15.0/deps/zlib/gzwrite.c)
- **npm bootstrap (18 December 2026).** CI, the release workflow, and the image builder verify the npm 12.2.3 tarball against the SHA-256 in `tools.lock.json` before installation. The bootstrap installs from the verified local file with npm in offline mode and lifecycle scripts disabled. The archive also matches the registry's SHA-512 integrity value. Update the tarball URL, checksum, and `packageManager` pin together when changing npm. [npm 12.2.3 registry metadata](https://registry.npmjs.org/npm/12.2.3)
- **Debian 13 runtime packages:** `runtime/debian.json` and `scripts/runtime-libraries.py` stage the checksum-pinned Debian 13 security update `libc6` `2.41-12+deb13u6` (`amd64`/`arm64`) alongside `gcr.io/distroless/base-nossl-debian13:nonroot` and GCC runtime packages pinned at `14.2.0-19`. (`v0.1.4` shipped `libc6` `2.41-12+deb13u4` and custom Node `26.13.0`.)
- **HTTP/demo headers:** `netlify.toml` matches `server/http.mjs` and `web/index.html` with `form-action 'none'`, `script-src 'self'`, and `style-src 'self'`.

Both native image checks and Trivy gates passed on [main at 245b73d](https://github.com/m1ngshum/alert-lab/actions/runs/48936105966). The [scan policy](scripts/security-report.py) permits residual lower-severity findings without vendor fixes. Consult each artifact's own inventory for counts.

In the [release workflow](.github/workflows/release.yml), the native `verify-images` jobs create, attest and upload `scan-amd64.json`, `scan-arm64.json`, `security-amd64.md` and `security-arm64.md` as workflow artifacts before protected environment approval. Reviewers can inspect those artifacts while `publish` waits for approval. Once approved, `publish` verifies the attestations and rescans the exact native images before publishing the release assets, including the retained scan JSON and security reports.
