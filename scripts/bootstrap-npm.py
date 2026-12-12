#!/usr/bin/env python3
"""Install the pinned npm CLI only after verifying its tarball."""
import hashlib
import json
import subprocess
import tempfile
import urllib.request
from pathlib import Path


def main():
    root = Path(__file__).resolve().parents[1]
    pin = json.loads((root / "tools.lock.json").read_text())["npmBootstrap"]
    with urllib.request.urlopen(pin["url"], timeout=120) as response:
        archive = response.read()
    if hashlib.sha256(archive).hexdigest() != pin["sha256"]:
        raise SystemExit("npm bootstrap checksum mismatch")

    with tempfile.TemporaryDirectory(prefix="alert-lab-npm-") as directory:
        tarball = Path(directory) / "npm.tgz"
        tarball.write_bytes(archive)
        subprocess.run(
            ["npm", "install", "--global", "--offline", "--ignore-scripts", str(tarball)],
            check=True,
        )


if __name__ == "__main__":
    main()
