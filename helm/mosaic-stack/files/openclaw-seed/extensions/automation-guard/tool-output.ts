// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { AgentToolResultMiddleware, AgentToolResultMiddlewareEvent } from "openclaw/plugin-sdk/plugin-runtime";

export type ToolOutputBudget = {
  enabled: boolean;
  maxResultChars: number;
  maxAttemptChars: number;
};

type Content = AgentToolResultMiddlewareEvent["result"]["content"];
const budgetedTools = new Set(["read", "exec", "process"]);
const smallPreviewChars = 512;
const omitted = "\n[Middle omitted. Use a smaller line range or a filtered, line-numbered search per file.]\n";
const low = "\n[Middle omitted. Low output budget. Only request short, targeted evidence.]\n";
const last = "\n[Middle omitted. Output budget exhausted. Stop collecting output.]\n";
const exhausted = "[Tool output budget exhausted. Stop collecting output and report the evidence and remaining gaps.]";

// Cut across all text blocks without copying the entire input or dropping images.
function preview(content: Content, length: number, limit: number, marker: string): Content {
  const keep = Math.max(0, limit - marker.length);
  const head = Math.ceil(keep / 2);
  const tail = length - Math.floor(keep / 2);
  const output: Content = [];
  let offset = 0;
  let marked = false;
  for (const block of content) {
    if (block.type !== "text") {
      output.push(block);
      continue;
    }
    const text = block.text;
    const end = offset + text.length;
    if (end <= head || offset >= tail) {
      output.push(block);
    } else {
      const prefix = text.slice(0, Math.max(0, head - offset)).replace(/[\uD800-\uDBFF]$/, "");
      const suffix = text.slice(tail - offset).replace(/^[\uDC00-\uDFFF]/, "");
      const excerpt = prefix + (marked ? "" : marker) + suffix;
      if (excerpt) output.push({ ...block, text: excerpt });
      marked = true;
    }
    offset = end;
  }
  return output;
}

export function createToolOutputBudget(config: ToolOutputBudget): AgentToolResultMiddleware {
  // The embedded runtime creates one middleware context per attempt. It can
  // omit runId and sessionKey. Never pool anonymous callers under a shared key.
  const remaining = new WeakMap<object, number>();
  return ({ toolName, result }, context) => {
    if (!budgetedTools.has(toolName)) return;
    const size = result.content.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : 0), 0);
    if (!size) return;
    const available = remaining.get(context) ?? config.maxAttemptChars;
    // Stretch the final quarter over small follow-up checks instead of
    // letting another broad read consume the rest in a single call.
    const limited = available <= config.maxAttemptChars / 4;
    const limit = Math.min(limited ? smallPreviewChars : config.maxResultChars, available);
    remaining.set(context, available - Math.min(limit, size));
    if (size <= limit) return;

    // After exhaustion no source text is forwarded, only a fixed notice.
    const marker = limit === available ? last : limited ? low : omitted;
    const content = limit < smallPreviewChars
      ? preview(result.content, size, 0, exhausted)
      : preview(result.content, size, limit, marker);
    return { result: { ...result, content } };
  };
}
