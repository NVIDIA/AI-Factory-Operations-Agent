# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

import gzip
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))
from fixtures import examples

from worker import copy_bound, gate, process, unpack


class Contract(unittest.TestCase):
    def execute(self, chassis="9100000012345", offset=0, extra=False, plain=False):
        with tempfile.TemporaryDirectory(dir="/work") as r:
            base = Path(r)
            samples = base / "inputs"
            examples(samples, chassis)
            if extra:
                (samples / "node2.log.gz").write_bytes(
                    (samples / "nvidia-bug-report.log.gz").read_bytes()
                )
            if plain:
                p = samples / "nvos-tech-dump.tar.gz"
                old = p.read_bytes()
                with (
                    tarfile.open(fileobj=io.BytesIO(old), mode="r:gz") as i,
                    tarfile.open(p, "w:gz") as o,
                ):
                    for m in i:
                        b = i.extractfile(m).read()
                        if m.name.endswith(".gz"):
                            m.name = m.name[:-3]
                            b = gzip.decompress(b)
                            m.size = len(b)
                        o.addfile(m, io.BytesIO(b))
            names = []
            for n, p in enumerate(sorted(samples.iterdir())):
                names.append(
                    "nvidia-bug-report.log.gz" if p.name == "node2.log.gz" else p.name
                )
                p.rename(base / f"file-{n}")
            (base / "input.json").write_text(
                json.dumps(
                    {
                        "names": names,
                        "mode": "baseline",
                        "offset": offset,
                        "window": ["2026-12-17", "2026-12-19"],
                    }
                )
            )
            result = process(base, lambda msg: None)
            for report in result["reports"]:
                p = base / "reports" / report["name"]
                self.assertEqual(p.stat().st_size, report["bytes"])
                if "correlation" in p.name and offset == 0:
                    self.assertIn("ACTIVE→DOWN x1, DOWN→INIT x0", p.read_text())
                if "compute" in p.name or "cross-node" in p.name:
                    self.assertIn("AI analysis not run", p.read_text())
            return result

    def test_all(self):
        r = self.execute()
        self.assertEqual(
            r["matches"], dict(compute=1, switch=1, available=1, offset=0, window=120)
        )
        self.assertEqual(len(r["parsers"]), 3)
        self.assertEqual(set(r["files"]), {"GPU", "NVOS", "Kubernetes", "Text", "DCGM"})
        self.assertTrue(
            {"Mount failed", "DCGM", "NVLSM", "Xid 149", "Pull policy"}
            <= {e["kind"] for e in r["evidence"]}
        )

    def test_plain_nvlsm(self):
        r = self.execute(plain=True)
        self.assertEqual(r["matches"]["switch"], 1)
        self.assertTrue(any(e["source"].endswith("/nvlsm.log") for e in r["evidence"]))

    def test_batch(self):
        r = self.execute(extra=True)
        self.assertEqual(len([p for p in r["reports"] if "compute" in p["name"]]), 2)
        self.assertEqual(
            len({e["source"] for e in r["evidence"] if e["kind"] == "Xid 149"}), 2
        )
        self.assertTrue(any("cross-node" in p["name"] for p in r["reports"]))

    def test_unverified_clock(self):
        self.assertIsNone(self.execute(offset=None)["matches"])

    def test_wrong_chassis(self):
        self.assertIsNone(self.execute(chassis="9999000012345")["matches"])

    def test_outside_window(self):
        self.assertEqual(self.execute(offset=10)["matches"]["switch"], 0)

    def test_default_disabled(self):
        self.assertFalse(gate())

    def test_archive_policy(self):
        with tempfile.TemporaryDirectory() as r:
            d = Path(r)
            for idx, f in enumerate(["../x", "/abs", "ln"]):
                with tarfile.open(d / "file", "w:gz") as t:
                    e = tarfile.TarInfo(f)
                    if f == "ln":
                        e.type = tarfile.SYMTYPE
                        e.linkname = "unknown"
                    t.addfile(e)
                case = d / ("x" + str(idx))
                case.mkdir()
                with self.assertRaisesRegex(ValueError, "Unsafe"):
                    unpack(d / "file", case, "test", [])

    def test_worker_network_guard(self):

        code = "import socket,sys; sys.path.insert(0,'worker'); from offline import block_network;block_network()\ntry:socket.socket()\nexcept PermissionError:sys.exit(0)\nsys.exit(3)"
        self.assertEqual(subprocess.run([sys.executable, "-Bc", code]).returncode, 0)

    def test_baseline_only(self):
        with tempfile.TemporaryDirectory() as path:
            d = Path(path)
            (d / "input.json").write_text('{"mode":"other"}')
            with self.assertRaisesRegex(ValueError, "analysis mode"):
                process(d, lambda _: None)

    def test_sensitive_line(self):
        from worker import excerpt

        self.assertEqual(
            excerpt("FailedMount authorization: Bearer sample"),
            "[Sensitive line hidden]",
        )

    def test_expanded_cap(self):
        with self.assertRaises(ValueError):
            copy_bound(io.BytesIO(b"x" * 20), io.BytesIO(), 10)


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
