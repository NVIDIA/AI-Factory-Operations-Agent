// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  clearRunAccess,
  configureIdentityApprovalBroker,
  configureMcpToolPolicies,
  contextAllowsEdit,
  contextAllowsMutation,
  contextSkipsApproval,
  createHardwareTurnGuard,
  isReadonlyAutomationSession,
  requestIdentityApproval,
  readonlyAutomationSource,
  runAccessIdentity,
  runAccessMode,
  sessionAccessExtension,
  sessionAccessMode,
  sessionAllowsEdit,
  sessionSkipsApproval,
  setRunAccess,
  toolAccess,
  toolRequiresEdit,
} from "../files/openclaw-seed/extensions/automation-context.ts";

for (const [sessionKey, source] of [
  ["mosaic-automation-cluster-monitor-production", "cluster-monitor"],
  ["agent:default:mosaic-automation-alert-gpu-hot", "alert"],
]) {
  test(`recognizes ${source} automation`, () => {
    assert.equal(readonlyAutomationSource(sessionKey), source);
    assert.equal(isReadonlyAutomationSession(sessionKey), true);
  });
}

test("does not trust unrelated session names", () => {
  for (const sessionKey of [undefined, "main", "automation-alert-x", "mosaic-automation-unknown-x"]) {
    assert.equal(isReadonlyAutomationSession(sessionKey), false);
  }
});

const webTurn = { sessionKey: "agent:default:session-a", runId: "run-1", trigger: "user" };
const question = "A fresh NVDebug collection can take 5–30 minutes. Do you want me to start it?";
const disclosure = { role: "assistant", content: question, stopReason: "stop" };

test("a new web collection needs a completed disclosure immediately before this user turn", () => {
  for (const history of [
    [],
    [{ role: "user", content: question }],
    [{ role: "toolResult", content: question }],
    [{ role: "assistant", content: question }],
    [{ ...disclosure, stopReason: "aborted" }],
    [{ ...disclosure, stopReason: "toolUse" }],
    [{ ...disclosure, content: [{ type: "thinking", text: question }] }],
    [{ ...disclosure, content: "Do you want me to start it?" }],
    [disclosure, { role: "user", content: "no" }, { role: "assistant", content: "Cancelled." }],
  ]) {
    const guard = createHardwareTurnGuard();
    guard.begin(webTurn, history);
    const result = guard.check("hardware_analyze_dut", webTurn);
    assert.equal(result.block, true);
    assert.ok(result.blockReason.includes(question));
    for (const tool of ["hardware_triage_list", "hardware_triage_status", "hardware_triage_report"]) {
      assert.equal(guard.check(tool, webTurn), undefined);
    }
  }
});

test("one collection attempt per disclosed web turn, with no same-turn polling", () => {
  const guard = createHardwareTurnGuard();
  const history = [{ ...disclosure, content: [
    { type: "text", text: "A previous report exists.\n" },
    { type: "text", text: question.replace("–", "-") },
  ] }];
  guard.begin(webTurn, history);
  assert.equal(guard.check("hardware_analyze_dut", { ...webTurn, sessionKey: "agent:default:session-b" }).block, true);
  assert.equal(guard.check("hardware_analyze_dut", { ...webTurn, runId: "run-2" }).block, true);
  assert.equal(guard.check("hardware_analyze_dut", webTurn), undefined);
  guard.begin(webTurn, history); // a model fallback must not re-arm the same run
  assert.equal(guard.check("hardware_analyze_dut", webTurn).block, true);
  assert.equal(guard.check("hardware_triage_status", webTurn).block, true);
  assert.equal(guard.check("hardware_triage_report", webTurn).block, true);
  assert.equal(guard.check("hardware_health", webTurn), undefined);
  assert.equal(guard.check("observability_query", webTurn), undefined);
  guard.end(webTurn);
  assert.equal(guard.check("hardware_triage_status", webTurn), undefined);
  assert.equal(guard.check("hardware_analyze_dut", webTurn).block, true);
});

test("a disclosure expires unused and cannot authorize a heartbeat or a run without identity", () => {
  const guard = createHardwareTurnGuard();
  guard.begin(webTurn, [disclosure]);
  guard.end(webTurn);
  assert.equal(guard.check("hardware_analyze_dut", webTurn).block, true);
  for (const turn of [{ ...webTurn, trigger: "heartbeat" }, { ...webTurn, runId: undefined }]) {
    guard.begin(turn, [disclosure]);
    assert.equal(guard.check("hardware_analyze_dut", turn).block, true);
  }
  assert.equal(guard.check("hardware_analyze_dut", { sessionKey: "agent:default:slack" }), undefined);
});

test("defaults conversations to view and never enables automation edits", () => {
  assert.equal(sessionAccessMode(undefined), "view");
  assert.equal(sessionAccessMode({ mode: "view" }), "view");
  assert.equal(sessionAccessMode({ mode: "edit" }), "edit");
  assert.equal(sessionAccessMode({ mode: "auto" }), "auto");
  assert.equal(sessionAllowsEdit("agent:default:interactive", { mode: "edit" }), true);
  assert.equal(sessionAllowsEdit("agent:default:interactive", { mode: "auto" }), true);
  assert.equal(sessionSkipsApproval("agent:default:interactive", { mode: "edit" }), false);
  assert.equal(sessionSkipsApproval("agent:default:interactive", { mode: "auto" }), true);
  assert.equal(sessionAllowsEdit("agent:default:interactive", undefined), false);
  assert.equal(sessionAllowsEdit("agent:default:mosaic-automation-cluster-monitor-local", { mode: "edit" }), false);
  assert.equal(sessionSkipsApproval("agent:default:mosaic-automation-cluster-monitor-local", { mode: "auto" }), false);
});

test("allows mutations only when editing is enabled and the conversation permits it", () => {
  const view = { getSessionExtension: () => ({ mode: "view" }) };
  const edit = { getSessionExtension: () => ({ mode: "edit" }) };
  const automation = {
    sessionKey: "agent:default:mosaic-automation-alert-test",
    getSessionExtension: () => ({ mode: "edit" }),
  };
  assert.equal(contextAllowsMutation(false, view), false);
  assert.equal(contextAllowsMutation(true, view), false);
  assert.equal(contextAllowsMutation(false, edit), false);
  assert.equal(contextAllowsMutation(true, edit), true);
  assert.equal(contextAllowsMutation(true, automation), false);
});

test("uses verified Slack identity access without changing non-Slack sessions", async () => {
  const slack = { runId: "run-slack", sessionKey: "agent:default:slack" };
  const web = {
    sessionKey: "agent:default:web",
    getSessionExtension: () => ({ mode: "auto" }),
  };
  setRunAccess(slack.runId, { mode: "edit", provider: "slack", senderId: "U22222222" });
  assert.equal(runAccessMode(slack), "edit");
  assert.deepEqual(runAccessIdentity(slack), {
    mode: "edit",
    provider: "slack",
    senderId: "U22222222",
  });
  assert.equal(contextAllowsEdit(slack), true);
  assert.equal(contextSkipsApproval(slack), false);
  assert.equal(runAccessMode(web), "auto");
  assert.equal(contextSkipsApproval(web), true);

  configureIdentityApprovalBroker(async (access) => access.senderId === "U22222222" ? "allow" : "deny");
  assert.equal(await requestIdentityApproval(slack, { title: "Change", description: "Exact operation" }), "allow");
  assert.equal(await requestIdentityApproval(web, { title: "Change", description: "Exact operation" }), undefined);
  configureIdentityApprovalBroker(undefined);
  clearRunAccess(slack.runId);
  assert.equal(runAccessMode(slack), "view");
});

test("fails closed when a Slack Edit run has no identity approval broker", async () => {
  setRunAccess("run-no-broker", { mode: "edit", provider: "slack", senderId: "U22222222" });
  configureIdentityApprovalBroker(undefined);
  assert.equal(
    await requestIdentityApproval(
      { runId: "run-no-broker" },
      { title: "Change", description: "Exact operation" },
    ),
    "deny",
  );
  clearRunAccess("run-no-broker");
});

test("projects and registers access state in every approval-owning plugin", () => {
  assert.deepEqual(sessionAccessExtension.project({ state: { mode: "auto" } }), { mode: "auto" });
  for (const plugin of ["automation-guard", "kubernetes", "bcm", "remote-ssh"]) {
    const source = readFileSync(
      new URL(`../files/openclaw-seed/extensions/${plugin}/index.ts`, import.meta.url),
      "utf8",
    );
    assert.match(source, /registerSessionExtension\(sessionAccessExtension\)/, plugin);
  }
});

test("separates sandbox execution from external tool permissions", () => {
  for (const tool of [
    "write", "edit", "apply_patch",
    "run_kubectl_admin", "bcm_execute_cmsh_admin", "bcm_add_note", "bcm_remove_note",
  ]) {
    assert.equal(toolRequiresEdit(tool), true, tool);
  }
  assert.equal(toolRequiresEdit("dashboard_create"), false);
  assert.equal(toolRequiresEdit("grafana_dashboard_create"), false);
  assert.equal(toolRequiresEdit("run_kubectl"), false);
  assert.equal(toolRequiresEdit("hardware_analyze_dut"), false);
  assert.equal(toolRequiresEdit("bcm_execute_cmsh"), false);
  assert.equal(toolRequiresEdit("observability_query"), false);
  assert.equal(toolRequiresEdit("third_party_delete_cluster"), true);
  assert.equal(toolAccess("third_party_delete_cluster"), "unknown");
  assert.equal(toolRequiresEdit("exec", { command: "nvidia-smi -L" }), false);
  for (const params of [
    { command: "touch /tmp/report" },
    { command: "printf sample | wc -c", workdir: "/tmp" },
    { command: "python -c 'print(2 + 3)'", timeout: 30 },
  ]) assert.equal(toolRequiresEdit("exec", params), false);
  assert.equal(toolRequiresEdit("run_remote_ssh", { host: "node-1", argv: ["ipmitool", "mc", "info"] }), false);
  assert.equal(toolRequiresEdit("run_remote_ssh", { host: "node-1", argv: ["reboot"] }), true);
});

test("applies explicit per-server MCP tool access without trusting unknown servers", () => {
  configureMcpToolPolicies({
    readserver: { defaultAccess: "view", viewTools: [] },
    mixed: { defaultAccess: "edit", viewTools: ["inspect"] },
  });
  assert.equal(toolAccess("readserver__future_tool"), "read");
  assert.equal(toolAccess("mixed__inspect"), "read");
  assert.equal(toolAccess("mixed__delete"), "edit");
  assert.equal(toolAccess("unconfigured__inspect"), "unknown");
  configureMcpToolPolicies(undefined);
});

// Dashboard persistence is an observation workflow, not infrastructure mutation.
test("View permits dashboard authoring while infrastructure changes still require Edit", () => {
  for (const name of ["dashboard_create", "grafana_dashboard_create"]) {
    assert.equal(toolRequiresEdit(name), false, name);
  }
  for (const name of ["run_kubectl_admin", "bcm_execute_cmsh_admin", "apply_patch"]) {
    assert.equal(toolRequiresEdit(name), true, name);
  }
});

test("web status lookups are limited to one snapshot per ticket per run", () => {
  const guard = createHardwareTurnGuard();
  const check = (id, context = webTurn) => guard.check("hardware_triage_status", context, { triage_id: id });
  assert.equal(check("ticket-a"), undefined);
  assert.equal(check(" TICKET-A ").block, true);
  assert.equal(check("ticket-b"), undefined);
  assert.equal(guard.check("hardware_triage_report", webTurn, { triage_id: "ticket-a" }), undefined);
  assert.equal(check("ticket-a", { ...webTurn, runId: "run-2" }), undefined);
  assert.equal(check("ticket-a", { ...webTurn, sessionKey: "agent:default:session-b" }), undefined);
  for (let i = 0; i < 2; i++) {
    assert.equal(check("ticket-a", { ...webTurn, sessionKey: "agent:default:slack" }), undefined);
  }
  guard.end(webTurn);
  assert.equal(check("ticket-a"), undefined);
});
