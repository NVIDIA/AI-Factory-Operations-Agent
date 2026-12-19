# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Small deterministic inputs. No customer data."""

import gzip
import io
import json
import tarfile
from pathlib import Path


def examples(root: Path, chassis="9100000012345"):
    root.mkdir(parents=True, exist_ok=True)
    node = """nvidia-bug-report.log
Date: Fri Dec 18 17:01:22 UTC 2026
uname: Linux gpu-test-04 6.8.0
___________________________________________
nvidia-smi --query
GPU 00000000:82:00.0
    Product Name                       : NVIDIA TEST GPU
    Serial Number                      : SAMPLE04
    GPU UUID                           : GPU-e0000000-2222-3333-4444-555555555555
    Chassis Serial Number              : 9100000012345
    Slot Number                        : 3
___________________________________________
/var/log/messages
Dec 18 16:02:11 gpu-test-04 kernel: NVRM: Xid (PCI:0000:82:00): 149, NVLink link down [synthetic]
___________________________________________
dmesg:
[ 2000.000000] Kernel test complete
___________________________________________
"""
    (root / "nvidia-bug-report.log.gz").write_bytes(
        gzip.compress(node.encode(), mtime=0)
    )
    with tarfile.open(root / "nvos-tech-dump.tar.gz", "w:gz") as t:
        for path, content in [
            (
                "dump/platform.chassis-location",
                f"chassis-sn {chassis}\nslot-number 9\n",
            ),
            ("etc/hostname", "switch-test-09\n"),
            (
                "log/nmx/nmx-c/nvlsm.log.gz",
                "Dec 18 16:02:17 000123 [A1] 0x01 -> osm_spst_rcv_process: Switch 0xabcdefabcdef1234 MF01;lab:Switch01 port 17 (swid) changed state from ACTIVE to DOWN\n",
            ),
        ]:
            x = tarfile.TarInfo("switch-09/" + path)
            b = (
                gzip.compress(content.encode(), mtime=0)
                if path.endswith(".gz")
                else content.encode()
            )
            x.size = len(b)
            x.mtime = 1797609600
            t.addfile(x, io.BytesIO(b))
    (root / "events.json").write_text(
        json.dumps(
            {
                "kind": "EventList",
                "items": [
                    {
                        "kind": "Event",
                        "lastTimestamp": "2026-12-18T16:05:59Z",
                        "involvedObject": {"kind": "Pod", "name": "trainer-8"},
                        "reason": "FailedMount",
                        "message": 'MountVolume.SetUp failed: secret "train-ca" not found',
                    }
                ],
            },
            indent=2,
        )
    )
    (root / "deployment.yaml").write_text(
        "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: trainer\nspec:\n  template:\n    spec:\n      containers:\n      - name: trainer\n        image: trainer:local\n        imagePullPolicy: Never\n"
    )
    (root / "dcgm-diag.json").write_text(
        '{"DCGM GPU Diagnostic":{"test_categories":[{"tests":[{"name":"PCIe", "results":[{"gpu_ids":"0","status":"Fail"}]}]}]}}\n'
    )
    (root / "kubelet.log").write_text(
        "2026-12-18T16:05:59Z kubelet [trainer-8] FailedMount secret train-ca not found\n"
    )


if __name__ == "__main__":
    examples(Path("/work/demo"))
