// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  clearRunAccess,
  configureIdentityApprovalBroker,
  configureMcpToolPolicies,
  contextAllowsMutation,
  contextAllowsSchedule,
  contextSkipsApproval,
  isReadonlyAutomationSession,
  isScheduledCronSession,
  requestIdentityApproval,
  runAccessIdentity,
  sessionAccessExtension,
  setRunAccess,
  toolAccess,
  toolRequiresEdit,
} from "../automation-context.ts";
import { installSlackApprovalBroker } from "./slack-approval.ts";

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
    const artifactEnabled = pluginConfig.artifactEnabled === true;
    const scheduleEnabled = pluginConfig.scheduleEnabled === true;
    const scheduleAllowedUserIds = Array.isArray(pluginConfig.scheduleAllowedUserIds)
      ? pluginConfig.scheduleAllowedUserIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    const hitl = pluginConfig.hitl !== false;
    const approvalTimeoutMs = typeof pluginConfig.approvalTimeoutMs === "number"
      ? pluginConfig.approvalTimeoutMs
      : 120_000;
    configureMcpToolPolicies(pluginConfig.mcpToolPolicies);
    const slackEditUserIds = Array.isArray(pluginConfig.slackEditUserIds)
      ? pluginConfig.slackEditUserIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    api.on("before_prompt_build", (_event, context) => {
      const provider = String(context.channel || context.messageProvider || "");
      if (!provider || provider === "slack" || !context.senderId) return;
      setRunAccess(context.runId, {
        mode: "view",
        provider,
        senderId: String(context.senderId),
      });
    });
    api.on("agent_end", (_event, context) => {
      if (runAccessIdentity(context)?.provider !== "slack") clearRunAccess(context.runId);
    });
    if (slackEnabled) {
      configureIdentityApprovalBroker(installSlackApprovalBroker(api, slackEditUserIds));
      api.on("before_prompt_build", (_event, context) => {
        if (context.channel !== "slack" && context.messageProvider !== "slack") return;
        const mode = editEnabled && context.senderId && slackEditUserIds.includes(context.senderId)
          ? "edit"
          : "view";
        setRunAccess(context.runId, {
          mode,
          provider: "slack",
          ...(context.senderId ? { senderId: context.senderId } : {}),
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
        let access = "unknown";
        try {
          access = toolAccess(event.toolName, event.params);
          mutating = toolRequiresEdit(event.toolName, event.params);
        } catch {
          mutating = true;
        }
        if (!mutating) return;
        if (access === "artifact") {
          if (artifactEnabled) return;
          return {
            block: true,
            blockReason: "Artifact publishing is disabled by deployment policy.",
          };
        }
        if (access === "schedule") {
          if (contextAllowsSchedule(scheduleEnabled, scheduleAllowedUserIds, context)) return;
          return {
            block: true,
            blockReason: isScheduledCronSession(context.sessionKey)
              ? "Scheduled runs cannot recursively modify cron schedules."
              : "Scheduling is disabled or restricted to authorized operators.",
          };
        }
        const automated = isReadonlyAutomationSession(context.sessionKey) || isScheduledCronSession(context.sessionKey);
        if (automated || !contextAllowsMutation(editEnabled, context)) return {
          block: true,
          blockReason: "This tool call is not permitted by the session access policy. Other tool calls and integrations may still be available; this denial applies only to the attempted call.",
        };
        if (access !== "unknown" || !hitl || contextSkipsApproval(context)) return;
        const approval = {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          title: "Unclassified tool",
          description: `Allow ${event.toolName || "this unclassified tool"} for this request?`.slice(0, 256),
          severity: "critical" as const,
          timeoutMs: approvalTimeoutMs,
        };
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
