# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Local, queue-backed baseline worker. The UI never supplies code, flags or file paths."""

import datetime as dt
import gzip
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import time
import zipfile
import zlib
from dataclasses import asdict
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory

from baseline import complete
from budget import MIB, Limits, available, usage

ROOT = Path(os.getenv("MOSAIC_FILE_ROOT", "/var/run/mosaic-analysis"))
SKILLS = Path("/opt/logparser")
NV = SKILLS / "analyze-nv-bug-report/scripts"
SW = SKILLS / "nvos-tech-dump-tools-for-nmx-c/scripts/main.py"
CORR = SKILLS / "correlation-xid/scripts/correlate.py"
LIMITS = Limits.load()
MAX_ARCHIVE_MEMBERS = 4096
ZIP_INPUTS = (".log", ".txt", ".json", ".yaml", ".yml", ".gz", ".tgz")
RULES = [
    ("Xid", r"\bNVRM:\s*Xid\s*\(PCI:[^)]+\):\s*(\d+)"),
    ("Mount failed", r"\bFailedMount\b|MountVolume.SetUp failed"),
    ("Image pull", r"\b(?:ErrImageNeverPull|ErrImagePull|ImagePullBackOff)\b"),
    ("Pull policy", r'imagePullPolicy["\x27]?\s*:\s*["\x27]?Never\b'),
    ("Pending", r"\bFailedScheduling\b"),
    ("Container", r"\b(?:CrashLoopBackOff|OOMKilled)\b"),
    ("NVLSM", r"changed state from \w+ to (?:DOWN|INIT)|Invalid topology detected"),
    ("Diagnostic failure", r'["\x27]status["\x27]\s*:\s*["\x27](?:fail|warn)\b'),
    ("DCGM", r"\bDCGM\b.*\bfail(?:ed|ure)?\b"),
]
RULES = [(k, re.compile(v, re.I)) for k, v in RULES]


def gate():
    return os.getenv("MOSAIC_FILE_ANALYSIS_ENABLED", "").lower() == "true"


def write_json(p, obj):
    t = p.with_suffix(".partial")
    t.write_text(json.dumps(obj, ensure_ascii=False))
    os.replace(t, p)


def copy_bound(src, dst, remaining):
    used = 0
    while True:
        b = src.read(65536)
        if not b:
            return used
        used += len(b)
        if used > remaining:
            raise ValueError("Expanded file limit exceeded")
        dst.write(b)


def excerpt(text):
    if re.search(
        r"(?i)bearer\s|password|token|secretKeyRef|private.key|api[_-]?key|client.secret|authorization:",
        text,
    ):
        return "[Sensitive line hidden]"
    return text.strip()[:380]


def index(path, source, rows, dcgm=False):
    with path.open("r", errors="replace") as f:
        for n, line in enumerate(iter(lambda: f.readline(1024 * 1024 + 1), ""), 1):
            if len(line) > 1024 * 1024:
                raise ValueError("A source line exceeds 1 MiB")
            if len(rows) >= 160:
                return
            for name, pattern in RULES:
                m = pattern.search(line)
                if m:
                    if name == "Diagnostic failure" and dcgm:
                        name = "DCGM"
                    kind = "Xid " + m[1][:8] if name == "Xid" else name
                    rows.append(
                        {
                            "source": source,
                            "line": n,
                            "kind": kind,
                            "text": excerpt(line),
                        }
                    )
                    break


def archive_path(name):
    path = PurePosixPath(name)
    if (
        path.is_absolute()
        or ".." in path.parts
        or re.match(r"^[a-zA-Z]:", path.as_posix())
        or re.search(r"[\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]", name)
        or len(name) > 400
    ):
        raise ValueError("Unsafe archive path")
    return path


def checked_zip(stream):
    # ZipFile loads the entire directory before infolist() can check the count.
    # Use the pinned CPython reader so the same bound applies to ZIP64 directories.
    end = zipfile._EndRecData(stream)
    if not end:
        raise zipfile.BadZipFile("Missing central directory")
    if end[zipfile._ECD_SIZE] > 8 * MIB:
        raise ValueError("ZIP directory exceeds 8 MiB")
    return zipfile.ZipFile(stream)


def unpack_zip(archive, staging, source, slots, space):
    # A ZIP groups ordinary inputs. Member names are evidence labels, never disk paths.
    files = []
    skipped = 0
    seen = set()
    remaining = min(LIMITS.maxSelectedMiB * MIB, space)
    try:
        with archive.open("rb") as stream, checked_zip(stream) as bundle:
            entries = bundle.infolist()
            if len(entries) > MAX_ARCHIVE_MEMBERS:
                raise ValueError("Archive member limit exceeded")
            if sum(m.file_size for m in entries) > LIMITS.maxArchiveMiB * MIB:
                raise ValueError("ZIP expansion limit exceeded")
            for entry in entries:
                path = archive_path(entry.orig_filename)
                kind = stat.S_IFMT(entry.external_attr >> 16)
                if kind and kind != (stat.S_IFDIR if entry.is_dir() else stat.S_IFREG):
                    raise ValueError("Unsafe or unsupported ZIP member")
                if entry.flag_bits & 1:
                    raise ValueError("Use an unencrypted ZIP file.")
                if entry.is_dir():
                    continue
                if path in seen:
                    raise ValueError("Duplicate archive path")
                seen.add(path)
                if (
                    "__MACOSX" in path.parts
                    or path.name.startswith("._")
                    or path.name == ".DS_Store"
                ):
                    continue
                name = path.name.lower()
                if name.endswith(".zip"):
                    raise ValueError("Upload nested ZIP files separately.")
                if not entry.file_size or not name.endswith(ZIP_INPUTS):
                    skipped += 1
                    continue
                if entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                    raise ValueError("Use stored or deflated ZIP files.")
                if len(files) >= slots:
                    raise ValueError(
                        f"Choose at most {LIMITS.maxFiles} files including ZIP contents."
                    )
                if entry.file_size > remaining:
                    raise ValueError("ZIP content or workspace limit exceeded")
                # The batch compute parser keys reports by the immediate parent name.
                folder = staging / f"{staging.name}-{len(files) + 1:02}"
                folder.mkdir()
                target = folder / "input"
                with bundle.open(entry) as src, target.open("xb") as dst:
                    size = copy_bound(src, dst, remaining)
                if size != entry.file_size:
                    raise ValueError("Incomplete ZIP member")
                remaining -= size
                files.append((target, folder, source + " / " + entry.filename))
    except (zipfile.BadZipFile, zlib.error, EOFError, UnicodeError) as exc:
        raise ValueError("Cannot read this ZIP. Check that it is complete.") from exc
    if not files:
        raise ValueError("No supported nonempty diagnostic files in this ZIP.")
    return files, skipped


def unpack(archive, staging, source, rows, space=None):
    # Bounded two-pass expansion. Only write recognized logs and identity files.
    tar = staging / "data.tar"
    with gzip.open(archive, "rb") as src, tar.open("xb") as dst:
        outer_limit = LIMITS.maxArchiveMiB * MIB
        size = copy_bound(
            src, dst, outer_limit if space is None else min(outer_limit, space)
        )
    root = staging / "dump-root"
    remaining = LIMITS.maxSelectedMiB * MIB
    if space is not None:
        # Both a raw member and a normalized gzip copy can coexist.
        remaining = min(remaining, (space - size) // 2)
    found = 0
    with tarfile.open(tar, "r:") as tf:
        for i, m in enumerate(tf):
            if i >= MAX_ARCHIVE_MEMBERS:
                raise ValueError("Archive member limit exceeded")
            p = archive_path(m.name)
            if not (m.isdir() or m.isreg()):
                raise ValueError("Unsafe or unsupported archive member")
            if m.isdir():
                continue
            if m.size > remaining:
                raise ValueError("Archive member too large")
            name = p.name
            log = p.parent.as_posix().endswith("log/nmx/nmx-c") and re.fullmatch(
                r"(?:nvlsm|fabricmanager)\.log(?:\.\d+)?(?:\.gz)?", name
            )
            ident = any(
                p.as_posix().endswith(x)
                for x in [
                    "dump/platform.chassis-location",
                    "dump/ip.addr",
                    "etc/hostname",
                ]
            )
            if not log and not ident:
                continue
            if ident and m.size > 1024 * 1024:
                raise ValueError("Identity metadata exceeds 1 MiB")
            dest = root / p
            dest.parent.mkdir(parents=True, exist_ok=True)
            raw = staging / "member.tmp"
            with tf.extractfile(m) as stream, raw.open("wb") as out:
                if name.endswith(".gz"):
                    with gzip.GzipFile(fileobj=stream) as inner:
                        remaining -= copy_bound(inner, out, remaining)
                else:
                    remaining -= copy_bound(stream, out, remaining)
            if raw.stat().st_size == 0:
                continue
            if log:
                # Upstream discovers only *.gz for NVLSM. Keep the original member path for evidence.
                index(raw, source + " / " + m.name, rows)
                found += 1
                if not name.endswith(".gz"):
                    dest = dest.with_name(dest.name + ".gz")
            if dest.exists():
                raise ValueError("Duplicate archive path")
            if log:
                with raw.open("rb") as inp, gzip.open(dest, "xb") as out:
                    shutil.copyfileobj(inp, out)
            else:
                shutil.copyfile(raw, dest)
            raw.unlink()
            # NVLSM logs omit the year. Keep the member's original rotation time.
            if 0 < m.mtime < 4102444800:
                os.utime(dest, (m.mtime, m.mtime))
    tar.unlink()
    if not found:
        raise ValueError("No supported NVOS logs under log/nmx/nmx-c")
    return root


def invoke(script, *args):
    proc = subprocess.run(
        [sys.executable, "-B", str(script), *map(str, args)],
        timeout=LIMITS.parserTimeoutSeconds,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
        errors="replace",
        cwd=script.parent,
    )
    if proc.returncode:
        raise RuntimeError("Parser returned " + str(proc.returncode))
    return proc.stderr[-2000:]


def text_input(f, d, source, rows, space):
    with f.open("rb") as probe:
        magic = probe.read(2)
    if magic == b"\x1f\x8b":
        target = d / "expanded.log"
        with gzip.open(f, "rb") as fp, target.open("xb") as dest:
            copy_bound(fp, dest, min(LIMITS.maxExpandedMiB * MIB, space))
    else:
        target = f
    with target.open("rb") as fp:
        head = fp.read(256 * 1024)
    if b"\0" in head:
        raise ValueError("Unsupported binary input")
    header = head.decode("utf-8", "replace")
    if not re.search(r"\S", header):
        raise ValueError("No readable text")
    is_nv = bool(
        re.search(
            r"nvidia-bug-report\.(?:sh|log)|NVIDIA Driver Type Detection:|nvidia-smi --query",
            header,
            re.I,
        )
    )
    if is_nv and not re.search(
        r"(?m)^Date:|^uname:|^dmesg:|nvidia-smi --query", header
    ):
        is_nv = False
    index(target, source, rows, "dcgm" in (header + source).lower())
    if is_nv:
        nf = d / "nvidia-bug-report.log"
        if target.parent == d:
            target.rename(nf)
        else:
            if target.stat().st_size > space:
                raise ValueError("Analysis workspace limit exceeded")
            shutil.copyfile(target, nf)
        return "GPU", nf
    if "DCGM" in header.upper() or "dcgm" in source.lower():
        return "DCGM", None
    if re.search(
        r'["\x27]?kind["\x27]?\s*:\s*["\x27]?(?:Event|Pod|Deployment|Job|DaemonSet|StatefulSet|List|ConfigMap)',
        header,
    ):
        return "Kubernetes", None
    return "Text", None


def chassis(md):
    return set(
        re.findall(
            r"(?mi)^(?:\|\s*Chassis Serial Number\s*\|\s*[\x60]?|##\s+)(\d{5,})(?=[:\s\x60|-])",
            md,
        )
    )


def process(case, progress):
    job = json.loads((case / "input.json").read_text())
    if job.get("mode") != "baseline":
        raise ValueError("Choose a supported analysis mode")
    offset = job.get("offset")
    if offset is not None and (type(offset) is not int or abs(offset) > 1440):
        raise ValueError("Invalid clock offset")
    names = job["names"]
    if not (1 <= len(names) <= LIMITS.maxFiles):
        raise ValueError("Invalid file count")
    inputs = sum((case / f"file-{i}").stat().st_size for i in range(len(names)))
    if inputs > LIMITS.maxUploadMiB * MIB:
        raise ValueError("Upload limit exceeded")
    output = case / "reports"
    output.mkdir(exist_ok=False)
    rows = []
    types = []
    gpu = []
    switches = []
    notes = []
    reports = []
    commands = []

    def space():
        left = LIMITS.workMiB * MIB - usage(tmp) - usage(output)
        if left < 0:
            raise ValueError("Analysis workspace limit exceeded")
        return left

    def publish(p, kind):
        if p.stat().st_size > LIMITS.maxReportMiB * MIB:
            notes.append(
                "Report exceeds the download limit. Narrow the incident window."
            )
            return
        if p.stat().st_size > space():
            raise ValueError("Insufficient workspace for report")
        name = f"{len(reports) + 1:02}-{kind}{p.suffix}"
        shutil.copyfile(p, output / name)
        reports.append({"name": name, "bytes": p.stat().st_size})

    with TemporaryDirectory(dir=case) as rawtmp:
        tmp = Path(rawtmp)
        # Reserve one slot per upload, then charge additional files in each ZIP.
        extra_slots = LIMITS.maxFiles - len(names)
        has_text = False
        for i, name in enumerate(names):
            if (
                len(name) > 180
                or name != Path(name).name
                or any(ord(c) < 32 for c in name)
            ):
                raise ValueError("Invalid source label")
            label_source = f"[{i + 1}] {name}" if names.count(name) > 1 else name
            f = case / f"file-{i}"
            d = tmp / f"input-{i + 1:02}"
            d.mkdir()
            is_zip = name.lower().endswith(".zip")
            if is_zip:
                batch, skipped = unpack_zip(
                    f, d, label_source, extra_slots + 1, space()
                )
                extra_slots -= len(batch) - 1
                types.append(f"ZIP ({len(batch)})")
                if skipped:
                    notes.append(
                        f"File {i + 1}: skipped {skipped} empty or unsupported ZIP entries."
                    )
            else:
                batch = [(f, d, label_source)]
            for path, folder, source in batch:
                if source.lower().endswith((".tar.gz", ".tgz")):
                    switches.append(unpack(path, folder, source, rows, space()))
                    label = "NVOS"
                else:
                    label, nv = text_input(path, folder, source, rows, space())
                    if nv:
                        gpu.append(nv)
                    else:
                        has_text = True
                if not is_zip:
                    types.append(label)
        if has_text:
            notes.append(
                "Kubernetes, DCGM and plain text use local line matching only. Missing matches do not prove health."
            )
        if len(rows) >= 160:
            notes.append("Showing the first 160 matching evidence lines.")
        gpu_md = []
        sw_md = []
        if gpu:
            progress("Parsing compute nodes")
            out = tmp / "compute"
            args = ["--batch", *gpu] if len(gpu) > 1 else gpu
            invoke(NV / "analyze.py", *args, "--output-dir", out)
            commands.append("analyze-nv-bug-report")
            docs = complete(out, SKILLS, "baseline selected for this run")
            singles = [p for p in docs if p.name.endswith("-analysis-report.md")]
            if len(singles) != len(gpu):
                raise ValueError("Incomplete compute report set")
            gpu_md.extend(singles)
            for p in sorted(docs):
                publish(
                    p, "cross-node" if p.name == "cross-node-report.md" else "compute"
                )
            if not all(
                (NV / "third_party" / name).is_file()
                for name in ["nvidia_xid_analyzer.py", "Server-RAS-Catalog.xlsx"]
            ):
                notes.append(
                    "Xid deep decoding unavailable. Raw Xid events and their evidence are retained."
                )
        window = job.get("window") or []
        if window and (
            len(window) != 2
            or dt.date.fromisoformat(window[0]) > dt.date.fromisoformat(window[1])
        ):
            raise ValueError("Invalid date window")
        for j, root in enumerate(switches):
            progress("Parsing NVOS logs")
            out = tmp / f"nvos-{j}"
            flags = ["--since", window[0], "--until", window[1]] if window else []
            diagnostic = invoke(SW, root, "-o", out, *flags)
            if "Warnings:" in diagnostic:
                notes.append(
                    "NVOS parser reported warnings. Check report completeness."
                )
            commands.append("nvos-tech-dump-tools-for-nmx-c")
            md = out / "nmx_log_analysis.md"
            sw_md.append(md)
            publish(md, "fabric")
            for side in sorted(out.glob("*.csv")):
                publish(side, "fabric-events")
                notes.append(
                    "Some Fabric Manager data was moved to CSV and excluded from correlation. Narrow the date range."
                )
        matches = None
        if gpu_md and sw_md:
            left = [chassis(f.read_text()) for f in gpu_md]
            right = [chassis(f.read_text()) for f in sw_md]
            if not all(left + right) or len(set.union(*left, *right)) != 1:
                notes.append(
                    "Correlation skipped. A shared chassis serial could not be verified."
                )
            elif offset is None:
                notes.append(
                    "Correlation skipped. Confirm switch clock offset in minutes, including 0 for synchronized clocks."
                )
            else:
                progress("Matching compute and fabric timestamps")
                dest = tmp / "cross"
                # The pinned parser counts literal port transitions across the whole
                # Markdown block, including the table header. Give it a private
                # correlation-only input copy without those two header labels.
                filtered = []
                for j, md in enumerate(sw_md):
                    inp = tmp / f"corr-{j}.md"
                    text = md.read_text().replace(
                        "| ACTIVE→DOWN | DOWN→INIT |", "| down | recovery |"
                    )
                    inp.write_text(text)
                    filtered.append(inp)
                info = invoke(
                    CORR,
                    *gpu_md,
                    *filtered,
                    "-o",
                    dest,
                    "--tz-offset-minutes",
                    offset,
                    "--window-seconds",
                    120,
                )
                commands.append("correlation-xid")
                m = re.search(
                    r"Correlated (\d+) compute event\(s\); (\d+)/(\d+) switch events matched",
                    info,
                )
                if not m:
                    raise RuntimeError("Unknown correlation result format")
                matches = {
                    "compute": int(m[1]),
                    "switch": int(m[2]),
                    "available": int(m[3]),
                    "offset": offset,
                    "window": 120,
                }
                publish(dest / "correlation-xid-report.md", "correlation")
                notes.append("Time overlap is a lead. It does not establish causality.")
        if not gpu and not switches and not rows:
            notes.append("No known signatures found in the uploaded text.")
        records = {
            "files": types,
            "matches": matches,
            "evidence": rows,
            "notes": notes,
            "parsers": commands,
            "mode": "baseline",
            "dateWindow": window,
        }
        write_json(tmp / "evidence.json", records)
        publish(tmp / "evidence.json", "evidence")
    return dict(records, reports=reports)


def run_case(case):
    def progress(label):
        write_json(case / "status.json", {"state": "running", "progress": label})

    try:
        progress("Checking file contents")
        if available(case.parent, LIMITS) < LIMITS.workMiB * MIB:
            raise ValueError(
                "Insufficient disk space for analysis. Free space and retry."
            )
        result = process(case, progress)
        if not (case / "cancel").exists():
            write_json(case / "status.json", dict(result, state="ready"))
    except (Exception, SystemExit) as e:
        shutil.rmtree(case / "reports", ignore_errors=True)
        msg = (
            str(e)
            if type(e) is ValueError and not isinstance(e, UnicodeError)
            else "Unable to parse this input. Check its format and limits."
        )
        write_json(case / "status.json", {"state": "error", "error": msg[:164]})
    finally:
        for p in case.glob("file-*"):
            p.unlink(missing_ok=True)


def workspace_usage(job):
    total = 0
    for folder in job.iterdir():
        try:
            if not folder.is_symlink() and folder.is_dir():
                total += usage(folder)
        except FileNotFoundError:
            # A child can finish and remove its temporary directory between polls.
            continue
    return total


def heartbeat():
    (ROOT / "worker.ready").touch()


def run_queue():
    ROOT.mkdir(exist_ok=True, parents=True)
    # Clients use the worker's validated contract, including defaults.
    write_json(ROOT / "limits.json", asdict(LIMITS))
    while True:
        heartbeat()
        for job in sorted(ROOT.iterdir()):
            if (
                re.fullmatch(r"\.upload-[0-9a-f-]{36}", job.name)
                and not job.is_symlink()
            ):
                if time.time() - job.stat().st_mtime >= LIMITS.retentionSeconds:
                    shutil.rmtree(job, ignore_errors=True)
                continue
            if (
                not re.fullmatch(r"[0-9a-f]{32}", job.name)
                or job.is_symlink()
                or not job.is_dir()
            ):
                continue
            try:
                if (job / "cancel").exists() or time.time() - (
                    job / "input.json"
                ).stat().st_mtime >= LIMITS.retentionSeconds:
                    shutil.rmtree(job)
                    continue
                pending = job / "pending"
                if not pending.exists():
                    if (job / "active").exists():
                        (job / "active").unlink()
                        write_json(
                            job / "status.json",
                            {
                                "state": "error",
                                "error": "Worker restarted. Resubmit the source files.",
                            },
                        )
                        for p in job.glob("file-*"):
                            p.unlink(missing_ok=True)
                    continue
                pending.rename(job / "active")
                child = subprocess.Popen(
                    [sys.executable, "-B", str(Path(__file__).resolve()), job.name],
                    stdin=subprocess.DEVNULL,
                    start_new_session=True,
                )
                start = time.monotonic()
                failure = "Analysis exceeded its limits or was interrupted."
                while child.poll() is None:
                    heartbeat()
                    stopped = (job / "cancel").exists()
                    if time.monotonic() - start > LIMITS.jobTimeoutSeconds:
                        failure = "Analysis timed out."
                        stopped = True
                    elif (
                        available(ROOT, LIMITS) < 0
                        or workspace_usage(job) > LIMITS.workMiB * MIB
                    ):
                        failure = "Analysis stopped to preserve free disk space."
                        stopped = True
                    if stopped:
                        try:
                            os.killpg(child.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                        child.wait()
                        break
                    time.sleep(0.4)
                if (job / "cancel").exists():
                    shutil.rmtree(job)
                    continue
                if child.returncode != 0:
                    for sub in [job / "reports", *job.glob("tmp*")]:
                        if sub.is_dir():
                            shutil.rmtree(sub, ignore_errors=True)
                    for p in job.glob("file-*"):
                        p.unlink(missing_ok=True)
                    write_json(
                        job / "status.json",
                        {
                            "state": "error",
                            "error": failure,
                        },
                    )
                (job / "active").unlink(missing_ok=True)
            except FileNotFoundError:
                continue
        time.sleep(0.6)


if __name__ == "__main__":
    os.umask(0o077)
    if not gate():
        sys.exit(0)
    from offline import block_network

    block_network()
    if len(sys.argv) == 1:
        run_queue()
    elif re.fullmatch(r"[0-9a-f]{32}", sys.argv[1]):
        run_case(ROOT / sys.argv[1])
    else:
        sys.exit(2)
