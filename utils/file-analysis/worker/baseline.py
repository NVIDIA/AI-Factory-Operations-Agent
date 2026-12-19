# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Finish baseline reports without invoking any model."""

import sys
from pathlib import Path


def complete(report_dir: Path, skills: Path, reason: str):
    sys.path.insert(0, str(skills / "analyze-nv-bug-report/scripts"))
    from nvbug_report.html_renderer import write_sidecar_html

    docs = list(report_dir.glob("*-analysis-report.md")) + list(
        report_dir.glob("cross-node-report.md")
    )
    if not docs:
        raise ValueError("No compute reports")
    for p in docs:
        text = p.read_text()
        if "### AI Deep Analysis" not in text:
            suffix = (
                "\n\n### AI Deep Analysis\n\n> **AI analysis not run** — "
                + reason
                + ". This report contains only\n"
                "> \x60analyze.py\x60's deterministic Critical/Warning/OK baseline; no AI synthesis was\n"
                "> performed, and the entries above have not been audited for unsupported health\n"
                "> claims. To add it later, ask for the AI analysis on this report.\n"
            )
            text = text.rstrip() + suffix
            p.write_text(text)
        if "AI analysis not run" not in text:
            raise ValueError("Missing baseline label")
        html = write_sidecar_html(
            str(p),
            text,
            kind="cross_node" if p.name.startswith("cross-node") else "per_node",
        )
        if not html or "AI analysis not run" not in Path(html).read_text():
            raise ValueError("Missing HTML baseline label")
    return docs
