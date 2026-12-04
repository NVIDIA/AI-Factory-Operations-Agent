---
name: mosaic-artifacts
description: Publish downloadable file artifacts (.md, .html, .csv, .json, .txt, .yaml, .svg, .png, .pdf) and manage scheduled reports with OpenClaw native cron.
---

# Generic Artifacts and Scoped Scheduling

When `modules.artifacts.enabled` or `modules.scheduling.enabled` is configured, MOSAIC provides scoped capabilities without enabling infrastructure mutations (`run_kubectl_admin`, mutating SSH, or `bcm_execute_cmsh_admin`):

- **`artifact_write` / `artifact_list`** (`artifact` capability): Persist downloadable files on the OpenClaw PVC and return their Gateway URLs under the configured `publicBaseUrl`. Markdown (`.md`) files automatically receive a companion `.html` preview.
- **`cron`** (`schedule` capability): OpenClaw's native scheduler (`action: "add" | "list" | "update" | "remove" | "run"`). Scheduled isolated runs inherit `read` and `artifact` scope only and cannot recursively modify schedules or perform infrastructure edits.

## Guidelines

1. Whenever a user requests a report, export, or diagnostic summary as a file, collect live evidence first, save it via `artifact_write` with a descriptive filename containing cluster and timestamp (for example `cluster-health-report_<cluster>_YYYY-MM-DD_HHMM.md`), and include the returned `previewUrl`, `url`, and `archiveIndexUrl` in the response.
2. Whenever an authorized operator asks to schedule a recurring report, use `cron(action="add")` with `enabled: true`, `sessionTarget: "isolated"`, and `delivery: { mode: "announce", channel: "<channel>", to: "<target>" }` targeting the configured native channel. Instruct the scheduled `agentTurn` to gather live evidence, save the artifact with `artifact_write`, and output a concise summary with the artifact and dashboard links.
