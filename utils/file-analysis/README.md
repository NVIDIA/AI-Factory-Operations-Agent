---
orphan: true
---

# Optional diagnostic file adapter

This adapter runs the [LogParserSkill scripts at a fixed revision](https://github.com/congliangx/LogParserSkill/tree/6f4f86d1d3670ce67d519128ae22ebb6174abcd5) against a private, temporary directory. Its results are baseline reports and line-level leads for a human reviewer. It makes no model or cluster API calls.

![Offline diagnostics and authorization flow](flow.svg)

## Build the worker

Use a clean directory at `utils/file-analysis` with Python, pip, Docker, tar and the GitHub CLI. The context deliberately excludes this repository's frontend clients, fixtures and any local settings. Review the pinned project's [license](https://github.com/congliangx/LogParserSkill/blob/6f4f86d1d3670ce67d519128ae22ebb6174abcd5/LICENSE) and the [third-party asset instructions](https://github.com/congliangx/LogParserSkill/blob/6f4f86d1d3670ce67d519128ae22ebb6174abcd5/analyze-nv-bug-report/scripts/third_party/README.md) before building. The image copies the public tree and its license, and checks its file manifest before use. No decoder or catalog is distributed here.

```sh
set -eu
revision=6f4f86d1d3670ce67d519128ae22ebb6174abcd5
mkdir vendor
mkdir vendor/logparser vendor/python
gh api "repos/congliangx/LogParserSkill/tarball/$revision" >vendor/source.tar.gz
tar -xzf vendor/source.tar.gz --strip-components 1 -C vendor/logparser
python3 -m pip install --target vendor/python --only-binary=:all: --no-compile --no-deps --require-hashes -r requirements.txt
docker pull python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
docker build --network=none --pull=false -t file-analysis:local .
```

The pinned scripts need Markdown for HTML sidecars. The adapter exposes only Markdown, JSON and any CSV overflow reports. An absent optional Xid decoder is explicitly reported. Raw Xid events can still be indexed. The adapter does not install software at runtime. The worker requires Linux with libseccomp and fails closed if socket filtering cannot be installed.

## Test without a UI or a cluster

This runs both the parser tests and a real job through the queue, including raw-file removal and explicit cancellation. All files are synthetic. The test mount is read-only.

```sh
docker run --rm --network none --read-only --cap-drop=ALL \
  --security-opt=no-new-privileges --tmpfs /tmp:rw,size=96m --tmpfs /work:rw,size=128m \
  --user "$(id -u):$(id -g)" -v "$PWD/tests:/tests:ro" \
  --entrypoint python -e PYTHONPATH=/code:/opt/vendor file-analysis:local \
  -B -m unittest discover -s /tests -v
```

The sample compute Xid occurs at 16:02:11 and a switch port goes down at 16:02:17 on the same chassis. With a confirmed zero-minute correction one switch event matches. With a ten-minute correction zero events match. Without an offset or a verified shared chassis the worker skips correlation. A match is a timing lead only. The pinned NVLSM parser expects gzip members. The adapter normalizes plain members and keeps the original evidence path. For correlation only it removes transition names from the table header to avoid counting the headings as incidents.

## Deployment contract

The chart defaults to `modules.ui.fileAnalysis.enabled=false`. This advanced UI setting is for compatible clients with a local queue. The standard installation builder leaves it off. A client image must implement authenticated uploads, authorization of reads and deletions, and safe attachment downloads. **Enabling the chart option alone does not add controls to an arbitrary UI image.** Set `mosaicUi.image` to a compatible build and choose a worker image available on the target cluster. Only one UI replica is supported because files stay in an emptyDir.

```yaml
modules:
  ui:
    fileAnalysis:
      enabled: true
      image: registry.example.org/operations/file-analysis:1
      imagePullPolicy: IfNotPresent
```

For example, from the repository root with chart dependencies installed, render and test the option as follows.

```sh
helm lint helm/mosaic-stack
helm template mosaic helm/mosaic-stack --show-only templates/mosaic-ui.yaml \
  --set modules.ui.fileAnalysis.enabled=true \
  --set modules.ui.fileAnalysis.image=registry.example.org/operations/file-analysis:1
node --test helm/mosaic-stack/tests/file-analysis.test.mjs
```

Disabling the option on the next upgrade removes the worker, both scratch volumes, the UI mount and the enable flag. A pod replacement discards jobs and results. Export evidence before upgrades. By default the chart limits the shared directory to 2 GiB and worker scratch to 128 MiB. The parser runs as UID 10001 with a read-only root filesystem, no added capabilities, no service-account token, and no audit or research volume.

## File and storage limits

Configure `modules.ui.fileAnalysis.limits` using unquoted positive integers. The chart passes this policy to the parser through `MOSAIC_FILE_ANALYSIS_LIMITS`. The worker validates it again and atomically publishes the effective values in `limits.json` beside `worker.ready`. A compatible client reads this file for admission, visible size limits, download bounds and result expiry. Reject uploads if the policy is missing or invalid. Update both images when introducing this contract.

| Setting | Default | Range | Scope |
| --- | ---: | ---: | --- |
| `maxFiles` | 8 | 1–32 | Files per upload, counting each supported file inside a ZIP instead of the ZIP itself. |
| `maxUploadMiB` | 64 | 1–8192 | Combined bytes as received, including all files. |
| `maxExpandedMiB` | 128 | 1–32768 | Expanded size per gzip text file. |
| `maxArchiveMiB` | 256 | 1–32768 | Total expanded entry sizes per ZIP or expanded tar stream per NVOS archive. |
| `maxSelectedMiB` | 192 | 1–32768 | Selected member contents per ZIP or NVOS archive. |
| `maxReportMiB` | 32 | 1–1024 | Per downloadable report. |
| `parserTimeoutSeconds` | 150 | 1–7200 | Each parser call. |
| `jobTimeoutSeconds` | 360 | 1–86400 | Entire job once processing starts. |
| `retentionSeconds` | 3600 | 1–604800 | Starts when the upload is enqueued. |
| `maxJobs` | 24 | 1–128 | Queued, active and retained jobs combined. |
| `queueMiB` | 2048 | 64–1048576 | Shared emptyDir quota, including retained jobs. |
| `workMiB` | 1024 | 1–262144 | Combined expansion, intermediate and report space for the active job. |
| `reserveMiB` | 128 | 16–262144 | Space kept free on both the volume and its backing filesystem. |

The following override uses a 256 MiB upload ceiling, seven files and a 30-minute retention period. Apply it to an enabled installation with compatible images. Size settings are in MiB (1,048,576 bytes). Check any ingress or reverse-proxy request limits, including multipart overhead.

```yaml
modules:
  ui:
    fileAnalysis:
      limits:
        maxFiles: 7
        maxUploadMiB: 256
        retentionSeconds: 1800
```

Helm checks that the parser timeout fits inside the job timeout and that retention exceeds the job timeout. It also checks these two storage requirements.

```text
minimum queueMiB = maxUploadMiB + workMiB + reserveMiB
minimum workMiB  = max(maxUploadMiB, maxExpandedMiB, maxArchiveMiB + 2 × maxSelectedMiB)
                   + 2 × maxReportMiB
```

The workspace covers a staged file, simultaneous raw and normalized NVOS data, report generation and copies. Multiple files share this workspace. An unusually large batch may need to be split even if each file fits separately. The queue holds the uploads, active workspace and retained results. With 1024 MiB of uploads, 1024 MiB of workspace and 128 MiB held free, a 1024 MiB queue fails the queue check (2176 MiB required). A workspace of 1024 MiB also cannot hold the largest input plus report copies in this example. For a 1024 MiB queue with otherwise default settings, use `workMiB: 768` and keep the 64 MiB upload ceiling.

The backing filesystem can report more or less space than the volume quota. Before writing data, compare the incoming bytes plus the workspace and reserve against the smaller of the queue's remaining budget and the filesystem's available bytes. Account for existing uploads and retained jobs, serialize admissions and check again during streaming. The worker checks capacity on job start and watches usage while the parser runs. Its checks are sampled, so leave headroom for other writers. A size limit on an emptyDir does not reserve storage on the node. If the queue is full, delete obsolete results or wait for expiry. If the disk is too small, reduce the limits or provide more storage.

## Queue interface

The worker starts only when `MOSAIC_FILE_ANALYSIS_ENABLED=true`. Both processes use `/var/run/mosaic-analysis` by default. `MOSAIC_FILE_ROOT` overrides the path for isolated tests. This is a trusted local filesystem interface. Never expose the directory as a static site or let a remote caller supply a path.

1. The host validates a signed session and write origin. Bind an unguessable 32-character lowercase hex job ID to a login and chat. Check ownership and expiry on each read, download or deletion. Reuse the ID for retries of the same upload. Reject a stale `worker.ready` heartbeat (15 seconds), bound concurrent requests and cap retained jobs.
2. Build a private staging directory on the same filesystem. Write input bytes to `file-0`, `file-1`, etc., the manifest to `input.json`, an optional initial `status.json` with state `queued`, and an empty file named `pending`. Use mode 0700 on directories and 0600 on files. Give the worker ownership, for example by running the client as UID 10001 or changing ownership from a privileged writer. Atomically rename the folder to the job ID. No request may specify a script, command or output path.
3. The worker claims `pending` by renaming it to `active`. Poll `status.json` for `running`, `ready` or `error`. A ready status contains `files`, `parsers`, `evidence`, `notes`, `matches`, `mode`, `dateWindow` and `reports`. Each evidence row has a source label, 1-based line number, signal kind and short excerpt. Input order maps the source type list to the manifest. Duplicate names get an ordinal in evidence. A null match is different from a completed correlation with zero hits.
4. Limit downloads to advertised regular files under `reports/`, reject links, and serve as attachments. Treat all log-derived text, Markdown and spreadsheet cells as untrusted. Avoid inline HTML, formula execution and model prompts containing raw inputs. Basic sensitive-line filtering is best effort. Reports may contain operational identifiers.
5. To cancel, create `cancel` in the job directory and revoke access immediately. The worker checks during processing, removes inputs on completion or failure, and sweeps cancelled and expired jobs. Enforce the configured expiry at the client even if the worker is busy. A worker restart marks an interrupted job as failed.

Example manifest for a pair of synchronized systems

```json
{
  "mode": "baseline",
  "names": ["nvidia-bug-report.log.gz", "nvos-tech-dump.tar.gz"],
  "offset": 0,
  "window": ["2026-12-17", "2026-12-19"]
}
```

Use `null` for an unconfirmed offset. The signed offset in minutes is added to switch time and is limited to ±1440. An empty date array leaves the NVOS window unrestricted. Use two ordered ISO dates for a specific NVOS window.

Clients can submit a `.zip` as one input without unpacking it. The worker accepts stored or deflated `.log`, `.txt`, `.json`, `.yaml`, `.yml`, `.gz` and `.tgz` files in subdirectories. Gzip text and NVOS `.tar.gz` or `.tgz` members follow the same parsing, expansion, clock and date rules as separate uploads. A ZIP contributes one `ZIP (count)` entry to `files`; evidence identifies both the original upload and the member path. Empty and unrelated files are skipped. A ZIP with no usable files fails the job.

| Input or resource | Default limit or behavior |
| --- | --- |
| Batch | 1–8 files, 64 MiB combined input |
| ZIP | 4096 entries, 8 MiB central directory, 256 MiB expanded, 192 MiB selected. Reject encrypted or nested ZIPs, unsafe or duplicate paths, links and special files. Member names are labels, not extraction paths. |
| Plain logs, YAML and JSON | UTF-8 line matching for common Kubernetes, GPU and DCGM signals. No evaluation of configuration or inference of cluster health |
| Compressed text | 128 MiB expanded per input, 1 MiB per line |
| NVOS tar.gz or tgz | 256 MiB outer expansion, 4096 members, 192 MiB selected content per archive, 1 MiB per identity file. Reject special files, unsafe paths and duplicate destinations |
| Compute | NVIDIA bug reports, including multiple nodes, run through the pinned compute parser |
| Evidence | First 160 matching lines across inputs, excerpts up to 380 characters. The line index is independent of the NVOS time filter |
| Reports | 32 MiB per downloadable report. Fabric CSV overflow is excluded from correlation and flagged |
| Execution | 150 seconds per parser call, 360 seconds per job. A single worker processes one job at a time |
