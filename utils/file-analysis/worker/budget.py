# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Queue limits shared by the parser and its authenticated client."""

import json
import os
from dataclasses import dataclass, field, fields
from pathlib import Path

MIB = 1024 * 1024


def bound(value, minimum, maximum):
    return field(default=value, metadata={"minimum": minimum, "maximum": maximum})


@dataclass(frozen=True)
class Limits:
    # Names are the wire format of modules.ui.fileAnalysis.limits.
    maxFiles: int = bound(8, 1, 32)
    maxUploadMiB: int = bound(64, 1, 8192)
    maxExpandedMiB: int = bound(128, 1, 32768)
    maxArchiveMiB: int = bound(256, 1, 32768)
    maxSelectedMiB: int = bound(192, 1, 32768)
    maxReportMiB: int = bound(32, 1, 1024)
    parserTimeoutSeconds: int = bound(150, 1, 7200)
    jobTimeoutSeconds: int = bound(360, 1, 86400)
    retentionSeconds: int = bound(3600, 1, 604800)
    maxJobs: int = bound(24, 1, 128)
    queueMiB: int = bound(2048, 64, 1048576)
    workMiB: int = bound(1024, 1, 262144)
    reserveMiB: int = bound(128, 16, 262144)

    def __post_init__(self):
        for item in fields(self):
            value = getattr(self, item.name)
            lo, hi = item.metadata["minimum"], item.metadata["maximum"]
            if type(value) is not int or not lo <= value <= hi:
                raise ValueError(f"{item.name} must be an integer in [{lo}, {hi}]")
        if (
            not self.parserTimeoutSeconds
            <= self.jobTimeoutSeconds
            < self.retentionSeconds
        ):
            raise ValueError(
                "Require parserTimeoutSeconds <= jobTimeoutSeconds < retentionSeconds"
            )
        if self.queueMiB < self.maxUploadMiB + self.workMiB + self.reserveMiB:
            raise ValueError("queueMiB must cover upload, workspace and reserve")
        staging = max(
            self.maxUploadMiB,
            self.maxExpandedMiB,
            self.maxArchiveMiB + 2 * self.maxSelectedMiB,
        )
        if self.workMiB < staging + 2 * self.maxReportMiB:
            raise ValueError(
                "workMiB cannot hold the largest staged input and report copies"
            )

    @classmethod
    def load(cls):
        data = json.loads(os.environ.get("MOSAIC_FILE_ANALYSIS_LIMITS", "{}"))
        if not isinstance(data, dict) or data.keys() - {f.name for f in fields(cls)}:
            raise ValueError("Expected known file-analysis limit keys")
        return cls(**data)


def usage(path: Path) -> int:
    """Count queue files without crossing symbolic links, even while jobs complete."""
    size = 0
    with os.scandir(path) as entries:
        for entry in entries:
            try:
                if entry.is_dir(follow_symlinks=False):
                    size += usage(Path(entry.path))
                else:
                    stat = entry.stat(follow_symlinks=False)
                    size += max(stat.st_size, stat.st_blocks * 512)
            except FileNotFoundError:
                continue
            except PermissionError:
                # The client creates staging directories before transferring ownership.
                # Until then its admission check accounts for the incoming body.
                if not entry.name.startswith(".upload-"):
                    raise
    return size


def available(root: Path, limits: Limits) -> int:
    # A filesystem can be much larger than the pod's emptyDir quota.
    disk = os.statvfs(root)
    physical = disk.f_bavail * disk.f_frsize
    quota = limits.queueMiB * MIB - usage(root)
    return min(physical, quota) - limits.reserveMiB * MIB
