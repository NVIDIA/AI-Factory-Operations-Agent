// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const extension = readFileSync(
  new URL("../files/openclaw-seed/extensions/diagnostic-agent/index.ts", import.meta.url),
  "utf8",
);
test("routes Hardware Agent requests through the hardware backend", () => {
  assert.match(extension, /fetchJson\(config, "\/api\/v1\/analyze-dut"/);
  assert.match(extension, /name: "hardware_triage_list"/);
  assert.match(extension, /`\/api\/v1\/triages\?limit=\$\{limit\}`/);
  assert.match(extension, /response\.map\(triageSummary\)/);
  assert.doesNotMatch(extension, /DGX13_COMPLETED|knownCompletedReport|completed_report/);
  assert.match(extension, /required: \["dut"\]/);
  assert.doesNotMatch(extension, /user_confirmation|confirmsFreshCollection/);
  assert.doesNotMatch(extension, /pass it verbatim/);
  assert.match(extension, /General hardware health collection requested for \$\{displayDutId\}/);
  assert.doesNotMatch(extension, /pollTriage|pollIntervalSeconds|pollTimeoutSeconds|suppressMosaicAlertForTriage/);
  assert.match(extension, /return jsonToolResult\(\{ submitted, triage_id: triageId \}\)/);
  assert.match(extension, /`dgx-\$\{id\.padStart\(2, "0"\)\}`/);
  assert.match(extension, /source: "hardware-agent"/);
  assert.match(extension, /name: "NVDebug Hardware Agent"/);
  assert.match(extension, /label: "Hardware Triage Report"/);
});

async function reportTool(t, report) {
  const { registerHooks } = await import("node:module");
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "openclaw/plugin-sdk/plugin-entry") {
        return { url: "data:text/javascript,export const definePluginEntry = entry => entry;", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  const tools = new Map();
  try {
    const plugin = (await import("../files/openclaw-seed/extensions/diagnostic-agent/index.ts")).default;
    plugin.register({
      pluginConfig: { baseUrl: "https://diagnostic.example.test" },
      registerTool(tool) { tools.set(tool.name, tool); },
    });
  } finally {
    hooks.deregister();
  }
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (options.method === "POST") return new Response("{}"); // UI events
    assert.equal(url, "https://diagnostic.example.test/api/v1/triage/test%2Fid/report");
    return Response.json(report);
  });
  return (offset) => tools.get("hardware_triage_report").execute("call", {
    triage_id: "test/id", ...(offset === undefined ? {} : { offset }),
  });
}

test("small hardware reports keep their original text and details", async (t) => {
  const report = { evidence: ["link down"], status: "complete" };
  const read = await reportTool(t, report);
  for (const offset of [undefined, 0]) {
    const result = await read(offset);
    assert.deepEqual(result.details, report);
    assert.equal(result.content[0].text, JSON.stringify(report, null, 2));
  }
});

test("oversized reports round-trip through bounded JSON pages without splitting Unicode", async (t) => {
  const prefix = JSON.stringify({ evidence: "" }, null, 2).indexOf('""') + 1;
  const report = { evidence: "x".repeat(7499 - prefix) + "🧪" + '\\"\n'.repeat(10000), last: "end" };
  const expected = JSON.stringify(report, null, 2);
  const read = await reportTool(t, report);
  let full = "";
  let offset;
  do {
    const result = await read(offset);
    const text = result.content[0].text;
    assert.ok(text.length < 16_000);
    const page = JSON.parse(text);
    assert.deepEqual(page, result.details);
    assert.equal(page.offset, full.length);
    assert.equal(page.total_chars, expected.length);
    assert.ok(page.report_chunk.length > 0 && page.report_chunk.isWellFormed());
    full += page.report_chunk;
    offset = page.next_offset;
    assert.equal(offset, full.length === expected.length ? null : full.length);
  } while (offset !== null);
  assert.equal(full, expected);
  assert.deepEqual(JSON.parse(full), report);
  await assert.rejects(read(7500), /offset/);
});

test("hardware report offsets must be valid positions", async (t) => {
  const read = await reportTool(t, {});
  for (const offset of [-1, 1.5, "1", null, 2, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(read(offset), /offset/);
  }
});

test("first-page preview keeps findings and caveats intact and labels omissions", async t => {
  const report = { status: "done", root_cause: "port", confidence: 0, caveats: ["verify the cable"],
    evidence: ["x".repeat(30000)], recommended_actions: ["read counters"], timeline_summary: "before reboot" };
  const read = await reportTool(t, report);
  const first = (await read()).details;
  const { evidence, ...rest } = report;
  assert.deepEqual(first.summary, rest);
  assert.deepEqual(first.omitted_fields, ["evidence"]);
  assert.equal((await read(first.next_offset)).details.summary, undefined);
});
