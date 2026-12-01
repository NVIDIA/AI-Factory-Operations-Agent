// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  clearRunAccess,
  configureIdentityApprovalBroker,
  configureMcpToolPolicies,
  evaluateToolPolicy,
  formatRuntimeCapabilitiesContext,
  requestIdentityApproval,
  sessionAccessExtension,
  setRunAccess,
  type ScopedPolicyConfig,
} from "../automation-context.ts";
import { installSlackApprovalBroker } from "./slack-approval.ts";

export default definePluginEntry({
  id: "automation-guard",
  name: "Automation Guard",
  description: "Enforces read-only automation, scoped capabilities, and per-conversation View, Edit, and Auto modes.",
  register(api) {
    const pluginConfig = api.pluginConfig && typeof api.pluginConfig === "object" && !Array.isArray(api.pluginConfig)
      ? api.pluginConfig as Record<string, unknown>
      : {};
    const editEnabled = pluginConfig.editEnabled === true;
    const slackEnabled = pluginConfig.slackEnabled === true;
    const artifactEnabled = pluginConfig.artifactEnabled === true;
    const scheduleEnabled = pluginConfig.scheduleEnabled === true;
    const scheduleAllowWebUi = pluginConfig.scheduleAllowWebUi !== false;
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

    const policy: ScopedPolicyConfig = {
      editEnabled,
      artifactEnabled,
      scheduleEnabled,
      scheduleAllowedUserIds,
      scheduleAllowWebUi,
    };

    if (slackEnabled) {
      configureIdentityApprovalBroker(installSlackApprovalBroker(api, slackEditUserIds));
    }

    // Unified per-run access identity and capability declaration across all channels.
    api.on("before_prompt_build", (_event, context) => {
      const provider = String(context.channel || context.messageProvider || "");
      if (slackEnabled && provider === "slack") {
        const mode = editEnabled && context.senderId && slackEditUserIds.includes(context.senderId)
          ? "edit"
          : "view";
        setRunAccess(context.runId, {
          mode,
          provider: "slack",
          ...(context.senderId ? { senderId: context.senderId } : {}),
        });
        return {
          prependContext: formatRuntimeCapabilitiesContext(
            policy,
            context,
            "This access mode and capability list are authoritative for the current Slack user.",
          ),
        };
      }
      if (provider && provider !== "webchat") {
        setRunAccess(context.runId, {
          mode: "view",
          provider,
          ...(context.senderId ? { senderId: String(context.senderId) } : {}),
        });
      }
      return {
        prependContext: formatRuntimeCapabilitiesContext(
          policy,
          context,
          "This access mode and capability list are authoritative for the current session.",
        ),
      };
    });
    api.on("agent_end", (_event, context) => clearRunAccess(context.runId));

    api.session.state.registerSessionExtension(sessionAccessExtension);
    api.registerTrustedToolPolicy({
      id: "session-access",
      description: "Enforces scoped read, artifact, schedule, and Edit/HITL tool policies.",
      async evaluate(event, context) {
        const result = evaluateToolPolicy(policy, event.toolName, event.params, context, { hitl });
        if (result.decision === "allow") return;
        if (result.decision === "block") {
          return {
            block: true,
            blockReason: result.reason,
          };
        }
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
