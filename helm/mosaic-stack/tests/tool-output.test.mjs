// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createToolOutputBudget } from "../files/openclaw-seed/extensions/automation-guard/tool-output.ts";

const text = value => ({ type: "text", text: value });
const limits = { enabled: true, maxResultChars: 1024, maxAttemptChars: 4096 };

function deliver(handler, context, toolName, result) {
  const event = { toolName, toolCallId: "call", args: {}, result };
  return handler(event, context)?.result ?? result;
}

test("short results, non-text content and unrelated tools pass through unchanged", () => {
  const budget = createToolOutputBudget(limits);
  const context = { runtime: "openclaw" };
  for (const [tool, block] of [
    ["other", text("x".repeat(5000))],
    ["read", { type: "image", data: "YWJj", mimeType: "image/png" }],
    ["exec", text("exact".padEnd(1024))],
  ]) {
    const result = { content: [block] };
    assert.equal(deliver(budget, context, tool, result), result);
  }
});

test("a multi-megabyte line has a bounded, explicit gap and keeps its exit status", () => {
  const budget = createToolOutputBudget(limits);
  const line = "start:" + "🔥".repeat(2_000_000) + ":end";
  const result = { content: [text(line)], details: { status: "error", exitCode: 2 } };
  const output = deliver(budget, {}, "exec", result);
  assert.equal(result.content[0].text, line);
  assert.equal(output.details, result.details);
  const excerpt = output.content[0].text;
  assert.ok(excerpt.length <= 1024);
  assert.match(excerpt, /^start:🔥+\n\[Middle omitted.*\]\n🔥+:end$/u);
});

test("the cap spans text blocks without reordering or discarding images", () => {
  const image = { type: "image", data: "YWJj", mimeType: "image/png" };
  const content = [text("a".repeat(700)), image, text("b".repeat(700)), text("c".repeat(700))];
  const output = deliver(createToolOutputBudget(limits), {}, "read", { content });
  assert.equal(output.content[1], image);
  const joined = output.content.map(block => block.text ?? "").join("");
  assert.equal(joined.length, 1024);
  assert.match(joined, /^a+\n\[Middle omitted.*\]\nc+$/);
});

test("one attempt shares its allowance across tools and preserves small follow-up reads", () => {
  const budget = createToolOutputBudget(limits);
  const context = { runtime: "openclaw" };
  const other = { runtime: "openclaw" };
  const large = { content: [text("x".repeat(2000))] };
  const exact = { content: [text("x".repeat(1024))] };
  for (const tool of ["read", "exec", "process"]) {
    assert.equal(deliver(budget, context, tool, exact), exact);
  }
  const limited = deliver(budget, context, "read", large).content[0].text;
  assert.equal(limited.length, 512);
  assert.match(limited, /Low output budget/);
  const targeted = { content: [text("node-b:9201 link restored")] };
  assert.equal(deliver(budget, context, "exec", targeted), targeted);
  const notice = deliver(budget, context, "process", large).content[0].text;
  assert.match(notice, /budget exhausted/);
  assert.equal(deliver(budget, context, "read", targeted).content[0].text, notice);
  assert.equal(deliver(budget, other, "read", exact), exact);
});

test("the installed OpenClaw runtime isolates simultaneous attempts without run IDs", {
  skip: !process.env.OPENCLAW_RUNTIME_ROOT,
}, async () => {
  const { createAgentToolResultMiddlewareRunner } = await import(pathToFileURL(join(
    process.env.OPENCLAW_RUNTIME_ROOT, "dist/plugin-sdk/agent-harness-runtime.js",
  )));
  const handler = createToolOutputBudget({ ...limits, maxAttemptChars: 1024 });
  const runner = () => createAgentToolResultMiddlewareRunner({ runtime: "openclaw" }, [handler]);
  const a = runner();
  const b = runner();
  const call = async (target, toolCallId) => {
    const result = await target.applyToolResultMiddleware({
      toolCallId, toolName: "read", args: {}, result: { content: [text("a".repeat(1024))], details: {} },
    });
    return result.content[0].text;
  };
  const responses = await Promise.all([call(a, "first"), call(b, "other"), call(a, "last")]);
  assert.deepEqual(responses.slice(0, 2), ["a".repeat(1024), "a".repeat(1024)]);
  assert.match(responses[2], /budget exhausted/);
});
