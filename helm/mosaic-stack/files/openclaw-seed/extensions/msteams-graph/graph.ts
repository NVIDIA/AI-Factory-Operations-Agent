// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import crypto from "node:crypto";
import { plainTextFromGraphBody } from "./format.ts";

const GRAPH_ORIGIN = "https://graph.microsoft.com";
export const GUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const TEAMS_CHAT_ID_RE = /^19:.+@(?:thread\.v2|unq\.gbl\.spaces)$/i;

export type GraphCredentials = {
  username: string;
  password: string;
  clientId: string;
  tenantId: string;
  clientSecret?: string;
};

export type GraphMessage = {
  id: string;
  createdDateTime: string;
  deletedDateTime?: string | null;
  messageType?: string;
  chatId?: string;
  from?: { user?: { id?: string; displayName?: string } };
  body?: { contentType?: string; content?: string };
  mentions?: Array<{ id?: number; mentioned?: { user?: { id?: string; displayName?: string } } }>;
  attachments?: Array<{ id?: string; contentType?: string; content?: string }>;
};

export function loadGraphCredentialsFromEnv(envVar = "MOSAIC_TEAMS_GRAPH_CREDENTIALS_JSON"): GraphCredentials {
  const raw = process.env[envVar];
  if (!raw) throw new Error(`Missing env ${envVar}`);
  const parsed = JSON.parse(raw) as Partial<GraphCredentials>;
  if (!parsed.username || !parsed.password || !parsed.clientId || !parsed.tenantId || !GUID_RE.test(parsed.tenantId)) {
    throw new Error(`Invalid credentials in ${envVar}`);
  }
  return parsed as GraphCredentials;
}

export class GraphClient {
  private token: string | null = null;
  private expiresAtMs = 0;
  private readonly senderUpn: string;
  private readonly credsEnvVar: string;

  constructor(senderUpn: string, credsEnvVar = "MOSAIC_TEAMS_GRAPH_CREDENTIALS_JSON") {
    this.senderUpn = senderUpn;
    this.credsEnvVar = credsEnvVar;
  }

  async ensureToken(): Promise<string> {
    if (this.token && Date.now() < this.expiresAtMs) return this.token;
    const creds = loadGraphCredentialsFromEnv(this.credsEnvVar);
    if (creds.username.toLowerCase() !== this.senderUpn.toLowerCase()) {
      throw new Error("msteams_graph_credential_identity_mismatch");
    }
    const body = new URLSearchParams({
      client_id: creds.clientId,
      grant_type: "password",
      username: creds.username,
      password: creds.password,
      scope: "https://graph.microsoft.com/User.Read https://graph.microsoft.com/Chat.ReadWrite https://graph.microsoft.com/ChatMessage.Send",
    });
    if (creds.clientSecret) body.set("client_secret", creds.clientSecret);

    const resp = await fetch(`https://login.microsoftonline.com/${creds.tenantId}/oauth2/v2.0/token`, {
      method: "POST",
      body,
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    const data = (await resp.json()) as { access_token?: string; expires_in?: number; error?: string };
    if (!resp.ok || !data.access_token) {
      throw new Error(`msteams_graph_auth_failed_${resp.status}_${data.error || "unknown"}`);
    }
    this.token = data.access_token;
    this.expiresAtMs = Date.now() + Math.max(60, Number(data.expires_in || 3600) - 120) * 1000;
    return this.token;
  }

  async request<T = Record<string, unknown>>(pathOrUrl: string, method: "GET" | "POST" | "PATCH" = "GET", body?: unknown): Promise<T> {
    const u = new URL(pathOrUrl, GRAPH_ORIGIN);
    if (u.origin !== GRAPH_ORIGIN || u.username || u.password || !u.pathname.startsWith("/v1.0/")) {
      throw new Error("invalid_graph_url");
    }
    const token = await this.ensureToken();
    const requestId = crypto.randomUUID();
    const resp = await fetch(u, {
      method,
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "client-request-id": requestId,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
    const data = resp.status === 204 ? ({} as T) : ((await resp.json()) as T & { error?: { code?: string; message?: string } });
    if (!resp.ok) {
      const code = (data as { error?: { code?: string } })?.error?.code || "unknown";
      throw new Error(`msteams_graph_http_${resp.status}_${code}`);
    }
    return data;
  }

  async verifyIdentity(expectedSenderId: string, expectedSenderUpn: string): Promise<void> {
    const me = await this.request<{ id?: string; userPrincipalName?: string }>("/v1.0/me");
    if (
      me.id?.toLowerCase() !== expectedSenderId.toLowerCase() ||
      me.userPrincipalName?.toLowerCase() !== expectedSenderUpn.toLowerCase()
    ) {
      throw new Error("msteams_graph_sender_identity_mismatch");
    }
  }

  async verifyChatMembers(params: {
    chatId: string;
    chatType: "oneOnOne" | "group";
    senderId: string;
    recipientId?: string;
  }): Promise<Set<string>> {
    const chatPath = `/v1.0/chats/${encodeURIComponent(params.chatId)}`;
    const chat = await this.request<{ id?: string; chatType?: string }>(chatPath);
    if (chat.id !== params.chatId || chat.chatType !== params.chatType) {
      throw new Error(`msteams_graph_chat_mismatch:${params.chatId}`);
    }
    const ids: string[] = [];
    let next: string | undefined = `${chatPath}/members`;
    let pages = 0;
    while (next) {
      if (++pages > 100) throw new Error("msteams_graph_member_pagination_limit");
      const page: { value?: Array<{ userId?: string }>; "@odata.nextLink"?: string } = await this.request(next);
      for (const m of page.value || []) {
        if (typeof m.userId === "string" && m.userId) ids.push(m.userId.toLowerCase());
      }
      next = page["@odata.nextLink"];
    }
    const senderLower = params.senderId.toLowerCase();
    if (!ids.includes(senderLower)) {
      throw new Error("msteams_graph_sender_not_member");
    }
    if (params.chatType === "oneOnOne") {
      if (!params.recipientId) throw new Error("msteams_graph_dm_recipient_required");
      const expected = [senderLower, params.recipientId.toLowerCase()].sort().join(",");
      const actual = [...new Set(ids)].sort().join(",");
      if (actual !== expected) throw new Error("msteams_graph_dm_members_mismatch");
    }
    return new Set(ids);
  }

  async sendHtmlMessage(chatId: string, html: string): Promise<{ id: string }> {
    const chatPath = `/v1.0/chats/${encodeURIComponent(chatId)}/messages`;
    const receipt = await this.request<{ id?: string }>(chatPath, "POST", {
      body: { contentType: "html", content: html },
    });
    if (!receipt.id) throw new Error("msteams_graph_missing_send_receipt");
    return { id: receipt.id };
  }

  async fetchRecentMessages(chatId: string, floorMs: number): Promise<GraphMessage[]> {
    const all: GraphMessage[] = [];
    let next: string | undefined = `/v1.0/chats/${encodeURIComponent(chatId)}/messages?$top=25&$orderby=createdDateTime%20desc`;
    let pages = 0;
    while (next && pages < 10) {
      pages++;
      const page: { value?: GraphMessage[]; "@odata.nextLink"?: string } = await this.request(next);
      const rows = Array.isArray(page.value) ? page.value : [];
      all.push(...rows);
      const times = rows.map((m) => Date.parse(m.createdDateTime)).filter(Number.isFinite);
      if (!rows.length || times.some((t) => t < floorMs)) break;
      next = page["@odata.nextLink"];
    }
    return all.sort(
      (a, b) => Date.parse(a.createdDateTime) - Date.parse(b.createdDateTime) || a.id.localeCompare(b.id),
    );
  }
}

export function extractGroupMentionInput(message: GraphMessage, senderId: string): string | null {
  if (message.body?.contentType !== "html" || !Array.isArray(message.mentions)) return null;
  const senderLower = senderId.toLowerCase();
  const ids = new Set(
    message.mentions
      .filter((m) => Number.isInteger(m.id) && (m.id as number) >= 0 && m.mentioned?.user?.id?.toLowerCase() === senderLower)
      .map((m) => String(m.id)),
  );
  if (!ids.size) return null;
  let mentioned = false;
  const stripped = String(message.body.content || "").replace(
    /<at\b[^>]*\bid\s*=\s*(?:"([0-9]+)"|'([0-9]+)'|([0-9]+))[^>]*>[\s\S]*?<\/at>/gi,
    (whole, a?: string, b?: string, c?: string) => {
      if (!ids.has(a ?? b ?? c ?? "")) return whole;
      mentioned = true;
      return "";
    },
  );
  if (!mentioned) return null;
  const text = plainTextFromGraphBody({ contentType: "html", content: stripped });
  return text || null;
}

export function extractQuotedBotMessageIds(message: GraphMessage, senderId: string): string[] {
  const { body, attachments } = message;
  if (body?.contentType !== "html" || typeof body.content !== "string" || !Array.isArray(attachments)) return [];
  const tags = body.content.matchAll(/<attachment\s+id\s*=\s*(?:"([^"]+)"|'([^']+)')\s*(?:\/>|>\s*<\/attachment\s*>)/gi);
  const bodyIds = new Set(Array.from(tags, ([, d, s]) => d ?? s));
  const senderLower = senderId.toLowerCase();
  const out: string[] = [];
  for (const att of attachments) {
    if (att?.contentType !== "messageReference" || !att.id || !bodyIds.has(att.id) || typeof att.content !== "string") continue;
    try {
      const ref = JSON.parse(att.content) as { messageId?: string; messageSender?: { user?: { id?: string } } };
      if (ref.messageId === att.id && ref.messageSender?.user?.id?.toLowerCase() === senderLower) {
        out.push(att.id);
      }
    } catch {
      continue;
    }
  }
  return out;
}
