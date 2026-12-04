// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import path from "node:path";
import {
  isScheduledCronSession,
  readonlyAutomationSource,
  runAccessIdentity,
  toolAccess,
  type ToolAccess,
  type ToolContext,
} from "./automation-context.ts";

export type EvidenceGateMode = "off" | "warn" | "block";

export type EvidenceGateConfig = {
  mode: EvidenceGateMode;
  requireReadTool: boolean;
  requireArtifact: boolean;
  requiredTools: string[];
};

export type GatewayAuditConfig = {
  enabled: boolean;
  logPath?: string;
  emitStdout?: boolean;
  forwardUrl?: string;
  forwardTimeoutMs?: number;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
  getAuthToken?: () => string;
  writeStdout?: (line: string) => void;
};

export type GatewayAuditEvent = {
  timestamp: string;
  event:
    | "tool_call"
    | "tool_policy_denied"
    | "tool_policy_approval"
    | "evidence_gate_warn"
    | "evidence_gate_blocked"
    | "run_complete";
  source: string;
  sessionKey?: string;
  runId?: string;
  senderId?: string;
  toolName?: string;
  toolCallId?: string;
  access?: ToolAccess;
  success?: boolean;
  durationMs?: number;
  reason?: string;
  error?: string;
  paramsSummary?: string;
  details?: Record<string, unknown>;
};

export type RecordedToolCall = {
  toolName: string;
  access: ToolAccess;
  liveInspection: boolean;
  success: boolean;
  error?: string;
  durationMs?: number;
};

export type EvidenceVerdict = {
  status: "skipped" | "passed" | "failed";
  missing: string[];
  verifiedTools: string[];
  failedTools: string[];
  artifactWritten: boolean;
};

const SENSITIVE_KEY_RE = /(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|credential|private[_-]?key)/i;
const SESSION_CHANNEL_RE = /(?:^|:)(msteams-graph|msteams|feishu|slack|headless)(?::|$)/i;
const DEFAULT_AUDIT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_FORWARD_TIMEOUT_MS = 5_000;
const MAX_TRACKED_RUNS = 256;

// Pure meta/planning tools do not count as live cluster/observability inspection evidence.
const META_READ_TOOLS = new Set([
  "agents_list",
  "get_goal",
  "memory_get",
  "memory_search",
  "sessions_history",
  "sessions_list",
  "tool_describe",
  "tool_search",
  "update_plan",
]);

export function parseEvidenceGateConfig(raw: unknown): EvidenceGateConfig {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const rawMode = typeof obj.mode === "string" ? obj.mode.trim().toLowerCase() : "off";
  const mode: EvidenceGateMode = rawMode === "warn" || rawMode === "block" ? rawMode : "off";
  const requiredTools = Array.isArray(obj.requiredTools)
    ? obj.requiredTools
      .filter((t): t is string => typeof t === "string")
      .map(t => t.trim().toLowerCase())
      .filter(Boolean)
    : [];
  return {
    mode,
    requireReadTool: obj.requireReadTool !== false,
    requireArtifact: obj.requireArtifact === true,
    requiredTools,
  };
}

export function parseGatewayAuditConfig(raw: unknown): GatewayAuditConfig {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const home = process.env.OPENCLAW_HOME || "/home/node/.openclaw";
  const defaultPath = path.join(home, "audit", "gateway-events.jsonl");
  const logPath = typeof obj.logPath === "string" && obj.logPath.trim() ? obj.logPath.trim() : defaultPath;
  const forwardUrl = typeof obj.forwardUrl === "string" ? obj.forwardUrl.trim() : "";
  const forwardTimeoutMs = typeof obj.forwardTimeoutMs === "number" && Number.isFinite(obj.forwardTimeoutMs)
    ? Math.min(Math.max(Math.round(obj.forwardTimeoutMs), 500), 30_000)
    : DEFAULT_FORWARD_TIMEOUT_MS;
  const maxBytes = typeof obj.maxBytes === "number" && Number.isFinite(obj.maxBytes) && obj.maxBytes >= 65_536
    ? Math.round(obj.maxBytes)
    : DEFAULT_AUDIT_MAX_BYTES;
  return {
    enabled: obj.enabled === true,
    logPath,
    emitStdout: obj.emitStdout !== false,
    forwardUrl: /^https?:\/\//i.test(forwardUrl) ? forwardUrl : "",
    forwardTimeoutMs,
    maxBytes,
  };
}

export function inferSessionSource(context: ToolContext & { channel?: unknown; messageProvider?: unknown }): string {
  if (isScheduledCronSession(context.sessionKey)) return "cron";
  const automation = readonlyAutomationSource(context.sessionKey);
  if (automation) return automation;
  const identityProvider = runAccessIdentity(context)?.provider?.trim().toLowerCase();
  if (identityProvider) return identityProvider;
  const directProvider = String(context.channel || context.messageProvider || "").trim().toLowerCase();
  if (directProvider) return directProvider;
  if (typeof context.sessionKey === "string") {
    const matched = context.sessionKey.match(SESSION_CHANNEL_RE)?.[1]?.toLowerCase();
    if (matched) return matched;
  }
  return "webchat";
}

function redactValue(value: unknown, depth: number): unknown {
  if (depth > 4) return "[truncated]";
  if (typeof value === "string") {
    return value.length > 160 ? `${value.slice(0, 160)}...` : value;
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const slice = value.slice(0, 8).map(item => redactValue(item, depth + 1));
    if (value.length > 8) slice.push(`...(+${value.length - 8})`);
    return slice;
  }
  const out: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>);
  for (const [key, val] of entries.slice(0, 16)) {
    out[key] = SENSITIVE_KEY_RE.test(key) ? "[REDACTED]" : redactValue(val, depth + 1);
  }
  if (entries.length > 16) out._truncatedKeys = entries.length - 16;
  return out;
}

export function sanitizeParamsSummary(params: unknown, maxChars = 512): string {
  if (params === undefined) return "";
  try {
    const serialized = JSON.stringify(redactValue(params, 0));
    if (!serialized) return "";
    return serialized.length > maxChars ? `${serialized.slice(0, maxChars - 3)}...` : serialized;
  } catch {
    return "[unserializable]";
  }
}

export function isLiveInspectionTool(toolName: unknown, params?: unknown): boolean {
  if (typeof toolName !== "string") return false;
  const normalized = toolName.trim().toLowerCase();
  if (!normalized || META_READ_TOOLS.has(normalized)) return false;
  return toolAccess(normalized, params) === "read";
}

export function matchesRequiredTool(toolName: string, pattern: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  const target = pattern.trim().toLowerCase();
  if (!normalized || !target) return false;
  if (target.endsWith("*")) return normalized.startsWith(target.slice(0, -1));
  if (target.endsWith("_")) return normalized.startsWith(target);
  return normalized === target;
}

export function formatEvidenceWarning(verdict: EvidenceVerdict): string {
  const detail = verdict.missing.length ? verdict.missing.join("; ") : "configured evidence requirements not met";
  return `> **Evidence Check Warning:** Scheduled run did not satisfy live-tool verification (${detail}). Verify findings independently before acting.\n\n`;
}

export class RunEvidenceTracker {
  private readonly byRunId = new Map<string, RecordedToolCall[]>();
  private readonly latestRunBySession = new Map<string, string>();
  private readonly finalizedByRunId = new Map<string, EvidenceVerdict>();
  private readonly finalizedBySession = new Map<string, EvidenceVerdict>();

  private keyOf(context: ToolContext): string | undefined {
    if (typeof context.runId === "string" && context.runId) return context.runId;
    if (typeof context.sessionKey === "string" && context.sessionKey) {
      return this.latestRunBySession.get(context.sessionKey) || `session:${context.sessionKey}`;
    }
    return undefined;
  }

  private prune() {
    while (this.byRunId.size > MAX_TRACKED_RUNS) {
      const oldest = this.byRunId.keys().next().value;
      if (!oldest) break;
      this.byRunId.delete(oldest);
      for (const [session, rid] of this.latestRunBySession) {
        if (rid === oldest) this.latestRunBySession.delete(session);
      }
    }
    while (this.finalizedByRunId.size > MAX_TRACKED_RUNS) {
      const oldest = this.finalizedByRunId.keys().next().value;
      if (!oldest) break;
      this.finalizedByRunId.delete(oldest);
    }
    while (this.finalizedBySession.size > MAX_TRACKED_RUNS) {
      const oldest = this.finalizedBySession.keys().next().value;
      if (!oldest) break;
      this.finalizedBySession.delete(oldest);
    }
  }

  startRun(context: ToolContext) {
    const key = typeof context.runId === "string" && context.runId
      ? context.runId
      : typeof context.sessionKey === "string" && context.sessionKey
        ? `session:${context.sessionKey}`
        : undefined;
    if (!key) return;
    this.byRunId.set(key, []);
    this.finalizedByRunId.delete(key);
    if (typeof context.sessionKey === "string" && context.sessionKey) {
      this.latestRunBySession.set(context.sessionKey, key);
      this.finalizedBySession.delete(context.sessionKey);
    }
    this.prune();
  }

  recordToolCall(
    context: ToolContext,
    event: { toolName?: unknown; params?: unknown; error?: unknown; durationMs?: unknown },
  ): RecordedToolCall | undefined {
    if (typeof event.toolName !== "string" || !event.toolName.trim()) return undefined;
    const key = this.keyOf(context);
    if (!key) return undefined;
    const normalized = event.toolName.trim().toLowerCase();
    const record: RecordedToolCall = {
      toolName: normalized,
      access: toolAccess(normalized, event.params),
      liveInspection: isLiveInspectionTool(normalized, event.params),
      success: !(typeof event.error === "string" && event.error.trim().length > 0),
      ...(typeof event.error === "string" && event.error.trim() ? { error: event.error.trim().slice(0, 300) } : {}),
      ...(typeof event.durationMs === "number" && Number.isFinite(event.durationMs) ? { durationMs: event.durationMs } : {}),
    };
    const list = this.byRunId.get(key) || [];
    list.push(record);
    this.byRunId.set(key, list);
    if (typeof context.sessionKey === "string" && context.sessionKey) {
      this.latestRunBySession.set(context.sessionKey, key);
    }
    this.prune();
    return record;
  }

  getToolCalls(context: ToolContext): RecordedToolCall[] {
    const key = this.keyOf(context);
    return key ? [...(this.byRunId.get(key) || [])] : [];
  }

  evaluate(context: ToolContext, config: EvidenceGateConfig): EvidenceVerdict {
    if (config.mode === "off" || !isScheduledCronSession(context.sessionKey)) {
      const calls = this.getToolCalls(context);
      return {
        status: "skipped",
        missing: [],
        verifiedTools: Array.from(new Set(calls.filter(c => c.success && c.liveInspection).map(c => c.toolName))),
        failedTools: Array.from(new Set(calls.filter(c => !c.success).map(c => c.toolName))),
        artifactWritten: calls.some(c => c.success && c.toolName === "artifact_write"),
      };
    }

    const key = this.keyOf(context);
    if (!key || !this.byRunId.has(key)) {
      if (typeof context.runId === "string" && this.finalizedByRunId.has(context.runId)) {
        return this.finalizedByRunId.get(context.runId)!;
      }
      if (typeof context.sessionKey === "string" && this.finalizedBySession.has(context.sessionKey)) {
        return this.finalizedBySession.get(context.sessionKey)!;
      }
    }

    const calls = this.getToolCalls(context);
    const verifiedTools = Array.from(new Set(calls.filter(c => c.success && c.liveInspection).map(c => c.toolName)));
    const failedTools = Array.from(new Set(calls.filter(c => !c.success).map(c => c.toolName)));
    const artifactWritten = calls.some(c => c.success && c.toolName === "artifact_write");

    const missing: string[] = [];
    if (config.requireReadTool && verifiedTools.length === 0) {
      missing.push("no successful live read-only inspection tool call");
    }
    if (config.requireArtifact && !artifactWritten) {
      missing.push("no successful artifact_write call");
    }
    for (const req of config.requiredTools) {
      const hit = calls.some(c => c.success && matchesRequiredTool(c.toolName, req));
      if (!hit) missing.push(`required tool '${req}' not invoked successfully`);
    }
    return {
      status: missing.length === 0 ? "passed" : "failed",
      missing,
      verifiedTools,
      failedTools,
      artifactWritten,
    };
  }

  finishRun(context: ToolContext, config: EvidenceGateConfig): EvidenceVerdict {
    const verdict = this.evaluate(context, config);
    const key = this.keyOf(context);
    if (config.mode !== "off" && isScheduledCronSession(context.sessionKey)) {
      if (typeof context.runId === "string" && context.runId) {
        this.finalizedByRunId.set(context.runId, verdict);
      }
      if (typeof context.sessionKey === "string" && context.sessionKey) {
        this.finalizedBySession.set(context.sessionKey, verdict);
      }
    }
    if (key) this.byRunId.delete(key);
    if (typeof context.sessionKey === "string" && context.sessionKey) {
      const latest = this.latestRunBySession.get(context.sessionKey);
      if (!key || latest === key) this.latestRunBySession.delete(context.sessionKey);
    }
    this.prune();
    return verdict;
  }
}

export class GatewayAuditEmitter {
  private readonly cfg: Required<Pick<GatewayAuditConfig, "enabled" | "logPath" | "emitStdout" | "forwardUrl" | "forwardTimeoutMs" | "maxBytes">> & {
    fetchImpl: typeof fetch;
    getAuthToken: () => string;
    writeStdout: (line: string) => void;
  };
  private queue: Promise<void> = Promise.resolve();

  constructor(config: GatewayAuditConfig) {
    const parsed = parseGatewayAuditConfig(config);
    this.cfg = {
      enabled: parsed.enabled,
      logPath: parsed.logPath!,
      emitStdout: parsed.emitStdout!,
      forwardUrl: parsed.forwardUrl!,
      forwardTimeoutMs: parsed.forwardTimeoutMs!,
      maxBytes: parsed.maxBytes!,
      fetchImpl: config.fetchImpl || fetch,
      getAuthToken: config.getAuthToken || (() => process.env.MOSAIC_UI_MACHINE_TOKEN || ""),
      writeStdout: config.writeStdout || ((line: string) => {
        process.stdout.write(`${line}\n`);
      }),
    };
  }

  get enabled(): boolean {
    return this.cfg.enabled;
  }

  emit(input: Omit<GatewayAuditEvent, "timestamp"> & { timestamp?: string }): void {
    if (!this.cfg.enabled) return;
    const record: GatewayAuditEvent = {
      timestamp: input.timestamp || new Date().toISOString(),
      ...input,
    };
    const line = JSON.stringify(record);
    if (this.cfg.emitStdout) {
      try {
        this.cfg.writeStdout(`[mosaic-gateway-audit] ${line}`);
      } catch {}
    }
    this.queue = this.queue
      .then(() => this.appendAndForward(record, line))
      .catch(() => undefined);
  }

  async flush(): Promise<void> {
    await this.queue;
  }

  private async appendAndForward(record: GatewayAuditEvent, line: string): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.cfg.logPath), { recursive: true, mode: 0o700 });
      try {
        const st = await fs.stat(this.cfg.logPath);
        if (st.size >= this.cfg.maxBytes) {
          await fs.rename(this.cfg.logPath, `${this.cfg.logPath}.1`).catch(() => undefined);
        }
      } catch {}
      await fs.appendFile(this.cfg.logPath, `${line}\n`, { mode: 0o600 });
    } catch {}

    if (this.cfg.forwardUrl) {
      try {
        const token = this.cfg.getAuthToken().trim();
        await this.cfg.fetchImpl(this.cfg.forwardUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(record),
          signal: AbortSignal.timeout(this.cfg.forwardTimeoutMs),
        });
      } catch {
        // Best-effort forwarding must never block or fail agent runs.
      }
    }
  }
}
