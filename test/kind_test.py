import json
import runpy
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/kind-test.py"


class KindTest(unittest.TestCase):
    def test_image_override_and_cleanup_after_failed_install(self):
        for reference, expected in [
            ("alert-lab:local", {"repository": "alert-lab", "tag": "local", "digest": ""}),
            ("lab@sha256:" + "a" * 64, {"repository": "lab", "digest": "sha256:" + "a" * 64}),
        ]:
            with self.subTest(reference=reference):
                commands = []
                values = {}

                def run(command, **kwargs):
                    commands.append(command)
                    if command[0] == "helm":
                        values.update(json.loads(Path(command[command.index("-f") + 1]).read_text()))
                        raise subprocess.CalledProcessError(1, command)

                with patch.object(sys, "argv", [str(SCRIPT), "--image", reference]), \
                     patch.object(subprocess, "run", side_effect=run), \
                     self.assertRaises(subprocess.CalledProcessError):
                    runpy.run_path(str(SCRIPT))

                create, delete = commands[0], commands[-1]
                self.assertEqual(create[:3], ["kind", "create", "cluster"])
                self.assertEqual(delete[:3], ["kind", "delete", "cluster"])
                for flag in ("--name", "--kubeconfig"):
                    self.assertIn(flag, delete)
                    self.assertEqual(delete[delete.index(flag) + 1], create[create.index(flag) + 1])
                self.assertEqual(values["image"], expected)
