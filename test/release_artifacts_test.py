import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

CHECK = Path(__file__).resolve().parents[1] / "scripts/check-release-artifacts.py"
REQUIRED = (
    "image-amd64.tar", "scan-amd64.json", "security-amd64.md",
    "image-sbom-amd64.cdx.json", "node-build-amd64.json", "runtime-libraries-amd64.json",
    "image-arm64.tar", "scan-arm64.json", "security-arm64.md",
    "image-sbom-arm64.cdx.json", "node-build-arm64.json", "runtime-libraries-arm64.json",
)


class ReleaseArtifactsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.download = Path(temp.name) / "verified-images"

    def check(self):
        return subprocess.run(
            [sys.executable, str(CHECK), str(self.download)],
            capture_output=True,
            text=True,
        )

    def write_complete_download(self):
        self.download.mkdir()
        for name in REQUIRED:
            (self.download / name).write_bytes(b"fixture")

    def test_zero_artifacts_reports_both_architectures(self):
        result = self.check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing or empty", result.stderr)
        for name in REQUIRED:
            self.assertIn(name, result.stderr)

    def test_each_required_file_can_block_publication(self):
        self.write_complete_download()
        for name in REQUIRED:
            with self.subTest(name=name):
                (self.download / name).unlink()
                result = self.check()
                self.assertEqual(result.returncode, 1)
                self.assertIn(name, result.stderr)
                (self.download / name).write_bytes(b"fixture")

    def test_empty_archive_is_rejected(self):
        self.write_complete_download()
        (self.download / "image-arm64.tar").write_bytes(b"")
        result = self.check()
        self.assertEqual(result.returncode, 1)
        self.assertIn("image-arm64.tar", result.stderr)

    def test_complete_download_can_proceed_to_attestation_verification(self):
        self.write_complete_download()
        result = self.check()
        self.assertEqual(result.returncode, 0, result.stderr)
