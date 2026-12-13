<!--
SPDX-FileCopyrightText: Copyright (c) 2025 Peter Steinberger
SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
SPDX-License-Identifier: MIT
-->

# TOOLS.md - Local Notes

Skills under `skills/` define detailed workflows. Keep only concise deployment tool boundaries here.

## Cluster Tools

- Prefer registered observability, Kubernetes, Base Command Manager, Slurm, and diagnostic tools over raw shell parsing.
- Use `run_kubectl` (read-only, no approval) or `run_kubectl_admin` (when edit is enabled; Edit pauses for approval, Auto does not, stdin via `stdin`). For `/k8s` or `/kubernetes`, default to the configured local cluster unless another registered cluster is named. Never use general `exec` for Kubernetes.
- If a Kubernetes tool blocks an operation, give a brief plain-text final response that the action was not performed and explain the configured access boundary. Do not call `exec` or retry through another tool.
- Local `exec` runs inside OpenShell in every mode; `run_remote_ssh` runs outside the sandbox on configured hosts (View permits read-only diagnostic argv; other remote operations require Edit).
