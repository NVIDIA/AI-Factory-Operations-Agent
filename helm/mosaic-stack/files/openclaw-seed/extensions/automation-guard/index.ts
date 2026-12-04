// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  clearRunAccess,
  configureIdentityApprovalBroker,
  configureMcpToolPolicies,
  detectEnabledConnectors,
  evaluateToolPolicy,
  formatRuntimeCapabilitiesContext,
  isScheduledCronSession,
  requestIdentityApproval,
  runAccessIdentity,
  sessionAccessExtension,
  setRunAccess,
  type ScopedPolicyConfig,
} from "../automation-context.ts";
import {
  formatEvidenceWarning,
  GatewayAuditEmitter,
  inferSessionSource,
  parseEvidenceGateConfig,
  parseGatewayAuditConfig,
  RunEvidenceTracker,
  sanitizeParamsSummary,
} from "../gateway-audit.ts";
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
    const configuredConnectors = Array.isArray(pluginConfig.enabledConnectors)
      ? pluginConfig.enabledConnectors.filter((name): name is string => typeof name === "string" && name.trim().length > 0)
      : [];
    const enabledConnectors = configuredConnectors.length > 0
      ? configuredConnectors
      : detectEnabledConnectors(api.config);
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
      enabledConnectors,
    };
    const auditEmitter = new GatewayAuditEmitter(parseGatewayAuditConfig(pluginConfig.audit));
    const evidenceGate = parseEvidenceGateConfig(pluginConfig.evidenceGate);
    const evidenceTracker = new RunEvidenceTracker();

    if (slackEnabled) {
      configureIdentityApprovalBroker(installSlackApprovalBroker(api, slackEditUserIds));
    }

    // Unified per-run access identity and capability declaration across all channels.
    api.on("before_prompt_build", (_event, context) => {
      if (auditEmitter.enabled || evidenceGate.mode !== "off") {
        evidenceTracker.startRun(context);
      }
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

    api.on("after_tool_call", (event, context) => {
      const ctx = {
        ...context,
        runId: context?.runId || (typeof event?.runId === "string" ? event.runId : undefined),
      };
      const recorded = (auditEmitter.enabled || evidenceGate.mode !== "off")
        ? evidenceTracker.recordToolCall(ctx, event || {})
        : undefined;
      if (auditEmitter.enabled && recorded) {
        const senderId = runAccessIdentity(ctx)?.senderId;
        auditEmitter.emit({
          event: "tool_call",
          source: inferSessionSource(ctx),
          sessionKey: ctx.sessionKey,
          runId: ctx.runId,
          ...(senderId ? { senderId } : {}),
          toolName: recorded.toolName,
          ...(typeof event?.toolCallId === "string" ? { toolCallId: event.toolCallId } : {}),
          access: recorded.access,
          success: recorded.success,
          ...(recorded.durationMs !== undefined ? { durationMs: recorded.durationMs } : {}),
          ...(recorded.error ? { error: recorded.error } : {}),
          paramsSummary: sanitizeParamsSummary(event?.params),
        });
      }
    });

    api.on("message_sending", (event, context) => {
      if (evidenceGate.mode === "off" || !isScheduledCronSession(context?.sessionKey)) return;
      const verdict = evidenceTracker.evaluate(context, evidenceGate);
      if (verdict.status !== "failed") return;
      const detail = verdict.missing.join("; ");
      if (evidenceGate.mode === "block") {
        auditEmitter.emit({
          event: "evidence_gate_blocked",
          source: inferSessionSource(context),
          sessionKey: context.sessionKey,
          runId: context.runId,
          success: false,
          reason: detail,
          details: verdict,
        });
        return {
          cancel: true,
          cancelReason: `Scheduled run blocked by evidence gate: ${detail}`,
        };
      }
      auditEmitter.emit({
        event: "evidence_gate_warn",
        source: inferSessionSource(context),
        sessionKey: context.sessionKey,
        runId: context.runId,
        success: false,
        reason: detail,
        details: verdict,
      });
      return {
        content: `${formatEvidenceWarning(verdict)}${String(event?.content ?? "")}`,
      };
    });

    api.on("agent_end", (event, context) => {
      const calls = evidenceTracker.getToolCalls(context);
      const verdict = evidenceTracker.finishRun(context, evidenceGate);
      if (auditEmitter.enabled) {
        const senderId = runAccessIdentity(context)?.senderId;
        auditEmitter.emit({
          event: "run_complete",
          source: inferSessionSource(context),
          sessionKey: context.sessionKey,
          runId: context.runId,
          ...(senderId ? { senderId } : {}),
          success: event?.success !== false,
          ...(typeof event?.durationMs === "number" ? { durationMs: event.durationMs } : {}),
          ...(typeof event?.error === "string" && event.error ? { error: event.error.slice(0, 300) } : {}),
          details: {
            toolCount: calls.length,
            toolsUsed: Array.from(new Set(calls.map(c => c.toolName))),
            evidenceVerification: verdict,
          },
        });
      }
      clearRunAccess(context.runId);
    });

    api.session.state.registerSessionExtension(sessionAccessExtension);
    api.registerTrustedToolPolicy({
      id: "session-access",
      description: "Enforces scoped read, artifact, schedule, and Edit/HITL tool policies.",
      async evaluate(event, context) {
        const result = evaluateToolPolicy(policy, event.toolName, event.params, context, { hitl });
        if (result.decision === "allow") return;
        const senderId = runAccessIdentity(context)?.senderId;
        if (result.decision === "block") {
          auditEmitter.emit({
            event: "tool_policy_denied",
            source: inferSessionSource(context),
            sessionKey: context.sessionKey,
            runId: context.runId,
            ...(senderId ? { senderId } : {}),
            toolName: typeof event.toolName === "string" ? event.toolName : undefined,
            toolCallId: event.toolCallId,
            access: result.access,
            success: false,
            reason: result.reason,
            paramsSummary: sanitizeParamsSummary(event.params),
          });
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
        if (identityDecision) {
          auditEmitter.emit({
            event: "tool_policy_denied",
            source: inferSessionSource(context),
            sessionKey: context.sessionKey,
            runId: context.runId,
            ...(senderId ? { senderId } : {}),
            toolName: typeof event.toolName === "string" ? event.toolName : undefined,
            toolCallId: event.toolCallId,
            access: result.access,
            success: false,
            reason: identityDecision === "timeout" ? "Approval timed out." : "Action denied by user.",
            paramsSummary: sanitizeParamsSummary(event.params),
          });
          return {
            block: true,
            blockReason: identityDecision === "timeout" ? "Approval timed out." : "Action denied by user.",
          };
        }
        auditEmitter.emit({
          event: "tool_policy_approval",
          source: inferSessionSource(context),
          sessionKey: context.sessionKey,
          runId: context.runId,
          ...(senderId ? { senderId } : {}),
          toolName: typeof event.toolName === "string" ? event.toolName : undefined,
          toolCallId: event.toolCallId,
          access: result.access,
          reason: approval.description,
          paramsSummary: sanitizeParamsSummary(event.params),
        });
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
