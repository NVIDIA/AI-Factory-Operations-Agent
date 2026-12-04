// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { isAllowedDiagnosticArgv } from "./diagnostic-policy.ts";

const AUTOMATION_SESSION = /(?:^|:)mosaic-automation-(cluster-monitor|alert)-[a-z0-9][a-z0-9_-]*(?::|$)/i;
const IM_CHANNEL_SESSION = /(?:^|:)(?:slack|feishu|msteams|msteams-graph)(?::|$)/i;

// Scoped non-infrastructure capabilities decoupled from infrastructure Edit mode.
const ARTIFACT_TOOLS = new Set([
  "artifact_list",
  "artifact_write",
]);

const SCHEDULE_TOOLS = new Set([
  "cron",
]);

// Production cluster / host infrastructure mutations (strictly Edit + HITL).
const INFRA_MUTATING_TOOLS = new Set([
  "bcm_add_note",
  "bcm_execute_cmsh_admin",
  "bcm_remove_note",
  "run_kubectl_admin",
]);

// Direct sandbox workspace file mutations (distinct from infrastructure mutations
// and governed separately from the sandboxed mosaic-artifacts outlet; currently
// still require Edit mode for backwards compatibility).
const WORKSPACE_WRITE_TOOLS = new Set([
  "apply_patch",
  "edit",
  "write",
]);

// View mode protects monitored workloads and infrastructure from changes.
// Saving a Grafana dashboard persists a visualization of observed data, which is
// part of the View workflow. Both dashboard creation tools are intentionally
// allowed here; a Grafana API write alone does not make an action require Edit.
const READ_ONLY_TOOLS = new Set([
  "agents_list",
  "bcm_execute_cmsh",
  "bcm_execute_tool",
  "bcm_get_info",
  "bcm_health",
  "bcm_list_notes",
  "bcm_node_health_summary",
  "bcm_redfish_firmware",
  "bcm_redfish_get",
  "bcm_redfish_power",
  "bcm_redfish_sel",
  "bcm_redfish_system_summary",
  "bcm_redfish_thermal",
  "bcm_search_notes",
  "bcm_search_tools",
  "dashboard_create",
  "dashboard_list",
  "dashboard_open",
  "dcgm_current",
  "dcgm_health",
  "dcgm_metric_names",
  "dcgm_raw_metric",
  "dcgm_top",
  // OpenShell enforces the execution boundary in every session mode.
  "exec",
  "find",
  "get_goal",
  "glob",
  "grafana_dashboard_create",
  "grafana_dashboard_health",
  "grafana_dashboard_open",
  "grafana_dashboard_presets",
  "grafana_dashboard_validate",
  // Hardware collection is read-only; rate-limit requests separately instead of requiring Edit.
  "hardware_analyze_dut",
  "hardware_health",
  "hardware_triage_list",
  "hardware_triage_report",
  "hardware_triage_status",
  "image",
  "iraop_get_document",
  "iraop_list_collections",
  "iraop_list_documents",
  "iraop_query",
  "grep",
  "ls",
  "memory_get",
  "memory_search",
  "node_grep_files",
  "node_read_file",
  "observability_metric_names",
  "observability_query",
  "observability_range_query",
  "observability_log_labels",
  "observability_logs",
  "pdf",
  "read",
  "run_kubectl",
  "search",
  "sessions_history",
  "sessions_list",
  "slurm_job_evidence",
  "tool_describe",
  "tool_search",
  "update_plan",
  "web_fetch",
  "web_search",
]);

export type ToolAccess = "read" | "artifact" | "schedule" | "edit" | "unknown";

export type AccessMode = "view" | "edit" | "auto";

export type RunAccess = {
  mode: AccessMode;
  provider?: string;
  senderId?: string;
};

export type ToolContext = {
  runId?: string;
  sessionKey?: string;
  getSessionExtension?: (namespace: string) => unknown;
};

export type ScopedPolicyConfig = {
  editEnabled: boolean;
  artifactEnabled: boolean;
  scheduleEnabled: boolean;
  scheduleAllowedUserIds: Iterable<string>;
  scheduleAllowWebUi?: boolean;
  enabledConnectors?: Iterable<string>;
};

export type PolicyDecision =
  | { decision: "allow"; access: ToolAccess }
  | { decision: "block"; access: ToolAccess; reason: string }
  | { decision: "approval_required"; access: "unknown" };

export type ApprovalRequest = {
  toolCallId?: string;
  toolName?: string;
  title: string;
  description: string;
  severity?: "info" | "warning" | "critical";
  timeoutMs?: number;
};

export type ApprovalDecision = "allow" | "deny" | "timeout";

type McpToolPolicy = {
  defaultAccess: "read" | "edit";
  viewTools: Set<string>;
};

const runAccess = new Map<string, RunAccess>();
const mcpToolPolicies = new Map<string, McpToolPolicy>();
let identityApprovalBroker: ((access: RunAccess, request: ApprovalRequest) => Promise<ApprovalDecision>) | undefined;

export function configureMcpToolPolicies(value: unknown) {
  mcpToolPolicies.clear();
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  for (const [server, raw] of Object.entries(value)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const policy = raw as { defaultAccess?: unknown; viewTools?: unknown };
    mcpToolPolicies.set(`${server.toLowerCase()}__`, {
      defaultAccess: policy.defaultAccess === "view" ? "read" : "edit",
      viewTools: new Set(
        Array.isArray(policy.viewTools)
          ? policy.viewTools.filter((tool): tool is string => typeof tool === "string").map(tool => tool.toLowerCase())
          : [],
      ),
    });
  }
}

export function readonlyAutomationSource(sessionKey: unknown) {
  if (typeof sessionKey !== "string") return undefined;
  return sessionKey.match(AUTOMATION_SESSION)?.[1]?.toLowerCase();
}

export function isReadonlyAutomationSession(sessionKey: unknown) {
  return readonlyAutomationSource(sessionKey) !== undefined;
}

export function isScheduledCronSession(sessionKey: unknown) {
  return typeof sessionKey === "string" && sessionKey.includes(":cron:");
}

export function sessionAccessMode(state: unknown) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return "view";
  const mode = (state as { mode?: unknown }).mode;
  return mode === "edit" || mode === "auto" ? mode : "view";
}

export function setRunAccess(runId: unknown, access: RunAccess) {
  if (typeof runId === "string" && runId) runAccess.set(runId, access);
}

export function clearRunAccess(runId: unknown) {
  if (typeof runId === "string") runAccess.delete(runId);
}

export function runAccessMode(context: ToolContext) {
  if (context.runId && runAccess.has(context.runId)) return runAccess.get(context.runId)!.mode;
  return sessionAccessMode(context.getSessionExtension?.("access"));
}

export function runAccessIdentity(context: ToolContext) {
  return context.runId ? runAccess.get(context.runId) : undefined;
}

export function configureIdentityApprovalBroker(
  broker?: (access: RunAccess, request: ApprovalRequest) => Promise<ApprovalDecision>,
) {
  identityApprovalBroker = broker;
}

export async function requestIdentityApproval(context: ToolContext, request: ApprovalRequest) {
  const access = runAccessIdentity(context);
  if (access?.provider !== "slack") return undefined;
  if (access.mode !== "edit" || !identityApprovalBroker) return "deny";
  return identityApprovalBroker(access, request);
}

export const sessionAccessExtension = {
  namespace: "access",
  description: "Per-conversation access mode",
  project: ({ state }: { state: unknown }) => ({ mode: sessionAccessMode(state) }),
};

export function sessionAllowsEdit(sessionKey: unknown, state: unknown) {
  return !isReadonlyAutomationSession(sessionKey) && !isScheduledCronSession(sessionKey) && sessionAccessMode(state) !== "view";
}

export function sessionSkipsApproval(sessionKey: unknown, state: unknown) {
  return !isReadonlyAutomationSession(sessionKey) && !isScheduledCronSession(sessionKey) && sessionAccessMode(state) === "auto";
}

export function contextAllowsEdit(context: ToolContext) {
  return !isReadonlyAutomationSession(context.sessionKey) && !isScheduledCronSession(context.sessionKey) && runAccessMode(context) !== "view";
}

export function contextAllowsMutation(editEnabled: boolean, context: ToolContext) {
  return editEnabled && contextAllowsEdit(context);
}

export function contextSkipsApproval(context: ToolContext) {
  return !isReadonlyAutomationSession(context.sessionKey) && !isScheduledCronSession(context.sessionKey) && runAccessMode(context) === "auto";
}

function isMessagingChannelContext(context: ToolContext) {
  const provider = runAccessIdentity(context)?.provider?.trim().toLowerCase();
  if (provider && provider !== "webchat") return true;
  return typeof context.sessionKey === "string" && IM_CHANNEL_SESSION.test(context.sessionKey);
}

export function contextAllowsSchedule(
  scheduleEnabled: boolean,
  allowedUserIds: Iterable<string>,
  context: ToolContext,
  options?: { allowWebUi?: boolean },
) {
  if (!scheduleEnabled || isScheduledCronSession(context.sessionKey)) return false;
  const allowSet = new Set(Array.from(allowedUserIds, id => id.trim().toLowerCase()).filter(Boolean));
  if (allowSet.size === 0) return true;
  const sender = runAccessIdentity(context)?.senderId?.trim().toLowerCase();
  if (sender) return allowSet.has(sender);
  // Fail closed when an IM channel run has no verified sender identity.
  if (isMessagingChannelContext(context)) return false;
  return options?.allowWebUi !== false;
}

export function isInfraMutatingTool(toolName: unknown, params?: unknown) {
  if (typeof toolName !== "string") return false;
  const normalized = toolName.trim().toLowerCase();
  if (normalized === "run_remote_ssh") {
    const argv = params && typeof params === "object" && !Array.isArray(params)
      ? (params as { argv?: unknown }).argv
      : undefined;
    return !isAllowedDiagnosticArgv(argv);
  }
  return INFRA_MUTATING_TOOLS.has(normalized);
}

export function isWorkspaceWriteTool(toolName: unknown) {
  if (typeof toolName !== "string") return false;
  return WORKSPACE_WRITE_TOOLS.has(toolName.trim().toLowerCase());
}

export function toolAccess(toolName: unknown, params?: unknown): ToolAccess {
  if (typeof toolName !== "string") return "unknown";
  const normalized = toolName.trim().toLowerCase();
  if (normalized === "run_remote_ssh") {
    const argv = params && typeof params === "object" && !Array.isArray(params)
      ? (params as { argv?: unknown }).argv
      : undefined;
    return isAllowedDiagnosticArgv(argv) ? "read" : "edit";
  }
  if (ARTIFACT_TOOLS.has(normalized)) return "artifact";
  if (SCHEDULE_TOOLS.has(normalized)) return "schedule";
  if (INFRA_MUTATING_TOOLS.has(normalized) || WORKSPACE_WRITE_TOOLS.has(normalized)) return "edit";
  if (READ_ONLY_TOOLS.has(normalized)) return "read";
  for (const [prefix, policy] of mcpToolPolicies) {
    if (!normalized.startsWith(prefix)) continue;
    const tool = normalized.slice(prefix.length);
    return policy.defaultAccess === "read" || policy.viewTools.has(tool) ? "read" : "edit";
  }
  return "unknown";
}

// Truthful Edit predicate: true only for tools requiring Edit mode (infrastructure/workspace
// mutations or unclassified tools). Scoped artifact/schedule tools use evaluateToolPolicy().
export function toolRequiresEdit(toolName: unknown, params?: unknown) {
  const access = toolAccess(toolName, params);
  return access === "edit" || access === "unknown";
}

export function evaluateToolPolicy(
  policy: ScopedPolicyConfig,
  toolName: unknown,
  params: unknown,
  context: ToolContext,
  options?: { hitl?: boolean },
): PolicyDecision {
  let access: ToolAccess = "unknown";
  try {
    access = toolAccess(toolName, params);
  } catch {
    access = "unknown";
  }
  if (access === "read") return { decision: "allow", access };
  if (access === "artifact") {
    return policy.artifactEnabled
      ? { decision: "allow", access }
      : { decision: "block", access, reason: "Artifact publishing is disabled by deployment policy." };
  }
  if (access === "schedule") {
    if (contextAllowsSchedule(policy.scheduleEnabled, policy.scheduleAllowedUserIds, context, {
      allowWebUi: policy.scheduleAllowWebUi,
    })) {
      return { decision: "allow", access };
    }
    return {
      decision: "block",
      access,
      reason: isScheduledCronSession(context.sessionKey)
        ? "Scheduled runs cannot recursively modify cron schedules."
        : "Scheduling is disabled or restricted to authorized operators.",
    };
  }
  if (!contextAllowsMutation(policy.editEnabled, context)) {
    return {
      decision: "block",
      access,
      reason: isWorkspaceWriteTool(toolName) && policy.artifactEnabled
        ? "Direct workspace file writes require Edit mode; use artifact_write to publish downloadable files in View mode."
        : "This tool call is not permitted by the session access policy. Other tool calls and integrations may still be available; this denial applies only to the attempted call.",
    };
  }
  if (access === "unknown" && options?.hitl !== false && !contextSkipsApproval(context)) {
    return { decision: "approval_required", access };
  }
  return { decision: "allow", access };
}

const NON_CONNECTOR_PLUGINS = new Set([
  "alert-automation",
  "automation-guard",
  "feishu",
  "llm",
  "mosaic-artifacts",
  "msteams-graph",
  "openshell",
  "report-publisher",
  "slack",
]);

export function detectEnabledConnectors(config: unknown): string[] {
  if (!config || typeof config !== "object" || Array.isArray(config)) return [];
  const cfg = config as {
    plugins?: { entries?: Record<string, { enabled?: unknown; config?: Record<string, unknown> }> };
    mcpServers?: Record<string, unknown>;
  };
  const out: string[] = [];
  const entries = cfg.plugins?.entries;
  if (entries && typeof entries === "object" && !Array.isArray(entries)) {
    for (const [name, entry] of Object.entries(entries)) {
      if (!entry || typeof entry !== "object" || entry.enabled !== true) continue;
      const lower = name.trim().toLowerCase();
      if (!lower || NON_CONNECTOR_PLUGINS.has(lower)) continue;
      out.push(lower === "duckduckgo" || lower === "brave" ? "web-search" : lower);
      if (lower === "observability" && typeof entry.config?.lokiUrl === "string" && entry.config.lokiUrl.trim()) {
        out.push("loki");
      }
    }
  }
  const mcpServers = cfg.mcpServers;
  if (mcpServers && typeof mcpServers === "object" && !Array.isArray(mcpServers)) {
    for (const name of Object.keys(mcpServers).sort()) {
      const lower = name.trim().toLowerCase();
      if (lower) out.push(lower);
    }
  }
  return Array.from(new Set(out));
}

export function formatRuntimeCapabilitiesContext(
  policy: ScopedPolicyConfig,
  context: ToolContext,
  note?: string,
) {
  const automated = isReadonlyAutomationSession(context.sessionKey) || isScheduledCronSession(context.sessionKey);
  const mode: AccessMode = automated || !policy.editEnabled ? "view" : runAccessMode(context);
  const capabilities = ["read"];
  if (policy.artifactEnabled) capabilities.push("artifact");
  if (contextAllowsSchedule(policy.scheduleEnabled, policy.scheduleAllowedUserIds, context, {
    allowWebUi: policy.scheduleAllowWebUi,
  })) {
    capabilities.push("schedule");
  }
  if (!automated && contextAllowsMutation(policy.editEnabled, context)) {
    capabilities.push("infra_edit", "workspace_write");
  }
  const connectors = Array.from(
    new Set(
      Array.from(policy.enabledConnectors ?? [], item => String(item).trim().toLowerCase()).filter(Boolean),
    ),
  );
  const connectorPhrase = connectors.length
    ? " (including the enabled connectors listed above plus file read)"
    : "";
  const tierGuidance =
    `Capability tiers: 'read' permits ALL registered read-only inspection and connector tools in this session${connectorPhrase}, not only file reads; ` +
    `'artifact' permits artifact_write/artifact_list. Only mutating infrastructure or workspace-write calls require Edit/Auto mode. ` +
    `A policy denial on one tool (e.g., exec) does not disable other read-only connectors.`;
  return [
    "[Runtime Context]",
    `ai_factory_operations_agent_access_mode=${mode}`,
    `ai_factory_operations_agent_capabilities=${capabilities.join(",")}`,
    ...(connectors.length ? [`ai_factory_operations_agent_connectors=${connectors.join(",")}`] : []),
    tierGuidance,
    ...(note ? [note] : []),
  ].join("\n");
}
