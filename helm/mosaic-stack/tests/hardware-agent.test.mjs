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
  assert.match(extension, /details: \{ submitted, triage_id: triageId \}/);
  assert.match(extension, /`dgx-\$\{id\.padStart\(2, "0"\)\}`/);
  assert.match(extension, /source: "hardware-agent"/);
  assert.match(extension, /name: "NVDebug Hardware Agent"/);
  assert.match(extension, /label: "Hardware Triage Report"/);
});

test("a collection accepts a canonical device and returns a receipt without a polling URL in the model message", async t => {
  const { registerHooks } = await import("node:module");
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "openclaw/plugin-sdk/plugin-entry") {
        return { url: "data:text/javascript,export const definePluginEntry = x => x;", shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { default: plugin } = await import("../files/openclaw-seed/extensions/diagnostic-agent/index.ts");
  const tools = new Map();
  plugin.register({
    pluginConfig: { baseUrl: "http://fixture", subagentEventsUrl: "http://fixture/events" },
    registerTool: tool => tools.set(tool.name, tool),
  });
  const analyze = tools.get("hardware_analyze_dut");
  const schema = analyze.parameters.properties.dut;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["id"]);
  assert.equal(schema.properties.id.type, "string");
  assert.equal(schema.properties.guide, undefined);

  const submitted = { triage_id: "ticket-1", status: "queued", poll_url: "/api/v1/triage/ticket-1" };
  const requests = [];
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "http://fixture/events") return Response.json({});
    requests.push([url, options.method, JSON.parse(options.body)]);
    return Response.json(submitted, { status: 202 });
  });
  for (const dut of [{}, { id: 42 }, { id: " " }, { id: "node", guide: "fabric" }, { id: "node", constructor: "x" }]) {
    await assert.rejects(analyze.execute("invalid", { dut }), /dut.id|Unsupported DUT field/);
  }
  assert.equal(fetch.mock.callCount(), 0);

  const dut = { id: "DGX 3", platform: "HGX" };
  const result = await analyze.execute("valid", {
    dut, event_text: "link down", profile_name: "targeted",
    ai_factory_operations_agent_chat_session_key: "agent:default:session-fixture",
  });
  assert.deepEqual(dut, { id: "DGX 3", platform: "HGX" });
  assert.deepEqual(requests, [["http://fixture/api/v1/analyze-dut", "POST", {
    dut: { id: "dgx-03", baseboard: "Blackwell-HGX-8-GPU", platform: "HGX" },
    event_text: "link down", profile_name: "targeted",
    mosaic_chat_session_key: "agent:default:session-fixture",
  }]]);
  assert.deepEqual(result.details, { submitted, triage_id: "ticket-1" });
  const receipt = JSON.parse(result.content[0].text);
  assert.equal(receipt.triage_id, "ticket-1");
  assert.equal(receipt.status, "queued");
  assert.doesNotMatch(result.content[0].text, /poll_url|\/api\/v1/);
});
