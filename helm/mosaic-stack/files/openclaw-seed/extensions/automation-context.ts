// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { isAllowedDiagnosticArgv } from "./diagnostic-policy.ts";

const AUTOMATION_SESSION = /(?:^|:)mosaic-automation-(cluster-monitor|alert)-[a-z0-9][a-z0-9_-]*(?::|$)/i;

const ALWAYS_MUTATING_TOOLS = new Set([
  "apply_patch",
  "bcm_add_note",
  "bcm_execute_cmsh_admin",
  "bcm_remove_note",
  "edit",
  "run_kubectl_admin",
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

export type ToolAccess = "read" | "edit" | "unknown";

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

const COLLECTION_QUESTION = "A fresh NVDebug collection can take 5–30 minutes. Do you want me to start it?";
const WEB_SESSION_PREFIX = "agent:default:session-";

function endsWithCollectionQuestion(message: unknown) {
  if (!message || typeof message !== "object") return false;
  const { role, content, stopReason } = message as Record<string, unknown>;
  if (role !== "assistant" || stopReason !== "stop") return false;
  const text = Array.isArray(content)
    ? content.filter(part => part?.type === "text").map(part => part.text).join("")
    : content;
  return typeof text === "string" && text.trimEnd().replaceAll("5-30", "5–30").endsWith(COLLECTION_QUESTION);
}

// The model interprets the reply in context. Enforce the turn boundary using
// gateway history, never a confirmation flag or session key supplied by the tool.
export function createHardwareTurnGuard() {
  const turns = new Map<string, "asked" | "attempted">();
  const statusChecks = new Map<string, Set<string>>();
  function key({ sessionKey, runId }: ToolContext) {
    if (sessionKey?.startsWith(WEB_SESSION_PREFIX) && runId) return JSON.stringify([sessionKey, runId]);
  }
  return {
    begin(context: ToolContext & { trigger?: string }, history: readonly unknown[] = []) {
      const id = key(context);
      if (id && context.trigger === "user" && !turns.has(id) && endsWithCollectionQuestion(history.at(-1))) {
        turns.set(id, "asked");
      }
    },
    check(tool: string, context: ToolContext, params?: Record<string, unknown>) {
      if (tool !== "hardware_analyze_dut" && !tool.startsWith("hardware_triage_")) return;
      if (!context.sessionKey?.startsWith(WEB_SESSION_PREFIX)) return;
      const id = key(context);
      if (id && turns.get(id) === "attempted") {
        return { block: true, blockReason: "Do not retry or poll this turn. Return the submission result to the user." };
      }
      if (tool === "hardware_triage_status" && id && typeof params?.triage_id === "string") {
        const ticket = params.triage_id.trim().toLowerCase();
        const seen = statusChecks.get(id) ?? new Set<string>();
        if (seen.has(ticket)) {
          return { block: true, blockReason: "Report the status already returned for this ticket. Do not poll again this turn." };
        }
        seen.add(ticket);
        statusChecks.set(id, seen);
      }
      if (tool !== "hardware_analyze_dut") return;
      if (!id || turns.get(id) !== "asked") {
        return { block: true, blockReason: `Ask "${COLLECTION_QUESTION}" and wait for the next affirmative reply.` };
      }
      turns.set(id, "attempted");
    },
    end(context: ToolContext) {
      const id = key(context);
      if (id) {
        turns.delete(id);
        statusChecks.delete(id);
      }
    },
  };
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
  return !isReadonlyAutomationSession(sessionKey) && sessionAccessMode(state) !== "view";
}

export function sessionSkipsApproval(sessionKey: unknown, state: unknown) {
  return !isReadonlyAutomationSession(sessionKey) && sessionAccessMode(state) === "auto";
}

export function contextAllowsEdit(context: ToolContext) {
  return !isReadonlyAutomationSession(context.sessionKey) && runAccessMode(context) !== "view";
}

export function contextAllowsMutation(editEnabled: boolean, context: ToolContext) {
  return editEnabled && contextAllowsEdit(context);
}

export function contextSkipsApproval(context: ToolContext) {
  return !isReadonlyAutomationSession(context.sessionKey) && runAccessMode(context) === "auto";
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
  if (ALWAYS_MUTATING_TOOLS.has(normalized)) return "edit";
  if (READ_ONLY_TOOLS.has(normalized)) return "read";
  for (const [prefix, policy] of mcpToolPolicies) {
    if (!normalized.startsWith(prefix)) continue;
    const tool = normalized.slice(prefix.length);
    return policy.defaultAccess === "read" || policy.viewTools.has(tool) ? "read" : "edit";
  }
  return "unknown";
}

export function toolRequiresEdit(toolName: unknown, params?: unknown) {
  return toolAccess(toolName, params) !== "read";
}
