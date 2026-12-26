// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const chart = fileURLToPath(new URL("..", import.meta.url));
const enable = "modules.ui.fileAnalysis.enabled=true";
const image = "modules.ui.fileAnalysis.image=example.invalid/parser:1";

function render(...values) {
  return spawnSync("helm", [
    "template", "mosaic", chart, "--show-only", "templates/mosaic-ui.yaml",
    ...values.flatMap(value => ["--set", value]),
  ], { encoding: "utf8" });
}

test("default UI has no parser or extra storage", () => {
  const { status, stderr, stdout } = render();
  assert.equal(status, 0, stderr);
  assert.doesNotMatch(stdout, /MOSAIC_FILE_ANALYSIS|analysis-queue|file-analysis|analysis-tmp/);
});

test("enabling analysis requires an image and a single UI replica", () => {
  const missing = render(enable);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /fileAnalysis.image is required/);
  const replicas = render(enable, image, "mosaicUi.replicaCount=2");
  assert.notEqual(replicas.status, 0);
  assert.match(replicas.stderr, /requires one UI replica/);
});

test("the parser only shares the transient job queue", () => {
  const { status, stdout, stderr } = render(enable, image);
  assert.equal(status, 0, stderr);
  assert.equal(stdout.match(/MOSAIC_FILE_ANALYSIS_ENABLED/g)?.length, 2);
  assert.equal(stdout.match(/mountPath: \/var\/run\/mosaic-analysis/g)?.length, 2);
  assert.match(stdout, /automountServiceAccountToken: false/);
  const parser = stdout.split("- name: file-analysis")[1].split("\n      volumes:")[0];
  assert.match(parser, /image: "example.invalid\/parser:1"/);
  assert.match(parser, /readOnlyRootFilesystem: true/);
  assert.match(parser, /runAsNonRoot: true/);
  assert.match(parser, /allowPrivilegeEscalation: false/);
  assert.doesNotMatch(parser, /audit-log|research-corpus|secretKeyRef|TOKEN|PASSWORD/);
});

const limits = "modules.ui.fileAnalysis.limits.";
const settings = options => Object.entries(options).map(([name, value]) => limits + name + "=" + value);

test("a full-size upload cannot consume the entire disk", () => {
  for (const [values, reason] of [
    [{ queueMiB: 1024, maxUploadMiB: 1024 }, /queueMiB must be at least 2176/],
    [{ queueMiB: 1215 }, /queueMiB must be at least 1216/],
    [{ workMiB: 703 }, /workMiB must be at least 704/],
    [{ maxExpandedMiB: 1024 }, /workMiB must be at least 1088/],
    [{ maxReportMiB: 512 }, /workMiB must be at least 1664/],
    [{ parserTimeoutSeconds: 361 }, /parserTimeoutSeconds cannot exceed/],
    [{ retentionSeconds: 360 }, /retentionSeconds must exceed/],
    [{ maxFiles: 0 }, /maxFiles must be an integer/],
    [{ maxFiles: 33 }, /maxFiles must be an integer/],
    [{ maxJobs: -1 }, /maxJobs must be an integer/],
    [{ reserveMiB: 0 }, /reserveMiB must be an integer/],
    [{ maxUploadMiB: "1Gi" }, /maxUploadMiB must be an integer/],
    [{ maxArchiveMiB: 1.5 }, /maxArchiveMiB must be an integer/],
    [{ maxUplodMiB: 10 }, /maxUplodMiB is unknown/],
  ]) {
    const r = render(enable, image, ...settings(values));
    assert.notEqual(r.status, 0, JSON.stringify(values));
    assert.match(r.stderr, reason);
  }
});

test("custom limits reach the parser, volume and pod storage budget", () => {
  const values = { maxFiles: 3, maxUploadMiB: 128, queueMiB: 1024, workMiB: 768,
    maxReportMiB: 24, jobTimeoutSeconds: 600, retentionSeconds: 7200 };
  const r = render(enable, image, ...settings(values));
  assert.equal(r.status, 0, r.stderr);
  const encoded = r.stdout.match(/name: MOSAIC_FILE_ANALYSIS_LIMITS\s+value: (.+)/);
  const config = JSON.parse(JSON.parse(encoded[1]));
  for (const [key, expected] of Object.entries(values)) assert.equal(config[key], expected);
  assert.match(r.stdout, /sizeLimit: 1024Mi/);
  assert.match(r.stdout, /ephemeral-storage: 2048Mi/);
});
