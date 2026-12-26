# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Verify the unpacked upstream tree, including file names and license."""

import ctypes
import hashlib
import sys
from pathlib import Path

import markdown

ctypes.CDLL("libseccomp.so.2")
root = Path(sys.argv[1])
digest = hashlib.sha256()
for path in sorted(root.rglob("*")):
    if path.is_symlink():
        sys.exit("Symlinks are not supported")
    if path.is_file():
        checksum = hashlib.sha256(path.read_bytes()).hexdigest()
        digest.update(f"{path.relative_to(root)} {checksum}\n".encode())
if (
    digest.hexdigest()
    != "d082737f8d4b98013e55c98a2367977d71b2b9abd100b3c9ad40a90a8276c7e4"
):
    sys.exit(
        "Expected LogParserSkill revision 6f4f86d1d3670ce67d519128ae22ebb6174abcd5"
    )
if markdown.__version__ != "3.5.2":
    sys.exit("Expected Markdown 3.5.2")
