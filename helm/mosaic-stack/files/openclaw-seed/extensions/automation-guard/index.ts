// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  clearRunAccess,
  configureIdentityApprovalBroker,
  configureMcpToolPolicies,
  contextAllowsToolMutation,
  contextSkipsApproval,
  isReadonlyAutomationSession,
  normalizeEditDomains,
  requestIdentityApproval,
  sessionAccessExtension,
  setRunAccess,
  toolAccess,
  toolMutationDomain,
  toolRequiresEdit,
  toolRequiresGuardApproval,
  type ToolAccess,
} from "../automation-context.ts";
import { installSlackApprovalBroker } from "./slack-approval.ts";

function formatGuardApproval(toolName: unknown, params: unknown, access: ToolAccess, timeoutMs: number, toolCallId?: string) {
  const safeName = typeof toolName === "string" && toolName.trim() ? toolName.trim() : "";
  if (access === "unknown") {
    return {
      toolCallId,
      toolName: safeName || undefined,
      title: "Unclassified tool",
      description: `Allow ${safeName || "this unclassified tool"} for this request?`.slice(0, 256),
      severity: "critical" as const,
      timeoutMs,
    };
  }
  const target = toolMutationDomain(toolName, params);
  const title = target?.domain === "mcp"
    ? `MCP tool on ${target.server || "server"}`.slice(0, 80)
    : "Workspace write tool";
  return {
    toolCallId,
    toolName: safeName || undefined,
    title,
    description: `Allow ${safeName || "this edit tool"} for this request?`.slice(0, 256),
    severity: "warning" as const,
    timeoutMs,
  };
}

export default definePluginEntry({
  id: "automation-guard",
  name: "Automation Guard",
  description: "Enforces read-only automation and per-conversation View, Edit, and Auto modes.",
  register(api) {
    const editEnabled = Boolean(
      api.pluginConfig
      && typeof api.pluginConfig === "object"
      && !Array.isArray(api.pluginConfig)
      && (api.pluginConfig as { editEnabled?: unknown }).editEnabled === true,
    );
    const pluginConfig = api.pluginConfig && typeof api.pluginConfig === "object" && !Array.isArray(api.pluginConfig)
      ? api.pluginConfig as Record<string, unknown>
      : {};
    const slackEnabled = pluginConfig.slackEnabled === true;
    const hitl = pluginConfig.hitl !== false;
    const approvalTimeoutMs = typeof pluginConfig.approvalTimeoutMs === "number"
      ? pluginConfig.approvalTimeoutMs
      : 120_000;
    const editDomains = normalizeEditDomains(pluginConfig.editDomains);
    configureMcpToolPolicies(pluginConfig.mcpToolPolicies);
    const slackEditUserIds = Array.isArray(pluginConfig.slackEditUserIds)
      ? pluginConfig.slackEditUserIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    if (slackEnabled) {
      configureIdentityApprovalBroker(installSlackApprovalBroker(api, slackEditUserIds), "slack");
      api.on("before_prompt_build", (_event, context) => {
        if (context.channel !== "slack" && context.messageProvider !== "slack") return;
        const mode = editEnabled && context.senderId && slackEditUserIds.includes(context.senderId)
          ? "edit"
          : "view";
        setRunAccess(context.runId, {
          mode,
          provider: "slack",
          ...(context.senderId ? { senderId: context.senderId } : {}),
          ...(editDomains ? { domains: editDomains } : {}),
        });
        return {
          prependContext: `[Runtime Context]\nai_factory_operations_agent_access_mode=${mode}\nThis access mode is authoritative for the current Slack user.`,
        };
      });
      api.on("agent_end", (_event, context) => clearRunAccess(context.runId));
    }
    api.session.state.registerSessionExtension(sessionAccessExtension);
    api.registerTrustedToolPolicy({
      id: "session-access",
      description: "Blocks mutating tools in automated and view-mode sessions.",
      async evaluate(event, context) {
        let mutating = false;
        let access: ToolAccess = "unknown";
        let guardApproval = true;
        try {
          access = toolAccess(event.toolName, event.params);
          mutating = toolRequiresEdit(event.toolName, event.params);
          guardApproval = toolRequiresGuardApproval(event.toolName, event.params);
        } catch {
          mutating = true;
          access = "unknown";
          guardApproval = true;
        }
        if (!mutating) return;
        const automated = isReadonlyAutomationSession(context.sessionKey);
        if (automated || !contextAllowsToolMutation(editEnabled, context, event.toolName, event.params, editDomains)) return {
          block: true,
          blockReason: "This tool call is not permitted by the session access policy. Other tool calls and integrations may still be available; this denial applies only to the attempted call.",
        };
        if (!guardApproval || !hitl || contextSkipsApproval(context)) return;
        const approval = formatGuardApproval(event.toolName, event.params, access, approvalTimeoutMs, event.toolCallId);
        const identityDecision = await requestIdentityApproval(context, approval);
        if (identityDecision === "allow") return;
        if (identityDecision) return {
          block: true,
          blockReason: identityDecision === "timeout" ? "Approval timed out." : "Action denied by user.",
        };
        return {
          requireApproval: {
            ...approval,
            timeoutBehavior: "deny",
          },
        };
      },
    });
  },
});
