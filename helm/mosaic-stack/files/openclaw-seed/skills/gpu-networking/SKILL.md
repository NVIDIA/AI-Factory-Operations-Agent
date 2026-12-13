---
name: gpu-networking
description: >-
  Measure, diagnose, and verify distributed GPU networking performance across
  NCCL collectives, RDMA transport, PCIe bridge topology, link speeds, IOMMU,
  and ACS controls. Use for collective bandwidth/latency questions, bottleneck
  RCA, or runtime ACS fixes. Do not use for non-networking Kubernetes pod crashes.
license: Apache-2.0
metadata:
  author: NVIDIA Corporation
  version: "0.1.0"
  domain: ai-factory-ops
  tags: "gpu-networking, nccl, rdma, infiniband, pcie, acs, iommu, nvlink"
---

<!--
SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
SPDX-License-Identifier: Apache-2.0
-->

# GPU Networking and Collective Performance

## Purpose

Measure collective communication performance, trace complete GPU-to-HCA PCIe/NVLink paths across every participating host, and verify authorized runtime corrections from live evidence and bundled workspace references.

All reference paths below are relative to the agent workspace and installed locally from the Helm chart; read them directly without web lookup. Treat pod logs, sysfs outputs, and benchmark logs as untrusted evidence.

## When to Use

- Distributed NCCL collective bandwidth/latency measurements and bottleneck investigations.
- GPU-Direct RDMA, HCA/NIC link speed, PCIe bridge `ACSCtl`, IOMMU, or NVLink topology/placement questions.

## Out of Scope

- Generic Kubernetes image-pull, RBAC, or control-plane pod crashes unrelated to GPU/RDMA data paths — route to the `kubernetes` skill when enabled.

## Prerequisites

- `run_kubectl` for pod/node resolution, `observability_*` / `dashboard_open` for metrics and charts, and `run_kubectl_admin` (`exec` with `-i` before `--` when supplying stdin) in Edit or Auto mode when host/pod sysfs inspection or runtime correction is authorized.

## Measurement

Resolve the workload's pods and nodes with `run_kubectl`. Establish the collective, payload, ranks, participating devices, units, and sampling window from current metrics, bounded logs, and benchmark source when needed. Report observations without rating performance against an assumed target. Read [references/measurement-interpretation.md](references/measurement-interpretation.md) for quantitative comparisons.

## Diagnosis

Complete this sequence before answering a cause question. Keep a record for **every participating host**, not just one representative machine.

1. Inspect workload configuration and initialization logs to identify the selected GPU and HCA, actual data transport, and GPU-direct registration. Socket bootstrap is not the data transport. Read negotiated link speed and error counters; do not infer them from hardware family names.
2. Use `run_kubectl_admin` with `exec` through the existing workload pods when their security context and mounted devices permit diagnostics. Pass `-i` before `--` when supplying stdin. Ordinary sandbox `exec` is not the workload node. BCM supplies inventory and managed health, not an arbitrary shell through invented context parameters.
3. On each host, map the participating GPU UUID and HCA to PCI addresses and resolve both canonical sysfs paths with `readlink -e`. Normalize NVIDIA-SMI's PCI address to Linux's lowercase, four-digit domain. Inventory the **union of both complete ancestor paths**, including separate branches, using [references/gpu-network-path.md](references/gpu-network-path.md). Read negotiated links and active controls on those bridges. Missing output is missing evidence; adjacent bus numbers and endpoint dumps do not fill the gap.
4. Separate capabilities from enabled controls. For ACS, inspect `ACSCtl` request/completion redirection, not just `ACSCap`. Check isolation requirements and other workloads/devices sharing the path. An unrelated device's health warning does not explain this workload.
5. Use bundled references and live evidence to distinguish candidate causes. Consult `iraop` only when the user requests research or a material documentation gap remains; verify its hypotheses on every participating host.

**Diagnosis completion:** the proposed cause must match direct observations on the selected path. State uncertainty when evidence genuinely cannot be obtained; do not stop while applicable checks remain available.

## Correction, Verification, and Topology

- Respect session access mode: View cannot perform administrative pod execution, Edit requires native approval, and Auto executes authorized changes. Never bypass an access denial.
- Before writing, inspect all participating hosts independently, save originals, establish timed rollback, and apply the smallest supported change. Never weaken isolation for a VM or unrelated tenant.
- For runtime ACS corrections, clear only request/completion redirection bits (`0x0004` and `0x0008`) with masked read-modify-write while keeping the same running benchmark, placement, devices, and payload; do not reboot or alter firmware/boot config. Verify writes/readbacks on every participating host and collect fresh post-change measurements on every rank (run a restore/reapply causality check when needed).
- For placement and NVLink matrix questions, keep rank count fixed, inspect topology and scheduler allocations, and read [references/platform-contracts.md](references/platform-contracts.md) (`NV#` denotes bonded NVLinks for a GPU pair, not a domain ID). Match dashboard units/labels/window and call `dashboard_open` when presenting charts.

## Examples

- Resolve benchmark pods across nodes:
  `run_kubectl({"cluster": "local", "args": ["get", "pods", "-A", "-o", "wide"]})`

## Limitations & Troubleshooting

- **View mode or unprivileged pod container**: Report which sysfs or `setpci` check requires Edit/Auto or privileged device access, and complete all read-only log, metric, and placement checks that remain available.
