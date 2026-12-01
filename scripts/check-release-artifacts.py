#!/usr/bin/env python3
"""Require the downloaded release evidence before attestation verification."""

import sys
from pathlib import Path

directory = Path(sys.argv[1])
missing = []
for architecture in ("amd64", "arm64"):
    for name in (
        f"image-{architecture}.tar",
        f"scan-{architecture}.json",
        f"security-{architecture}.md",
        f"image-sbom-{architecture}.cdx.json",
        f"node-build-{architecture}.json",
        f"runtime-libraries-{architecture}.json",
    ):
        path = directory / name
        if not path.is_file() or path.stat().st_size == 0:
            missing.append(name)

if missing:
    sys.exit(
        f"Required release artifacts are missing or empty in {directory}: "
        + ", ".join(missing)
        + ". Check the native verification uploads and their expiration for this run."
    )
