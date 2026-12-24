// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

async function loadHardwareAgent() {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "openclaw/plugin-sdk/plugin-entry") {
        return {
          url: "data:text/javascript,export const definePluginEntry = entry => entry;",
          shortCircuit: true,
        };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    return (await import("../files/openclaw-seed/extensions/diagnostic-agent/index.ts")).default;
  } finally {
    hooks.deregister();
  }
}

test("hardware_analyze_dut respects NVL inventory when normalizing DGX names", async (t) => {
  const plugin = await loadHardwareAgent();
  const tools = new Map();
  plugin.register({
    pluginConfig: { baseUrl: "https://hardware.example.test", apiKey: "test-only" },
    registerTool: (tool) => tools.set(tool.name, tool),
  });
  const submissions = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).includes("/api/subagents/events")) return Response.json({});
    assert.equal(String(url), "https://hardware.example.test/api/v1/analyze-dut");
    assert.equal(init.method, "POST");
    submissions.push(JSON.parse(init.body).dut);
    return Response.json({ triage_id: "example-triage" });
  });

  const cases = [
    [{ id: "dgx-01", platform: "GB200 NVL" }, "dgx-01", "GB200 NVL"],
    [{ id: "DGX 2", platform: " gb300 nvl " }, "dgx-02", "GB300 NVL"],
    [{ id: "dgx-03", platform: "GB200 NVL", baseboard: "explicit" }, "dgx-03", "explicit"],
    [{ id: "dgx-04" }, "dgx-04", "Blackwell-HGX-8-GPU"],
    [{ id: "dgx-05", platform: "unknown" }, "dgx-05", "Blackwell-HGX-8-GPU"],
    [{ id: "other-06", platform: "GB300 NVL" }, "other-06", undefined],
  ];
  for (const [dut, expectedId, expectedBoard] of cases) {
    const platform = dut.platform;
    await tools.get("hardware_analyze_dut").execute("test-call", {
      dut,
      ai_factory_operations_agent_chat_session_key: "test-session",
    });
    const submitted = submissions.at(-1);
    assert.equal(submitted.id, expectedId);
    assert.equal(submitted.baseboard, expectedBoard);
    assert.equal(submitted.platform, platform);
  }
  assert.equal(submissions.length, cases.length);
});
