// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

async function query(t, series, options = {}) {
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name === "openclaw/plugin-sdk/plugin-entry") {
        return { url: "data:text/javascript,export const definePluginEntry = x => x;", shortCircuit: true };
      }
      return next(name, context);
    },
  });
  const tools = new Map();
  try {
    const plugin = (await import("../files/openclaw-seed/extensions/observability/index.ts")).default;
    plugin.register({
      pluginConfig: { grafanaEnabled: false, prometheusUrl: "https://metrics.example.test" },
      registerTool(tool) { tools.set(tool.name, tool); },
    });
  } finally {
    hooks.deregister();
  }
  t.mock.method(globalThis, "fetch", async () => Response.json({
    status: "success", data: { resultType: "matrix", result: series },
  }));
  const reply = await tools.get("observability_range_query").execute("test", { query: "power", ...options });
  assert.ok(reply.content[0].text.length <= 15000);
  assert.deepEqual(JSON.parse(reply.content[0].text), reply.details);
  return reply.details;
}

const series = (node, points) => ({ metric: { node }, values: points.map((v, i) => [i, String(v)]) });

test("small ranges keep every point and the existing shape", async t => {
  const r = await query(t, [series("a", [1, 2])]);
  assert.equal(r.summarized, undefined);
  assert.equal(r.truncated, false);
  assert.deepEqual(r.result[0].values, [{ timestamp: 0, value: 1 }, { timestamp: 1, value: 2 }]);
});

test("inspect the full matrix before applying limits and preserve peaks", async t => {
  const all = Array.from({ length: 72 }, (_, i) => series(String(i), Array(241).fill(600)));
  all[70] = series("peak", [5, 80, 5]);
  all[71] = series("late", [600, 300, 300]);
  const r = await query(t, all, { maxSeries: 2 });
  assert.equal(r.summarized, true);
  assert.equal(r.omittedSeries, 70);
  assert.equal(r.result[0].metric.node, "late");
  assert.equal(r.result[0].summary.delta, -300);
  assert.equal(r.result[1].summary.max, 80);
  assert.equal(r.result[1].summary.delta, 0);
  assert.equal(r.result[1].values[1].timestamp, 1);
});

test("avoid a fake delta for non-finite endpoints and disclose oversized labels", async t => {
  const r = await query(t, [series("x".repeat(16000), [0, 900]), series("b", ["NaN", 3, "+Inf"])]);
  assert.equal(r.omittedSeries, 1);
  assert.deepEqual(r.result[0].summary, { min: 3, max: 3, first: "NaN", last: "+Inf", delta: null, nonFinite: 2 });
});

test("point limits alone trigger a summary, even with one series", async t => {
  const r = await query(t, [series("b", [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])], { maxPoints: 10 });
  assert.equal(r.omittedSeries, 0);
  assert.equal(r.result[0].summary.last, 10);
});
