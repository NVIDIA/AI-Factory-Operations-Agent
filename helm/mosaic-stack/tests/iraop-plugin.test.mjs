// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "openclaw/plugin-sdk/plugin-entry") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export function definePluginEntry(entry) { return entry; }",
      };
    }
    return nextResolve(specifier, context);
  },
});

const { default: iraopPlugin } = await import(
  "../files/openclaw-seed/extensions/iraop/index.ts"
);

const skillText = readFileSync(
  new URL("../files/openclaw-seed/skills/iraop/SKILL.md", import.meta.url),
  "utf8",
);

function registerTools(pluginConfig) {
  const tools = {};
  iraopPlugin.register({
    pluginConfig,
    registerTool(tool) {
      tools[tool.name] = tool;
    },
  });
  return tools;
}

test("iraop skill warns against blind same-turn retry after timeout or rate-limit errors", () => {
  assert.match(skillText, /times out or returns a service\/rate-limit error/);
  assert.match(skillText, /instead of blindly retrying `iraop_query` in the same turn/);
});

test("iraop_query surfaces explicit timeout error when MCP tools/call stalls", async (t) => {
  let sseRes = null;
  const server = createServer((req, res) => {
    if (req.url === "/mcp/sse") {
      sseRes = res;
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write("event: endpoint\ndata: /mcp/messages/?session_id=test\n\n");
      return;
    }
    if (req.url?.startsWith("/mcp/messages/")) {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const msg = JSON.parse(body);
        res.writeHead(202);
        res.end();
        if (msg.method === "initialize" && sseRes && !sseRes.destroyed) {
          sseRes.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n\n`);
        }
        // Deliberately never reply to tools/call so timeout fires.
      });
      return;
    }
    res.writeHead(204);
    res.end();
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const { port } = server.address();
  const tools = registerTools({
    baseUrl: `http://127.0.0.1:${port}/mcp/sse`,
    timeoutMs: 120,
    subagentEventsUrl: `http://127.0.0.1:${port}/events`,
  });

  await assert.rejects(
    () => tools.iraop_query.execute("call-1", { question: "Test stalling query", collections: ["demo"] }),
    (err) => {
      assert.match(err.message, /iraop_query timed out after 1s\./);
      assert.match(err.message, /Do not automatically retry the same query in this turn/);
      assert.doesNotMatch(err.message, /^This operation was aborted$/);
      return true;
    },
  );
});

test("iraop_query surfaces explicit timeout error when SSE connect stalls", async (t) => {
  const server = createServer((req, res) => {
    if (req.url === "/mcp/sse") {
      // Deliberately hold the connection open without writing headers.
      return;
    }
    res.writeHead(204);
    res.end();
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const { port } = server.address();
  const tools = registerTools({
    baseUrl: `http://127.0.0.1:${port}/mcp/sse`,
    timeoutMs: 120,
    subagentEventsUrl: `http://127.0.0.1:${port}/events`,
  });

  await assert.rejects(
    () => tools.iraop_query.execute("call-2", { question: "Test slow connect" }),
    (err) => {
      assert.match(err.message, /iraop_query timed out after 1s\./);
      assert.match(err.message, /Do not automatically retry the same query in this turn/);
      return true;
    },
  );
});

test("iraop_query returns grounded answer with evidence scope notice on success", async (t) => {
  let sseRes = null;
  const server = createServer((req, res) => {
    if (req.url === "/mcp/sse") {
      sseRes = res;
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write("event: endpoint\ndata: /mcp/messages/?session_id=ok\n\n");
      return;
    }
    if (req.url?.startsWith("/mcp/messages/")) {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const msg = JSON.parse(body);
        res.writeHead(202);
        res.end();
        if (msg.method === "initialize" && sseRes) {
          sseRes.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n\n`);
        } else if (msg.method === "tools/call" && sseRes) {
          const payload = { content: [{ type: "text", text: "Sample answer [1]." }] };
          sseRes.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: payload })}\n\n`);
        }
      });
      return;
    }
    res.writeHead(204);
    res.end();
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const { port } = server.address();
  const tools = registerTools({
    baseUrl: `http://127.0.0.1:${port}/mcp/sse`,
    timeoutMs: 5000,
    subagentEventsUrl: `http://127.0.0.1:${port}/events`,
  });

  const out = await tools.iraop_query.execute("call-3", { question: "Sample", collections: ["demo"] });
  assert.match(out.content[0].text, /Evidence scope: documentation research\./);
  assert.equal(out.content[1].text, "Sample answer [1].");
});
