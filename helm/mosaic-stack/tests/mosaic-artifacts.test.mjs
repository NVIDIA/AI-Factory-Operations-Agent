// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "openclaw/plugin-sdk/plugin-entry") {
      return {
        url: "data:text/javascript,export const definePluginEntry = x => x;",
        shortCircuit: true,
      };
    }
    return next(specifier, context);
  },
});

const { default: artifactsPlugin, sanitizeArtifactFilename } = await import(
  "../files/openclaw-seed/extensions/mosaic-artifacts/index.ts"
);
const { default: guardPlugin } = await import(
  "../files/openclaw-seed/extensions/automation-guard/index.ts"
);
hooks.deregister();

function makeResponseCapture() {
  const headers = {};
  let body = "";
  return {
    statusCode: 0,
    headers,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    end(chunk) {
      body = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk ?? "");
    },
    getBody() {
      return body;
    },
  };
}

test("mosaic-artifacts writes sanitized text/binary artifacts, renders Markdown HTML previews, and serves HTTP routes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mosaic-artifacts-test-"));
  const prevHome = process.env.OPENCLAW_HOME;
  process.env.OPENCLAW_HOME = dir;
  t.after(() => {
    if (prevHome === undefined) delete process.env.OPENCLAW_HOME;
    else process.env.OPENCLAW_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  });

  const tools = new Map();
  let route;
  artifactsPlugin.register({
    pluginConfig: {
      publicBaseUrl: "http://proxy.example:13080/mosaic-artifacts",
      rewriteFrom: ["http://10.0.0.5:30080"],
      rewriteTo: "http://proxy.example:13080",
    },
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerHttpRoute(r) {
      route = r;
    },
  });

  assert.equal(sanitizeArtifactFilename("../../etc/passwd"), "passwd.md");
  assert.equal(sanitizeArtifactFilename("metrics 2026.csv"), "metrics_2026.csv");

  const writeRes = await tools.get("artifact_write").execute("call-1", {
    filename: "../cluster-health_prod_2026-12-01.md",
    title: "Weekly Cluster Health",
    content: "# Health\n\n| Node | Status |\n|---|---|\n| gpu-01 | Ready |\n\n> Note: Metrics API unavailable\n\n- Dashboard: http://10.0.0.5:30080/d/abc\n",
  });
  const written = JSON.parse(writeRes.content[0].text);
  assert.equal(written.saved, true);
  assert.equal(written.filename, "cluster-health_prod_2026-12-01.md");
  assert.equal(written.previewFilename, "cluster-health_prod_2026-12-01.html");
  assert.equal(written.url, "http://proxy.example:13080/mosaic-artifacts/cluster-health_prod_2026-12-01.md");
  assert.equal(written.previewUrl, "http://proxy.example:13080/mosaic-artifacts/cluster-health_prod_2026-12-01.html");

  const savedMd = readFileSync(join(dir, "artifacts", written.filename), "utf8");
  assert.match(savedMd, /http:\/\/proxy\.example:13080\/d\/abc/);
  assert.doesNotMatch(savedMd, /10\.0\.0\.5:30080/);
  const savedHtml = readFileSync(join(dir, "artifacts", written.previewFilename), "utf8");
  assert.match(savedHtml, /<table><thead><tr><th>Node<\/th><th>Status<\/th><\/tr><\/thead>/);
  assert.match(savedHtml, /<blockquote>Note: Metrics API unavailable<\/blockquote>/);
  assert.doesNotMatch(savedHtml, /<p>\|/);

  const csvRes = await tools.get("artifact_write").execute("call-2", {
    filename: "nodes.csv",
    content: "node,status\ngpu-01,Ready\n",
  });
  const csvInfo = JSON.parse(csvRes.content[0].text);
  assert.equal(csvInfo.filename, "nodes.csv");
  assert.equal(csvInfo.previewFilename, undefined);

  const pngRes = await tools.get("artifact_write").execute("call-3", {
    filename: "chart.png",
    contentBase64: Buffer.from("PNGDATA").toString("base64"),
  });
  assert.equal(JSON.parse(pngRes.content[0].text).bytes, 7);

  const listRes = await tools.get("artifact_list").execute("call-4", { prefix: "cluster-" });
  const listed = JSON.parse(listRes.content[0].text);
  assert.equal(listed.count, 2);

  assert.equal(route.path, "/mosaic-artifacts");
  assert.equal(route.match, "prefix");

  const idxRes = makeResponseCapture();
  await route.handler({ method: "GET", url: "/mosaic-artifacts/" }, idxRes);
  assert.equal(idxRes.statusCode, 200);
  assert.match(idxRes.getBody(), /cluster-health_prod_2026-12-01\.html/);

  const fileRes = makeResponseCapture();
  await route.handler({ method: "GET", url: "/mosaic-artifacts/nodes.csv" }, fileRes);
  assert.equal(fileRes.statusCode, 200);
  assert.equal(fileRes.headers["content-type"], "text/csv; charset=utf-8");
  assert.match(fileRes.getBody(), /gpu-01,Ready/);

  const badRes = makeResponseCapture();
  await route.handler({ method: "GET", url: "/mosaic-artifacts/..%2Fsecret.txt" }, badRes);
  assert.equal(badRes.statusCode, 400);
});

test("automation-guard enforces scoped artifact and schedule permissions without enabling infrastructure Edit", async () => {
  const hooksMap = new Map();
  let policy;
  guardPlugin.register({
    pluginConfig: {
      editEnabled: false,
      artifactEnabled: true,
      scheduleEnabled: true,
      scheduleAllowedUserIds: ["allowed-user-guid"],
      hitl: true,
    },
    on(name, fn) {
      const list = hooksMap.get(name) || [];
      list.push(fn);
      hooksMap.set(name, list);
    },
    session: { state: { registerSessionExtension() {} } },
    registerTrustedToolPolicy(p) {
      policy = p;
    },
  });

  const beforePrompt = (ctx) => {
    let out;
    for (const fn of hooksMap.get("before_prompt_build") || []) out = fn({}, ctx) ?? out;
    return out;
  };
  const endRun = (ctx) => {
    for (const fn of hooksMap.get("agent_end") || []) fn({}, ctx);
  };

  // Authorized Teams user in View mode: unified Runtime Context declares read,artifact,schedule
  const authCtx = { runId: "r-auth", channel: "msteams-graph", senderId: "allowed-user-guid", sessionKey: "agent:default:msteams-graph:group" };
  const authPrompt = beforePrompt(authCtx);
  assert.match(authPrompt?.prependContext || "", /ai_factory_operations_agent_access_mode=view/);
  assert.match(authPrompt?.prependContext || "", /ai_factory_operations_agent_capabilities=read,artifact,schedule/);
  assert.equal(await policy.evaluate({ toolName: "artifact_write", params: {} }, authCtx), undefined);
  assert.equal(await policy.evaluate({ toolName: "cron", params: {} }, authCtx), undefined);
  assert.equal((await policy.evaluate({ toolName: "run_kubectl_admin", params: {} }, authCtx))?.block, true);
  const writeBlock = await policy.evaluate({ toolName: "write", params: {} }, authCtx);
  assert.equal(writeBlock?.block, true);
  assert.match(writeBlock?.blockReason || "", /artifact_write/);
  endRun(authCtx);

  // Unauthorized sender: Runtime Context omits schedule; artifact allowed, cron blocked
  const unauthCtx = { runId: "r-unauth", channel: "msteams-graph", senderId: "other-user-guid", sessionKey: "agent:default:msteams-graph:group" };
  const unauthPrompt = beforePrompt(unauthCtx);
  assert.match(unauthPrompt?.prependContext || "", /ai_factory_operations_agent_capabilities=read,artifact$/m);
  assert.equal(await policy.evaluate({ toolName: "artifact_write", params: {} }, unauthCtx), undefined);
  assert.equal((await policy.evaluate({ toolName: "cron", params: {} }, unauthCtx))?.block, true);
  endRun(unauthCtx);

  // IM channel without senderId: fails closed on schedule
  const noSenderCtx = { runId: "r-nosender", channel: "msteams-graph", sessionKey: "agent:default:msteams-graph:group" };
  beforePrompt(noSenderCtx);
  assert.equal((await policy.evaluate({ toolName: "cron", params: {} }, noSenderCtx))?.block, true);
  endRun(noSenderCtx);

  // Nested scheduled cron run: artifact allowed, recursive cron & infra write blocked
  const cronCtx = { runId: "r-cron", sessionKey: "agent:default:cron:weekly:run:1" };
  const cronPrompt = beforePrompt(cronCtx);
  assert.match(cronPrompt?.prependContext || "", /ai_factory_operations_agent_capabilities=read,artifact$/m);
  assert.equal(await policy.evaluate({ toolName: "artifact_write", params: {} }, cronCtx), undefined);
  assert.equal((await policy.evaluate({ toolName: "cron", params: {} }, cronCtx))?.block, true);
  assert.equal((await policy.evaluate({ toolName: "run_kubectl_admin", params: {} }, cronCtx))?.block, true);
  endRun(cronCtx);
});
