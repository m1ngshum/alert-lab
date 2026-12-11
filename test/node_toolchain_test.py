import json
import re
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


class NodeToolchainTest(unittest.TestCase):
    def test_runtime_and_toolchain_pins_match(self):
        pin = json.loads((ROOT / "runtime/node-source.json").read_text())
        version = pin["version"]
        self.assertEqual(pin["url"], f"https://nodejs.org/dist/v{version}/node-v{version}.tar.xz")
        self.assertRegex(pin["sha256"], r"^[a-f0-9]{64}$")
        self.assertEqual((ROOT / ".node-version").read_text().strip(), version)
        self.assertEqual(json.loads((ROOT / "tools.lock.json").read_text())["node"], version)

        version_pattern = re.escape(version)
        self.assertRegex(
            (ROOT / "Dockerfile").read_text(),
            rf"(?m)^FROM node:{version_pattern}-trixie-slim@sha256:[a-f0-9]{{64}} AS node-build$",
        )
        self.assertIn(f'NODE_VERSION = "{version}"', (ROOT / "netlify.toml").read_text())
        for workflow in ("ci", "release"):
            with self.subTest(workflow=workflow):
                workflow_text = (ROOT / f".github/workflows/{workflow}.yml").read_text()
                self.assertEqual(re.findall(r"\bnode-version: '([^']+)'", workflow_text), [version])
