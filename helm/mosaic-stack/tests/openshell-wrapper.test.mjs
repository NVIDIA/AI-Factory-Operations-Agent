// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function extractWrapperScript() {
  const tpl = readFileSync(new URL("../templates/openclaw.yaml", import.meta.url), "utf8");
  const match = tpl.match(/cat > \/tools\/openshell <<'EOF'\n([\s\S]*?)\n\s+EOF/);
  assert.ok(match, "Expected /tools/openshell wrapper heredoc in templates/openclaw.yaml");
  const lines = match[1].split("\n");
  const indent = lines[0].match(/^(\s*)/)?.[1].length ?? 0;
  return lines.map(line => line.slice(indent)).join("\n") + "\n";
}

test("openshell wrapper flattens nested openclaw-openshell-upload-* directories after sandbox upload", () => {
  const dir = mkdtempSync(join(tmpdir(), "openshell-wrapper-test-"));
  try {
    const wrapperPath = join(dir, "openshell");
    const mockRealPath = join(dir, "openshell.real");
    const logPath = join(dir, "calls.log");
    const stagedDir = join(dir, "openclaw-openshell-upload-1234-abcd");
    const normalDir = join(dir, "regular-dir");
    const singleFile = join(dir, "single.txt");
    mkdirSync(stagedDir);
    mkdirSync(normalDir);
    writeFileSync(singleFile, "hello");

    writeFileSync(wrapperPath, extractWrapperScript());
    chmodSync(wrapperPath, 0o755);
    writeFileSync(
      mockRealPath,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(logPath)}\nexit 0\n`,
    );
    chmodSync(mockRealPath, 0o755);

    const env = { ...process.env, OPENSHELL_REAL_BIN: mockRealPath };

    // 1. Staged OpenClaw upload directory triggers post-upload flatten via sandbox exec
    const uploadRes = spawnSync(
      wrapperPath,
      [
        "--gateway", "mosaic-openshell",
        "--gateway-endpoint", "https://mosaic-openshell:8080",
        "sandbox", "upload", "--no-git-ignore", "sb-demo", stagedDir, "/sandbox",
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(uploadRes.status, 0, uploadRes.stderr);

    // 2. Non-staged directory upload does NOT trigger flatten
    const normalRes = spawnSync(
      wrapperPath,
      ["sandbox", "upload", "--no-git-ignore", "sb-demo", normalDir, "/sandbox"],
      { env, encoding: "utf8" },
    );
    assert.equal(normalRes.status, 0, normalRes.stderr);

    // 3. Single file upload does NOT trigger flatten
    const fileRes = spawnSync(
      wrapperPath,
      ["sandbox", "upload", "sb-demo", singleFile, "/sandbox/single.txt"],
      { env, encoding: "utf8" },
    );
    assert.equal(fileRes.status, 0, fileRes.stderr);

    // 4. Unrelated command passes directly through
    const getRes = spawnSync(wrapperPath, ["sandbox", "get", "sb-demo"], { env, encoding: "utf8" });
    assert.equal(getRes.status, 0, getRes.stderr);

    const calls = readFileSync(logPath, "utf8").trim().split("\n");
    assert.equal(calls.length, 5);
    assert.match(calls[0], /sandbox upload --no-git-ignore sb-demo .*openclaw-openshell-upload-1234-abcd \/sandbox/);
    assert.match(calls[1], /^sandbox exec --name sb-demo -- sh -c .* \/sandbox openclaw-openshell-upload-1234-abcd$/);
    assert.match(calls[2], /^sandbox upload --no-git-ignore sb-demo .*regular-dir \/sandbox$/);
    assert.match(calls[3], /^sandbox upload sb-demo .*single\.txt \/sandbox\/single\.txt$/);
    assert.equal(calls[4], "sandbox get sb-demo");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
