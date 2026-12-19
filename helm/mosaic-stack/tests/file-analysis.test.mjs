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
