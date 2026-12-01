// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { clearRunAccess, setRunAccess } from "../files/openclaw-seed/extensions/automation-context.ts";
import {
  formatEvidenceWarning,
  GatewayAuditEmitter,
  inferSessionSource,
  isLiveInspectionTool,
  matchesRequiredTool,
  parseEvidenceGateConfig,
  parseGatewayAuditConfig,
  RunEvidenceTracker,
  sanitizeParamsSummary,
} from "../files/openclaw-seed/extensions/gateway-audit.ts";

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

const { default: guardPlugin } = await import(
  "../files/openclaw-seed/extensions/automation-guard/index.ts"
);
hooks.deregister();

test("infers session source across UI, headless, automation, cron, and native IM channels", () => {
  assert.equal(inferSessionSource({ sessionKey: "agent:default:cron:weekly:run:1" }), "cron");
  assert.equal(inferSessionSource({ sessionKey: "agent:default:mosaic-automation-cluster-monitor-local" }), "cluster-monitor");
  assert.equal(inferSessionSource({ sessionKey: "agent:default:mosaic-automation-alert-gpu-hot" }), "alert");
  assert.equal(inferSessionSource({ sessionKey: "agent:default:msteams-graph:group" }), "msteams-graph");
  assert.equal(inferSessionSource({ sessionKey: "agent:default:feishu:chat-1" }), "feishu");
  assert.equal(inferSessionSource({ sessionKey: "agent:default:slack:C123" }), "slack");
  assert.equal(inferSessionSource({ sessionKey: "agent:default:headless" }), "headless");
  assert.equal(inferSessionSource({ sessionKey: "agent:default:interactive" }), "webchat");

  setRunAccess("run-id-source", { mode: "view", provider: "msteams-graph", senderId: "user-1" });
  assert.equal(inferSessionSource({ runId: "run-id-source", sessionKey: "agent:default:custom" }), "msteams-graph");
  clearRunAccess("run-id-source");
});

test("redacts sensitive parameters and bounds audit parameter summaries", () => {
  const summary = sanitizeParamsSummary({
    cluster: "prod",
    apiKey: "secret-key-123",
    nested: { authorization: "Bearer xyz", password: "pw", ok: "value" },
    longText: "x".repeat(400),
  }, 240);
  assert.doesNotMatch(summary, /secret-key-123|Bearer xyz|"pw"/);
  assert.match(summary, /\[REDACTED\]/);
  assert.ok(summary.length <= 240);
});

test("distinguishes live operational read tools from meta/planning tools and matches required tool patterns", () => {
  assert.equal(isLiveInspectionTool("run_kubectl", { args: ["get", "nodes"] }), true);
  assert.equal(isLiveInspectionTool("observability_query", { query: "up" }), true);
  assert.equal(isLiveInspectionTool("bcm_health"), true);
  assert.equal(isLiveInspectionTool("run_remote_ssh", { argv: ["nvidia-smi", "-L"] }), true);
  assert.equal(isLiveInspectionTool("run_remote_ssh", { argv: ["reboot"] }), false);
  assert.equal(isLiveInspectionTool("tool_search"), false);
  assert.equal(isLiveInspectionTool("update_plan"), false);
  assert.equal(isLiveInspectionTool("artifact_write"), false);
  assert.equal(isLiveInspectionTool("run_kubectl_admin"), false);

  assert.equal(matchesRequiredTool("bcm_node_health_summary", "bcm_"), true);
  assert.equal(matchesRequiredTool("observability_query", "observability_*"), true);
  assert.equal(matchesRequiredTool("run_kubectl", "run_kubectl"), true);
  assert.equal(matchesRequiredTool("run_kubectl_admin", "run_kubectl"), false);
});

test("RunEvidenceTracker verifies scheduled cron runs before and after finishRun", () => {
  const tracker = new RunEvidenceTracker();
  const cfg = parseEvidenceGateConfig({
    mode: "block",
    requireReadTool: true,
    requireArtifact: true,
    requiredTools: ["run_kubectl"],
  });

  // Interactive non-cron run is always skipped
  const interactive = { runId: "r-web", sessionKey: "agent:default:interactive" };
  tracker.startRun(interactive);
  assert.equal(tracker.evaluate(interactive, cfg).status, "skipped");
  tracker.finishRun(interactive, cfg);

  // Cron run with only meta tool + failed kubectl fails verification
  const failedCron = { runId: "r-cron-fail", sessionKey: "agent:default:cron:weekly:run:1" };
  tracker.startRun(failedCron);
  tracker.recordToolCall(failedCron, { toolName: "tool_search", params: {} });
  tracker.recordToolCall(failedCron, { toolName: "run_kubectl", params: {}, error: "context deadline exceeded" });
  const failVerdict = tracker.finishRun(failedCron, cfg);
  assert.equal(failVerdict.status, "failed");
  assert.equal(failVerdict.missing.length, 3);
  assert.match(formatEvidenceWarning(failVerdict), /Evidence Check Warning/);
  // Cached verdict remains queryable by sessionKey even after finishRun (cron announce delivery phase)
  assert.equal(tracker.evaluate({ sessionKey: failedCron.sessionKey }, cfg).status, "failed");

  // Cron run with successful run_kubectl + artifact_write passes
  const okCron = { runId: "r-cron-ok", sessionKey: "agent:default:cron:weekly:run:2" };
  tracker.startRun(okCron);
  tracker.recordToolCall(okCron, { toolName: "run_kubectl", params: { args: ["get", "nodes"] }, durationMs: 42 });
  tracker.recordToolCall(okCron, { toolName: "artifact_write", params: { filename: "weekly.md" }, durationMs: 12 });
  const okVerdict = tracker.finishRun(okCron, cfg);
  assert.equal(okVerdict.status, "passed");
  assert.deepEqual(okVerdict.verifiedTools, ["run_kubectl"]);
  assert.equal(okVerdict.artifactWritten, true);
  assert.equal(tracker.evaluate({ sessionKey: okCron.sessionKey }, cfg).status, "passed");
});

test("GatewayAuditEmitter writes JSONL, rotates past maxBytes, emits stdout, and forwards best-effort over HTTP", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mosaic-gw-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, "audit", "gateway-events.jsonl");
  mkdirSync(join(dir, "audit"), { recursive: true });
  // Pre-seed log file at the 64 KiB rotation threshold to verify atomic rotation on next write
  writeFileSync(logPath, `${"a".repeat(65_536)}\n`, "utf8");

  const stdoutLines = [];
  const forwarded = [];
  const emitter = new GatewayAuditEmitter({
    ...parseGatewayAuditConfig({
      enabled: true,
      logPath,
      emitStdout: true,
      forwardUrl: "http://mosaic-ui:3000/api/audit/events",
      forwardTimeoutMs: 2000,
      maxBytes: 65536,
    }),
    getAuthToken: () => "machine-secret-token",
    writeStdout: (line) => stdoutLines.push(line),
    fetchImpl: async (url, init) => {
      forwarded.push({ url, headers: init?.headers, body: JSON.parse(String(init?.body || "{}")) });
      if (forwarded.length === 2) throw new Error("simulated receiver outage");
      return new Response("{}", { status: 200 });
    },
  });

  emitter.emit({ event: "tool_call", source: "cron", sessionKey: "agent:default:cron:1", toolName: "run_kubectl", success: true });
  emitter.emit({ event: "run_complete", source: "cron", sessionKey: "agent:default:cron:1", success: true });
  await emitter.flush();

  assert.equal(stdoutLines.length, 2);
  assert.match(stdoutLines[0], /^\[mosaic-gateway-audit\] /);
  assert.equal(forwarded.length, 2);
  assert.equal(forwarded[0].url, "http://mosaic-ui:3000/api/audit/events");
  assert.equal(forwarded[0].headers.Authorization, "Bearer machine-secret-token");
  assert.equal(forwarded[0].body.event, "tool_call");
  assert.equal(existsSync(logPath), true);
  assert.equal(existsSync(`${logPath}.1`), true);
  assert.ok(readFileSync(`${logPath}.1`, "utf8").length >= 65_536);
  const currentLines = readFileSync(logPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(currentLines.length, 2);
  assert.equal(currentLines[0].event, "tool_call");
  assert.equal(currentLines[1].event, "run_complete");
});

test("automation-guard wires Gateway audit trail and scheduled cron evidence gate end-to-end", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mosaic-guard-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, "gateway-events.jsonl");

  const registerGuard = (mode) => {
    const hooksMap = new Map();
    let policy;
    guardPlugin.register({
      pluginConfig: {
        editEnabled: false,
        artifactEnabled: true,
        scheduleEnabled: true,
        scheduleAllowedUserIds: ["op-1"],
        audit: { enabled: true, logPath, emitStdout: false },
        evidenceGate: { mode, requireReadTool: true, requireArtifact: true, requiredTools: [] },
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
    const emitHook = (name, ev, ctx) => {
      let out;
      for (const fn of hooksMap.get(name) || []) out = fn(ev, ctx) ?? out;
      return out;
    };
    return { emitHook, policy };
  };

  // Mode=warn: unverified scheduled cron delivery gets warning banner prepended
  const warnGuard = registerGuard("warn");
  const warnCtx = { runId: "r-warn", sessionKey: "agent:default:cron:weekly:run:warn" };
  warnGuard.emitHook("before_prompt_build", {}, warnCtx);
  assert.equal((await warnGuard.policy.evaluate({ toolName: "cron", params: {} }, warnCtx))?.block, true);
  warnGuard.emitHook("agent_end", { success: true, durationMs: 100 }, warnCtx);
  const warnOut = warnGuard.emitHook("message_sending", { content: "Weekly report summary" }, { sessionKey: warnCtx.sessionKey });
  assert.match(warnOut?.content || "", /Evidence Check Warning/);
  assert.match(warnOut?.content || "", /Weekly report summary/);

  // Mode=block: unverified scheduled cron delivery is cancelled; verified run passes untouched
  const blockGuard = registerGuard("block");
  const blockFailCtx = { runId: "r-block-fail", sessionKey: "agent:default:cron:weekly:run:block-fail" };
  blockGuard.emitHook("before_prompt_build", {}, blockFailCtx);
  blockGuard.emitHook("agent_end", { success: true }, blockFailCtx);
  const blockRes = blockGuard.emitHook("message_sending", { content: "Hallucinated summary" }, { sessionKey: blockFailCtx.sessionKey });
  assert.equal(blockRes?.cancel, true);
  assert.match(blockRes?.cancelReason || "", /evidence gate/i);

  const blockOkCtx = { runId: "r-block-ok", sessionKey: "agent:default:cron:weekly:run:block-ok" };
  blockGuard.emitHook("before_prompt_build", {}, blockOkCtx);
  blockGuard.emitHook("after_tool_call", { toolName: "run_kubectl", params: { args: ["get", "pods"] }, durationMs: 25 }, blockOkCtx);
  blockGuard.emitHook("after_tool_call", { toolName: "artifact_write", params: { filename: "weekly.md" }, durationMs: 10 }, blockOkCtx);
  blockGuard.emitHook("agent_end", { success: true, durationMs: 50 }, blockOkCtx);
  const okSend = blockGuard.emitHook("message_sending", { content: "Verified weekly summary" }, { sessionKey: blockOkCtx.sessionKey });
  assert.equal(okSend, undefined);

  // Allow serialized async file writes to settle
  await new Promise(resolve => setTimeout(resolve, 100));
  const lines = readFileSync(logPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.ok(lines.some(e => e.event === "tool_policy_denied" && e.source === "cron" && e.toolName === "cron"));
  assert.ok(lines.some(e => e.event === "evidence_gate_warn" && e.sessionKey === warnCtx.sessionKey));
  assert.ok(lines.some(e => e.event === "evidence_gate_blocked" && e.sessionKey === blockFailCtx.sessionKey));
  assert.ok(lines.some(e => e.event === "tool_call" && e.toolName === "run_kubectl" && e.success === true));
  assert.ok(lines.some(e => e.event === "run_complete" && e.sessionKey === blockOkCtx.sessionKey && e.details?.evidenceVerification?.status === "passed"));
});
