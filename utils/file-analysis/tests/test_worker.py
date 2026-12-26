# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

import gzip
import io
import json
import os
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
import zipfile
from unittest.mock import patch
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))
from fixtures import examples

from budget import MIB, Limits, available
from worker import copy_bound, gate, process, unpack, run_case

TEST_LIMITS = {
    "maxUploadMiB": 2,
    "maxExpandedMiB": 4,
    "maxArchiveMiB": 8,
    "maxSelectedMiB": 4,
    "maxReportMiB": 2,
    "workMiB": 32,
    "queueMiB": 96,
    "reserveMiB": 16,
    "retentionSeconds": 560,
}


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


class ZipBundle(unittest.TestCase):
    def analyze(self, entries, *, copies=1, other=False, **limits):
        with tempfile.TemporaryDirectory(dir="/work") as tmp:
            case = Path(tmp)
            names = ["diagnostics.ZIP"] * copies
            for i in range(copies):
                with zipfile.ZipFile(case / f"file-{i}", "w", zipfile.ZIP_DEFLATED) as bundle:
                    for name, data in entries:
                        bundle.writestr(name, data)
            if other:
                names.append("kubelet.log")
                (case / f"file-{copies}").write_text("FailedMount\n")
            (case / "input.json").write_text(
                json.dumps(dict(names=names, mode="baseline", offset=0))
            )
            with patch("worker.LIMITS", Limits(**(TEST_LIMITS | limits))):
                run_case(case)
            self.assertFalse(list(case.glob("file-*")))
            self.assertFalse(list(case.glob("tmp*")))
            status = json.loads((case / "status.json").read_text())
            if status["state"] == "error":
                self.assertFalse((case / "reports").exists())
            return status

    def test_mixed_batch_preserves_evidence_and_correlation(self):
        with tempfile.TemporaryDirectory() as tmp:
            samples = Path(tmp)
            examples(samples)
            entries = [
                ("node/" + p.name, p.read_bytes())
                for p in sorted(samples.iterdir())
                if p.name != "kubelet.log"
            ]
        entries.extend(
            [
                ("node/", b""),
                ("__MACOSX/node/._events.json", b"\0metadata"),
                ("node/extra.png", b"\0image"),
            ]
        )
        result = self.analyze(entries, other=True)
        self.assertEqual(result["state"], "ready", result.get("error"))
        self.assertEqual(result["files"], ["ZIP (5)", "Text"])
        self.assertEqual(result["matches"]["switch"], 1)
        self.assertEqual(len(result["reports"]), 4)
        sources = {e["source"] for e in result["evidence"]}
        self.assertIn("diagnostics.ZIP / node/events.json", sources)
        self.assertIn("diagnostics.ZIP / node/nvidia-bug-report.log.gz", sources)
        self.assertIn("kubelet.log", sources)

    def test_two_bundles_with_the_same_compute_filename(self):
        with tempfile.TemporaryDirectory() as tmp:
            samples = Path(tmp)
            examples(samples)
            node = samples / "nvidia-bug-report.log.gz"
            result = self.analyze([(node.name, node.read_bytes())], copies=2)
        self.assertEqual(result["state"], "ready", result.get("error"))
        self.assertEqual(sum("compute" in r["name"] for r in result["reports"]), 2)
        self.assertEqual(len({e["source"] for e in result["evidence"]}), 2)

    def test_reject_invalid_members_without_publishing_partial_results(self):
        link = zipfile.ZipInfo("link.log")
        link.external_attr = stat.S_IFLNK << 16
        for name in [
            "../a.log", "/a.log", "C:/a.log", "dir\\a.log", link, "a/./b.log", "more.zip"
        ]:
            with self.subTest(name=name):
                result = self.analyze([("a/b.log", b"FailedMount\n"), (name, b"text")])
                self.assertEqual(result["state"], "error")
        for entries in [[], [("empty.log", b"")], [("image.png", b"image")]]:
            with self.subTest(entries=entries):
                self.assertIn("No supported", self.analyze(entries)["error"])

    def test_zip_shares_limits_with_other_inputs(self):
        part = b"x" * (MIB // 2) + b"\n"
        entries = [("one.log", part), ("two.log", part)]
        for key in ["maxArchiveMiB", "maxSelectedMiB"]:
            with self.subTest(key=key):
                self.assertIn("limit", self.analyze(entries, **{key: 1})["error"])
        self.assertIn("file", self.analyze(entries, other=True, maxFiles=2)["error"])
        compressed = gzip.compress(part * 2)
        result = self.analyze([("report.log.gz", compressed)], maxExpandedMiB=1)
        self.assertIn("Expanded file limit", result["error"])


class Budgets(unittest.TestCase):
    def test_relationships(self):
        for values in [
            {"maxFiles": True},
            {"maxUploadMiB": "1Gi"},
            {"maxFiles": 0},
            {"maxUploadMiB": 1024, "queueMiB": 1024},
            {"workMiB": 703},
            {"retentionSeconds": 360},
            {"parserTimeoutSeconds": 361},
            {"reserveMiB": 0},
        ]:
            with self.subTest(values=values), self.assertRaises(ValueError):
                Limits(**values)
        self.assertEqual(Limits(queueMiB=1216).queueMiB, 1216)
        with patch.dict(os.environ, MOSAIC_FILE_ANALYSIS_LIMITS='{"wrong": 1}'):
            with self.assertRaises(ValueError):
                Limits.load()

    def test_backing_filesystem_and_retained_jobs(self):
        with tempfile.TemporaryDirectory() as folder, patch("budget.os.statvfs") as fs:
            root = Path(folder)
            fs.return_value.f_frsize = 4096
            fs.return_value.f_bavail = (1024 * MIB) // 4096
            policy = Limits()
            self.assertEqual(available(root, policy), 896 * MIB)
            # Raising the declared quota cannot make the real volume larger.
            job = root / ("a" * 32)
            job.mkdir()
            (job / "file-0").write_text("synthetic")
            run_case(job)
            self.assertIn(
                "disk space", json.loads((job / "status.json").read_text())["error"]
            )
            self.assertFalse((job / "file-0").exists())
            fs.return_value.f_bavail *= 100
            with (job / "report").open("wb") as report:
                report.truncate(1024 * MIB)
            self.assertLessEqual(available(root, policy), 896 * MIB)

    def test_custom_input_limits(self):
        with (
            tempfile.TemporaryDirectory() as folder,
            patch(
                "worker.LIMITS", Limits(maxFiles=1, maxUploadMiB=1, maxExpandedMiB=1)
            ),
        ):
            job = Path(folder)
            manifest = job / "input.json"
            manifest.write_text(
                json.dumps(dict(mode="baseline", names=["a.log", "b.log"]))
            )
            with self.assertRaisesRegex(ValueError, "file count"):
                process(job, lambda _: None)
            manifest.write_text(json.dumps(dict(mode="baseline", names=["a.log.gz"])))
            file = job / "file-0"
            file.write_bytes(b"x" * (MIB + 1))
            with self.assertRaisesRegex(ValueError, "Upload limit"):
                process(job, lambda _: None)
            file.write_bytes(gzip.compress(b"x" * (MIB + 1)))
            with self.assertRaisesRegex(ValueError, "Expanded file"):
                process(job, lambda _: None)

    def test_staging_ownership_handoff(self):
        from budget import usage

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            staging = root / (".upload-" + "a" * 36)
            staging.mkdir()
            scan = os.scandir

            def guarded(path):
                if path != root:
                    raise PermissionError()
                return scan(path)

            with patch("budget.os.scandir", side_effect=guarded):
                self.assertEqual(usage(root), 0)
                staging.rename(root / ("b" * 32))
                with self.assertRaises(PermissionError):
                    usage(root)

    def test_archive_and_selected_budget(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            archive = base / "test.tar.gz"
            with tarfile.open(archive, "w:gz") as packed:
                data = b"a" * (MIB + 1)
                row = tarfile.TarInfo("switch/log/nmx/nmx-c/nvlsm.log")
                row.size = len(data)
                packed.addfile(row, io.BytesIO(data))
            for key, reason in [
                ("maxArchiveMiB", "Expanded file"),
                ("maxSelectedMiB", "member too large"),
            ]:
                staging = base / key
                staging.mkdir()
                with patch("worker.LIMITS", Limits(**{key: 1})):
                    with self.assertRaisesRegex(ValueError, reason):
                        unpack(archive, staging, "test", [])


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
                MOSAIC_FILE_ANALYSIS_LIMITS=json.dumps(TEST_LIMITS),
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
                policy = json.loads((root / "limits.json").read_text())
                self.assertEqual(policy["maxUploadMiB"], 2)
                self.assertEqual(policy["retentionSeconds"], 560)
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
