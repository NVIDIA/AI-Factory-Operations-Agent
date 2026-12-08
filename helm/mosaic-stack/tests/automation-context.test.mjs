// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import {
  clearRunAccess,
  configureIdentityApprovalBroker,
  configureMcpToolPolicies,
  contextAllowsEdit,
  contextAllowsMutation,
  contextAllowsToolMutation,
  contextSkipsApproval,
  domainSelectorAllows,
  isReadonlyAutomationSession,
  normalizeEditDomains,
  registerIdentityApprovalBroker,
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
  toolHasDomainApproval,
  toolMutationDomain,
  toolRequiresEdit,
  toolRequiresGuardApproval,
} from "../files/openclaw-seed/extensions/automation-context.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "openclaw/plugin-sdk/plugin-entry") {
      return {
        url: "data:text/javascript,export const definePluginEntry = entry => entry;",
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { default: automationGuardPlugin } = await import(
  "../files/openclaw-seed/extensions/automation-guard/index.ts"
);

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

test("distinguishes domain-approved mutations from tools requiring automation-guard HITL", () => {
  configureMcpToolPolicies({
    inventory: { defaultAccess: "edit", viewTools: ["lookup"] },
  });
  for (const tool of [
    "run_kubectl_admin",
    "bcm_execute_cmsh_admin",
    "bcm_add_note",
    "bcm_remove_note",
    "run_remote_ssh",
  ]) {
    assert.equal(toolHasDomainApproval(tool), true, tool);
    assert.equal(toolRequiresGuardApproval(tool, { host: "node-1", argv: ["reboot"] }), false, tool);
  }
  for (const tool of ["write", "edit", "apply_patch", "inventory__delete", "unregistered_tool"]) {
    assert.equal(toolHasDomainApproval(tool), false, tool);
    assert.equal(toolRequiresGuardApproval(tool), true, tool);
  }
  assert.equal(toolRequiresGuardApproval("inventory__lookup"), false);
  assert.equal(toolRequiresGuardApproval("run_kubectl"), false);
  configureMcpToolPolicies(undefined);
});

test("enforces HITL approval in automation-guard for non-delegated edit tools without double-prompting domain plugins", async () => {
  let evaluatePolicy;
  automationGuardPlugin.register({
    pluginConfig: {
      editEnabled: true,
      hitl: true,
      approvalTimeoutMs: 45_000,
      mcpToolPolicies: {
        inventory: { defaultAccess: "edit", viewTools: ["lookup"] },
      },
    },
    session: { state: { registerSessionExtension() {} } },
    registerTrustedToolPolicy(policy) {
      evaluatePolicy = policy.evaluate;
    },
  });

  const viewCtx = { sessionKey: "agent:default:web", getSessionExtension: () => ({ mode: "view" }) };
  const editCtx = { sessionKey: "agent:default:web", getSessionExtension: () => ({ mode: "edit" }) };
  const autoCtx = { sessionKey: "agent:default:web", getSessionExtension: () => ({ mode: "auto" }) };

  assert.equal(await evaluatePolicy({ toolName: "inventory__lookup", params: {} }, viewCtx), undefined);
  assert.equal((await evaluatePolicy({ toolName: "inventory__delete", params: {} }, viewCtx))?.block, true);

  // Configured mutating MCP tool and workspace writes require HITL approval in Edit mode
  const mcpApproval = await evaluatePolicy(
    { toolCallId: "call-mcp-1", toolName: "inventory__delete", params: {} },
    editCtx,
  );
  assert.equal(mcpApproval?.requireApproval?.severity, "warning");
  assert.equal(mcpApproval?.requireApproval?.title, "MCP tool on inventory");
  assert.equal(mcpApproval?.requireApproval?.timeoutMs, 45_000);
  assert.equal(mcpApproval?.requireApproval?.timeoutBehavior, "deny");

  const wsApproval = await evaluatePolicy(
    { toolCallId: "call-ws-1", toolName: "write", params: {} },
    editCtx,
  );
  assert.equal(wsApproval?.requireApproval?.severity, "warning");
  assert.equal(wsApproval?.requireApproval?.title, "Workspace write tool");

  // Unknown tools retain critical approval severity
  const unknownApproval = await evaluatePolicy(
    { toolCallId: "call-unk-1", toolName: "custom_unclassified", params: {} },
    editCtx,
  );
  assert.equal(unknownApproval?.requireApproval?.severity, "critical");
  assert.equal(unknownApproval?.requireApproval?.title, "Unclassified tool");

  // Delegated domain tools pass through automation-guard in Edit so their domain plugin prompts once
  assert.equal(await evaluatePolicy({ toolName: "run_kubectl_admin", params: {} }, editCtx), undefined);
  assert.equal(
    await evaluatePolicy({ toolName: "run_remote_ssh", params: { host: "n1", argv: ["reboot"] } }, editCtx),
    undefined,
  );

  // Auto mode skips per-call approval while still enforcing validation and domain gates
  assert.equal(await evaluatePolicy({ toolName: "inventory__delete", params: {} }, autoCtx), undefined);
  assert.equal(await evaluatePolicy({ toolName: "write", params: {} }, autoCtx), undefined);

  configureMcpToolPolicies(undefined);
});

test("scopes Edit mutations by configured and session domains with fail-closed invalid selectors", () => {
  configureMcpToolPolicies({
    inventory: { defaultAccess: "edit", viewTools: [] },
    tickets: { defaultAccess: "edit", viewTools: [] },
  });
  assert.deepEqual(toolMutationDomain("run_kubectl_admin"), { domain: "kubernetes" });
  assert.deepEqual(toolMutationDomain("bcm_execute_cmsh_admin"), { domain: "bcm" });
  assert.deepEqual(toolMutationDomain("run_remote_ssh", { argv: ["reboot"] }), { domain: "ssh" });
  assert.equal(toolMutationDomain("run_remote_ssh", { argv: ["nvidia-smi", "-L"] }), undefined);
  assert.deepEqual(toolMutationDomain("write"), { domain: "workspace" });
  assert.deepEqual(toolMutationDomain("inventory__delete"), { domain: "mcp", server: "inventory" });
  assert.deepEqual(toolMutationDomain("mystery_tool"), { domain: "unknown" });

  const k8sOnlySession = {
    sessionKey: "agent:default:web",
    getSessionExtension: () => ({ mode: "edit", domains: ["kubernetes", "mcp:inventory"] }),
  };
  assert.deepEqual(sessionAccessExtension.project({ state: { mode: "edit", domains: ["Kubernetes", "mcp:inventory"] } }), {
    mode: "edit",
    domains: ["kubernetes", "mcp:inventory"],
  });
  assert.equal(contextAllowsToolMutation(true, k8sOnlySession, "run_kubectl_admin"), true);
  assert.equal(contextAllowsToolMutation(true, k8sOnlySession, "inventory__delete"), true);
  assert.equal(contextAllowsToolMutation(true, k8sOnlySession, "tickets__close"), false);
  assert.equal(contextAllowsToolMutation(true, k8sOnlySession, "bcm_execute_cmsh_admin"), false);
  assert.equal(contextAllowsToolMutation(true, k8sOnlySession, "write"), false);

  // Deployment editDomains intersect with session domains: session cannot widen deployment scope
  assert.equal(contextAllowsToolMutation(true, k8sOnlySession, "inventory__delete", {}, ["kubernetes"]), false);
  assert.equal(contextAllowsToolMutation(true, k8sOnlySession, "run_kubectl_admin", {}, ["kubernetes"]), true);

  // Corrupt or unrecognized non-empty domain lists fail closed instead of opening all domains
  assert.equal(domainSelectorAllows(["not-a-valid-domain"], { domain: "kubernetes" }), false);
  assert.deepEqual(normalizeEditDomains("corrupt"), []);
  const corruptSession = {
    sessionKey: "agent:default:web",
    getSessionExtension: () => ({ mode: "edit", domains: ["not-a-valid-domain"] }),
  };
  assert.equal(contextAllowsToolMutation(true, corruptSession, "run_kubectl_admin"), false);

  configureMcpToolPolicies(undefined);
});

test("supports channel-agnostic identity approval brokers and expires stale runAccess entries", async () => {
  const baseNow = Date.now();
  const teamsCtx = { runId: "run-teams-1", sessionKey: "agent:default:msteams" };
  setRunAccess(teamsCtx.runId, { mode: "edit", provider: "msteams", senderId: "aad-user-1" }, { now: baseNow, ttlMs: 5_000 });

  // Fails closed for any non-webchat IM provider without a registered broker
  assert.equal(
    await requestIdentityApproval(teamsCtx, { title: "Update", description: "Update ticket" }),
    "deny",
  );

  registerIdentityApprovalBroker("msteams", async (access) => access.senderId === "aad-user-1" ? "allow" : "deny");
  assert.equal(runAccessMode(teamsCtx, baseNow + 4_999), "edit");
  assert.equal(runAccessMode(teamsCtx, baseNow + 5_000), "view");
  assert.equal(runAccessIdentity(teamsCtx, baseNow + 5_000), undefined);

  setRunAccess("run-teams-2", { mode: "edit", provider: "msteams", senderId: "aad-user-1" });
  assert.equal(
    await requestIdentityApproval({ runId: "run-teams-2" }, { title: "Update", description: "Update ticket" }),
    "allow",
  );
  registerIdentityApprovalBroker("msteams", undefined);
  clearRunAccess("run-teams-2");
});
