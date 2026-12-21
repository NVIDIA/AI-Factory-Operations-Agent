// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { targetCounts } from "../files/openclaw-seed/extensions/observability/targets.ts";

function vector(...samples) {
  return { status: "success", data: { resultType: "vector", result: samples.map((value, i) =>
    ({metric: { __name__: "up", job: "service-" + i, instance: "shared" }, value: [123, value]})) }};
}

test("count the full instant vector before limiting displayed series", () => {
  const sample = vector(...Array(81).fill("1"), "0", "0", "0");
  assert.deepEqual(targetCounts(" up ", sample).targetCoverage, {
    state:"observed", series:84, up:81, down:3, unknown:0, timestamp:123,
  });
});
test("empty and invalid samples remain explicit gaps", () => {
  assert.deepEqual(targetCounts("up", vector()), { targetCoverage: {state:"no_data"} });
  const x = vector("0", "NaN", "1", "2", "1");
  delete x.data.result[4].value;
  assert.deepEqual(targetCounts("up", x).targetCoverage, {
    state:"incomplete", series:5, up:1, down:1, unknown:3, timestamp:123,
  });
});
test("keep partial backend responses and mixed times visible", () => {
  const x = vector("1","0");
  assert.equal(targetCounts("up", {...x, warnings:["partial"]}).targetCoverage.state, "incomplete");
  assert.equal(targetCounts("up", {...x, isPartial:true}).targetCoverage.state, "incomplete");
  x.data.result[1].value[0]++;
  assert.equal(targetCounts("up", x).targetCoverage.state, "incomplete");
  assert.equal(targetCounts("up", x).targetCoverage.timestamp, null);
});
test("derived, scoped, failed and range queries retain their original schema", () => {
  const x = vector("1");
  for (const query of ["up == 1", "up{job='example'}", "sum(up)", "count by(job)(up)", "process_up"]) {
    assert.deepEqual(targetCounts(query,x), {});
  }
  assert.deepEqual(targetCounts("up",{...x,status:"error"}), {});
  x.data.resultType = "matrix";
  assert.deepEqual(targetCounts("up",x), {});
});
