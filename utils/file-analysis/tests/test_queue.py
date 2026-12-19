# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Exercise the real worker loop using a disposable queue and synthetic files."""

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from fixtures import examples


class Queue(unittest.TestCase):
    def test_lifecycle(self):
        with tempfile.TemporaryDirectory(dir="/work") as tmp:
            root = Path(tmp)
            folder = root / ("a" * 32)
            folder.mkdir()
            samples = root / "samples"
            examples(samples)
            names = []
            for i, src in enumerate(sorted(samples.iterdir())):
                names.append(src.name)
                src.rename(folder / f"file-{i}")
            (folder / "input.json").write_text(
                json.dumps(dict(names=names, mode="baseline", offset=0, window=[]))
            )
            (folder / "pending").touch()
            env = dict(
                os.environ,
                MOSAIC_FILE_ANALYSIS_ENABLED="true",
                MOSAIC_FILE_ROOT=str(root),
            )
            child = subprocess.Popen([sys.executable, "-B", "worker.py"], env=env)
            try:
                for _ in range(300):
                    self.assertIsNone(child.poll())
                    status = folder / "status.json"
                    if (
                        status.exists()
                        and json.loads(status.read_text())["state"]
                        in ("error", "ready")
                        and not (folder / "active").exists()
                    ):
                        break
                    time.sleep(0.1)
                self.assertTrue((root / "worker.ready").exists())
                result = json.loads(status.read_text())
                self.assertEqual(result["state"], "ready")
                self.assertEqual(result["matches"]["switch"], 1)
                self.assertEqual(len(result["reports"]), 4)
                self.assertFalse(list(folder.glob("file-*")))
                (folder / "cancel").touch()
                for _ in range(50):
                    if not folder.exists():
                        break
                    time.sleep(0.1)
                self.assertFalse(folder.exists())
            finally:
                child.terminate()
                child.wait(timeout=5)


if __name__ == "__main__":
    unittest.main(verbosity=2)
