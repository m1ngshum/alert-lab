import hashlib
import io
import json
import runpy
import subprocess
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
BOOTSTRAP = ROOT / "scripts/bootstrap-npm.py"
ARCHIVE = b"pinned npm archive"
URL = "https://registry.npmjs.org/npm/-/npm-12.2.2.tgz"


class NpmBootstrapTest(unittest.TestCase):
    def setUp(self):
        lock = {"npmBootstrap": {"url": URL, "sha256": hashlib.sha256(ARCHIVE).hexdigest()}}
        lock_read = patch.object(Path, "read_text", return_value=json.dumps(lock))
        lock_read.start()
        self.addCleanup(lock_read.stop)

    def test_install_uses_only_verified_local_archive(self):
        def check_install(command, *, check):
            self.assertEqual(command[:-1], [
                "npm", "install", "--global", "--offline", "--ignore-scripts",
            ])
            self.assertTrue(check)
            archive = Path(command[-1])
            self.assertEqual(archive.read_bytes(), ARCHIVE)

        with (
            patch.object(urllib.request, "urlopen", return_value=io.BytesIO(ARCHIVE)) as download,
            patch.object(subprocess, "run", side_effect=check_install) as install,
        ):
            runpy.run_path(str(BOOTSTRAP), run_name="__main__")

        download.assert_called_once_with(URL, timeout=120)
        install.assert_called_once()
        self.assertFalse(Path(install.call_args.args[0][-1]).exists())

    def test_mismatch_stops_before_npm_runs(self):
        with (
            patch.object(urllib.request, "urlopen", return_value=io.BytesIO(ARCHIVE + b"!")),
            patch.object(subprocess, "run") as install,
            self.assertRaisesRegex(SystemExit, "npm bootstrap checksum mismatch"),
        ):
            runpy.run_path(str(BOOTSTRAP), run_name="__main__")

        install.assert_not_called()


class NpmPinTest(unittest.TestCase):
    def test_npm_tarball_matches_package_manager_version(self):
        lock = json.loads((ROOT / "tools.lock.json").read_text())
        package = json.loads((ROOT / "package.json").read_text())
        version = package["packageManager"].removeprefix("npm@")

        self.assertEqual(lock["npm"], version)
        self.assertEqual(lock["npmBootstrap"]["url"], f"https://registry.npmjs.org/npm/-/npm-{version}.tgz")
        self.assertRegex(lock["npmBootstrap"]["sha256"], r"^[0-9a-f]{64}$")
