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

const DOMAIN_APPROVAL_TOOLS = new Set([
  "bcm_add_note",
  "bcm_execute_cmsh_admin",
  "bcm_remove_note",
  "run_kubectl_admin",
  "run_remote_ssh",
]);

const WORKSPACE_MUTATING_TOOLS = new Set([
  "apply_patch",
  "edit",
  "write",
]);

const BCM_MUTATING_TOOLS = new Set([
  "bcm_add_note",
  "bcm_execute_cmsh_admin",
  "bcm_remove_note",
]);

export const RUN_ACCESS_TTL_MS = 30 * 60_000;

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

export type MutationDomain = "kubernetes" | "bcm" | "ssh" | "mcp" | "workspace" | "unknown";

export type ToolMutationTarget = {
  domain: MutationDomain;
  server?: string;
};

export type AccessMode = "view" | "edit" | "auto";

export type RunAccess = {
  mode: AccessMode;
  provider?: string;
  senderId?: string;
  domains?: string[];
};

export type RunAccessOptions = {
  now?: number;
  ttlMs?: number;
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

export type IdentityApprovalBroker = (access: RunAccess, request: ApprovalRequest) => Promise<ApprovalDecision>;

type McpToolPolicy = {
  defaultAccess: "read" | "edit";
  viewTools: Set<string>;
};

type StoredRunAccess = {
  access: RunAccess;
  expiresAt: number;
};

const VALID_EDIT_DOMAIN = /^(kubernetes|bcm|ssh|mcp|workspace|unknown|mcp:[a-z]([-a-z0-9]*[a-z0-9])?)$/;

const runAccess = new Map<string, StoredRunAccess>();
const mcpToolPolicies = new Map<string, McpToolPolicy>();
const identityApprovalBrokers = new Map<string, IdentityApprovalBroker>();

export function normalizeEditDomains(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return [];
  if (value.length === 0) return undefined;
  return Array.from(
    new Set(
      value
        .filter((entry): entry is string => typeof entry === "string")
        .map(entry => entry.trim().toLowerCase())
        .filter(entry => VALID_EDIT_DOMAIN.test(entry)),
    ),
  );
}

function pruneExpiredRunAccess(now = Date.now()) {
  for (const [key, entry] of runAccess) {
    if (entry.expiresAt <= now) runAccess.delete(key);
  }
}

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

export function sessionAccessMode(state: unknown) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return "view";
  const mode = (state as { mode?: unknown }).mode;
  return mode === "edit" || mode === "auto" ? mode : "view";
}

export function sessionEditDomains(state: unknown) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return undefined;
  return normalizeEditDomains((state as { domains?: unknown }).domains);
}

export function setRunAccess(runId: unknown, access: RunAccess, options?: RunAccessOptions) {
  const now = options?.now ?? Date.now();
  pruneExpiredRunAccess(now);
  if (typeof runId !== "string" || !runId) return;
  const ttlMs = typeof options?.ttlMs === "number" && options.ttlMs > 0 ? options.ttlMs : RUN_ACCESS_TTL_MS;
  const domains = normalizeEditDomains(access.domains);
  const normalizedAccess: RunAccess = {
    mode: access.mode,
    ...(access.provider ? { provider: access.provider } : {}),
    ...(access.senderId ? { senderId: access.senderId } : {}),
    ...(domains ? { domains } : {}),
  };
  runAccess.set(runId, {
    access: normalizedAccess,
    expiresAt: now + ttlMs,
  });
}

export function clearRunAccess(runId: unknown) {
  if (typeof runId === "string") runAccess.delete(runId);
}

function getActiveRunAccess(runId: unknown, now = Date.now()) {
  if (typeof runId !== "string" || !runId) return undefined;
  const stored = runAccess.get(runId);
  if (!stored) return undefined;
  if (stored.expiresAt <= now) {
    runAccess.delete(runId);
    return undefined;
  }
  return stored.access;
}

export function runAccessMode(context: ToolContext, now = Date.now()) {
  const active = getActiveRunAccess(context.runId, now);
  if (active) return active.mode;
  return sessionAccessMode(context.getSessionExtension?.("access"));
}

export function runAccessIdentity(context: ToolContext, now = Date.now()) {
  return getActiveRunAccess(context.runId, now);
}

export function registerIdentityApprovalBroker(provider: string, broker?: IdentityApprovalBroker) {
  const key = provider.trim().toLowerCase();
  if (!key) return;
  if (broker) identityApprovalBrokers.set(key, broker);
  else identityApprovalBrokers.delete(key);
}

export function configureIdentityApprovalBroker(
  broker?: IdentityApprovalBroker,
  provider = "slack",
) {
  registerIdentityApprovalBroker(provider, broker);
}

export async function requestIdentityApproval(context: ToolContext, request: ApprovalRequest) {
  const access = runAccessIdentity(context);
  const provider = access?.provider?.trim().toLowerCase();
  if (!provider || provider === "webchat") return undefined;
  const broker = identityApprovalBrokers.get(provider);
  if (access?.mode !== "edit" || !broker) return "deny";
  return broker(access, request);
}

export const sessionAccessExtension = {
  namespace: "access",
  description: "Per-conversation access mode",
  project: ({ state }: { state: unknown }) => {
    const domains = sessionEditDomains(state);
    return {
      mode: sessionAccessMode(state),
      ...(domains ? { domains } : {}),
    };
  },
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

export function toolHasDomainApproval(toolName: unknown) {
  if (typeof toolName !== "string") return false;
  return DOMAIN_APPROVAL_TOOLS.has(toolName.trim().toLowerCase());
}

export function toolRequiresGuardApproval(toolName: unknown, params?: unknown) {
  if (!toolRequiresEdit(toolName, params)) return false;
  return !toolHasDomainApproval(toolName);
}

export function toolMutationDomain(toolName: unknown, params?: unknown): ToolMutationTarget | undefined {
  if (!toolRequiresEdit(toolName, params)) return undefined;
  if (typeof toolName !== "string") return { domain: "unknown" };
  const normalized = toolName.trim().toLowerCase();
  if (normalized === "run_kubectl_admin") return { domain: "kubernetes" };
  if (BCM_MUTATING_TOOLS.has(normalized)) return { domain: "bcm" };
  if (normalized === "run_remote_ssh") return { domain: "ssh" };
  if (WORKSPACE_MUTATING_TOOLS.has(normalized)) return { domain: "workspace" };
  for (const [prefix] of mcpToolPolicies) {
    if (!normalized.startsWith(prefix)) continue;
    return { domain: "mcp", server: prefix.slice(0, -2) };
  }
  return { domain: "unknown" };
}

export function domainSelectorAllows(
  allowed: Iterable<string> | undefined,
  target: ToolMutationTarget | undefined,
) {
  if (!target) return true;
  if (allowed === undefined) return true;
  const raw = Array.from(allowed);
  if (raw.length === 0) return false;
  const selectors = normalizeEditDomains(raw);
  if (!selectors || selectors.length === 0) return false;
  const set = new Set(selectors);
  if (set.has(target.domain)) return true;
  if (target.domain === "mcp" && target.server && set.has(`mcp:${target.server}`)) return true;
  return false;
}

export function contextEditDomains(context: ToolContext) {
  const active = runAccessIdentity(context);
  if (active) return active.domains;
  return sessionEditDomains(context.getSessionExtension?.("access"));
}

export function contextAllowsToolMutation(
  editEnabled: boolean,
  context: ToolContext,
  toolName: unknown,
  params?: unknown,
  configuredDomains?: Iterable<string>,
) {
  if (!contextAllowsMutation(editEnabled, context)) return false;
  const target = toolMutationDomain(toolName, params);
  if (!domainSelectorAllows(configuredDomains, target)) return false;
  if (!domainSelectorAllows(contextEditDomains(context), target)) return false;
  return true;
}
