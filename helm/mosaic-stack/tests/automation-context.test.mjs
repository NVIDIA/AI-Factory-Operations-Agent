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
  contextAllowsSchedule,
  contextSkipsApproval,
  detectEnabledConnectors,
  evaluateToolPolicy,
  formatRuntimeCapabilitiesContext,
  isInfraMutatingTool,
  isReadonlyAutomationSession,
  isScheduledCronSession,
  isWorkspaceWriteTool,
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

test("classifies artifact and schedule tools in dedicated scopes without loosening infrastructure Edit", () => {
  assert.equal(toolAccess("artifact_write"), "artifact");
  assert.equal(toolAccess("artifact_list"), "artifact");
  assert.equal(toolAccess("cron"), "schedule");
  assert.equal(toolRequiresEdit("artifact_write"), false);
  assert.equal(toolRequiresEdit("cron"), false);
  assert.equal(toolAccess("run_kubectl_admin"), "edit");
  assert.equal(toolRequiresEdit("run_kubectl_admin"), true);
  assert.equal(toolRequiresEdit("write"), true);

  // Explicitly separates infrastructure mutations from sandbox workspace file writes
  assert.equal(isInfraMutatingTool("run_kubectl_admin"), true);
  assert.equal(isInfraMutatingTool("run_remote_ssh", { argv: ["reboot"] }), true);
  assert.equal(isInfraMutatingTool("run_remote_ssh", { argv: ["ipmitool", "mc", "info"] }), false);
  assert.equal(isInfraMutatingTool("write"), false);
  assert.equal(isWorkspaceWriteTool("write"), true);
  assert.equal(isWorkspaceWriteTool("edit"), true);
  assert.equal(isWorkspaceWriteTool("apply_patch"), true);
  assert.equal(isWorkspaceWriteTool("run_kubectl_admin"), false);

  assert.equal(isScheduledCronSession("agent:default:cron:job-1:run:abc"), true);
  assert.equal(isScheduledCronSession("agent:default:interactive"), false);

  // Authorized IM operator
  const opRun = { runId: "run-sched-op", sessionKey: "agent:default:msteams-graph:group" };
  setRunAccess(opRun.runId, { mode: "view", provider: "msteams-graph", senderId: "User-Guid-1" });
  assert.equal(contextAllowsSchedule(false, ["user-guid-1"], opRun), false);
  assert.equal(contextAllowsSchedule(true, ["user-guid-1"], opRun), true);
  assert.equal(contextAllowsSchedule(true, ["other-guid"], opRun), false);
  assert.equal(contextAllowsSchedule(true, [], opRun), true);
  assert.equal(
    contextAllowsSchedule(true, ["user-guid-1"], {
      runId: opRun.runId,
      sessionKey: "agent:default:cron:job-1:run:nested",
    }),
    false,
  );
  clearRunAccess(opRun.runId);

  // Fail closed when an IM channel run lacks a verified senderId and allowlist is set
  const missingSenderIm = { runId: "run-im-no-sender", sessionKey: "agent:default:msteams-graph:group" };
  setRunAccess(missingSenderIm.runId, { mode: "view", provider: "msteams-graph" });
  assert.equal(contextAllowsSchedule(true, ["user-guid-1"], missingSenderIm), false);
  clearRunAccess(missingSenderIm.runId);
  assert.equal(contextAllowsSchedule(true, ["user-guid-1"], { sessionKey: "agent:default:slack:group:C123" }), false);

  // Interactive Web UI sessions respect explicit allowWebUi toggle
  const webCtx = { sessionKey: "agent:default:interactive" };
  assert.equal(contextAllowsSchedule(true, ["user-guid-1"], webCtx, { allowWebUi: true }), true);
  assert.equal(contextAllowsSchedule(true, ["user-guid-1"], webCtx, { allowWebUi: false }), false);

  // Single-source-of-truth evaluateToolPolicy & unified runtime capabilities header
  const policy = {
    editEnabled: false,
    artifactEnabled: true,
    scheduleEnabled: true,
    scheduleAllowedUserIds: ["user-guid-1"],
    scheduleAllowWebUi: true,
  };
  assert.deepEqual(evaluateToolPolicy(policy, "artifact_write", {}, webCtx), { decision: "allow", access: "artifact" });
  const writeDenied = evaluateToolPolicy(policy, "write", {}, webCtx);
  assert.equal(writeDenied.decision, "block");
  assert.match(writeDenied.reason, /artifact_write/);
  const capsHeader = formatRuntimeCapabilitiesContext(policy, webCtx);
  assert.match(capsHeader, /ai_factory_operations_agent_access_mode=view/);
  assert.match(capsHeader, /ai_factory_operations_agent_capabilities=read,artifact,schedule/);
  assert.doesNotMatch(capsHeader, /ai_factory_operations_agent_connectors=/);
  assert.match(capsHeader, /'read' permits ALL registered read-only inspection and connector tools/);
  assert.match(capsHeader, /not only file reads/);

  const capsWithConnectors = formatRuntimeCapabilitiesContext(
    {
      ...policy,
      enabledConnectors: ["kubernetes", "observability", "Kubernetes", "iraop", "hardware-agent"],
    },
    webCtx,
    "Authoritative.",
  );
  assert.match(capsWithConnectors, /ai_factory_operations_agent_connectors=kubernetes,observability,iraop,hardware-agent/);
  assert.match(capsWithConnectors, /including the enabled connectors listed above plus file read/);
  assert.match(capsWithConnectors, /A policy denial on one tool \(e\.g\., exec\) does not disable other read-only connectors/);
  assert.match(capsWithConnectors, /Authoritative\./);
});

test("detectEnabledConnectors derives active connectors from runtime OpenClaw config", () => {
  const connectors = detectEnabledConnectors({
    plugins: {
      entries: {
        "automation-guard": { enabled: true },
        llm: { enabled: true },
        openshell: { enabled: true },
        "mosaic-artifacts": { enabled: true },
        slack: { enabled: true },
        kubernetes: { enabled: true },
        observability: { enabled: true, config: { lokiUrl: "http://loki:3100" } },
        grafana: { enabled: true },
        iraop: { enabled: true },
        bcm: { enabled: false },
        duckduckgo: { enabled: true },
      },
    },
    mcpServers: {
      "runai-ops": { url: "http://mcp-runai-ops:8080/mcp" },
    },
  });
  assert.deepEqual(connectors, [
    "kubernetes",
    "observability",
    "loki",
    "grafana",
    "iraop",
    "web-search",
    "runai-ops",
  ]);
});
