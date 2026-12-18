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

export type GraphMentionTarget = {
  kind: "application" | "user";
  id: string;
  displayName: string;
};

function escapeMentionHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function buildGraphMentionPayload(html: string, target: GraphMentionTarget): Record<string, unknown> {
  const displayName = target.displayName.trim() || target.id;
  const mentionBlock = `<p><at id="0">${escapeMentionHtml(displayName)}</at></p>`;
  const mentioned =
    target.kind === "application"
      ? { application: { id: target.id, displayName, applicationIdentityType: "bot" } }
      : { user: { id: target.id, displayName, userIdentityType: "aadUser" } };
  return {
    body: { contentType: "html", content: `${mentionBlock}
${html}` },
    mentions: [{ id: 0, mentionText: displayName, mentioned }],
  };
}

export type GraphMessage = {
  id: string;
  createdDateTime: string;
  deletedDateTime?: string | null;
  messageType?: string;
  chatId?: string;
  from?: {
    user?: { id?: string; displayName?: string };
    application?: { id?: string; displayName?: string };
  };
  body?: { contentType?: string; content?: string };
  mentions?: Array<{ id?: number; mentionText?: string; mentioned?: { user?: { id?: string; displayName?: string } } }>;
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

  async sendHtmlMessage(chatId: string, html: string, mention?: GraphMentionTarget): Promise<{ id: string }> {
    const chatPath = `/v1.0/chats/${encodeURIComponent(chatId)}/messages`;
    let receipt: { id?: string };
    if (mention) {
      try {
        receipt = await this.request<{ id?: string }>(chatPath, "POST", buildGraphMentionPayload(html, mention));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("msteams_graph_http_400_")) throw err;
        receipt = await this.request<{ id?: string }>(chatPath, "POST", {
          body: { contentType: "html", content: html },
        });
      }
    } else {
      receipt = await this.request<{ id?: string }>(chatPath, "POST", {
        body: { contentType: "html", content: html },
      });
    }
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

function collectAdaptiveCardText(node: unknown, out: string[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectAdaptiveCardText(item, out);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (obj.isSubtle === true) return;
  if (obj.type === "TextBlock" && typeof obj.text === "string" && obj.text.trim()) {
    out.push(obj.text);
    return;
  }
  if (obj.type === "RichTextBlock" && Array.isArray(obj.inlines)) {
    const line = obj.inlines
      .map((inline) => (typeof inline === "string" ? inline : typeof (inline as { text?: unknown })?.text === "string" ? String((inline as { text: string }).text) : ""))
      .join("")
      .trim();
    if (line) out.push(line);
    return;
  }
  for (const key of ["body", "items", "columns", "card"]) {
    if (key in obj) collectAdaptiveCardText(obj[key], out);
  }
}

export function extractAdaptiveCardText(message: GraphMessage): string {
  const { body, attachments } = message;
  if (!Array.isArray(attachments) || !attachments.length) return "";
  const bodyHtml = typeof body?.content === "string" ? body.content : "";
  const tags = bodyHtml.matchAll(/<attachment\s+id\s*=\s*(?:"([^"]+)"|'([^']+)')\s*(?:\/>|>\s*<\/attachment\s*>)/gi);
  const bodyIds = new Set(Array.from(tags, ([, d, s]) => d ?? s));
  const chunks: string[] = [];
  for (const att of attachments) {
    if (att?.contentType !== "application/vnd.microsoft.card.adaptive" || typeof att.content !== "string") continue;
    if (bodyIds.size && att.id && !bodyIds.has(att.id)) continue;
    try {
      const card = JSON.parse(att.content) as unknown;
      collectAdaptiveCardText(card, chunks);
    } catch {
      continue;
    }
  }
  return chunks.join("\n\n").trim();
}

export function extractGroupMentionInput(message: GraphMessage, senderId: string): string | null {
  if (message.body?.contentType !== "html" || !Array.isArray(message.mentions)) return null;
  const senderLower = senderId.toLowerCase();
  const botMentions = message.mentions.filter((m) => m.mentioned?.user?.id?.toLowerCase() === senderLower);
  if (!botMentions.length) return null;

  const ids = new Set(
    botMentions
      .filter((m) => Number.isInteger(m.id) && (m.id as number) >= 0)
      .map((m) => String(m.id)),
  );
  if (ids.size) {
    let mentioned = false;
    const stripped = String(message.body.content || "").replace(
      /<at\b[^>]*\bid\s*=\s*(?:"([0-9]+)"|'([0-9]+)'|([0-9]+))[^>]*>[\s\S]*?<\/at>/gi,
      (whole, a?: string, b?: string, c?: string) => {
        if (!ids.has(a ?? b ?? c ?? "")) return whole;
        mentioned = true;
        return "";
      },
    );
    if (mentioned) {
      const text = plainTextFromGraphBody({ contentType: "html", content: stripped });
      if (text) return text;
    }
  }

  const cardText = extractAdaptiveCardText(message);
  if (!cardText) return null;
  const mentionNames = new Set(
    botMentions
      .flatMap((m) => [m.mentionText, m.mentioned?.user?.displayName])
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .map((v) => v.trim().toLowerCase()),
  );
  let cardMentioned = false;
  const strippedCard = cardText.replace(/<at\b[^>]*>([\s\S]*?)<\/at>/gi, (whole, inner: string) => {
    const cleanInner = inner.trim().toLowerCase();
    if (!mentionNames.size || mentionNames.has(cleanInner)) {
      cardMentioned = true;
      return "";
    }
    return whole;
  });
  if (!cardMentioned) {
    const lowerCard = cardText.toLowerCase();
    const matchedName = Array.from(mentionNames).find((n) => lowerCard.includes(n));
    if (!matchedName) return null;
  }
  const cleaned = strippedCard.replace(/[ \t]+/g, " ").replace(/\n[ \t]+/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return cleaned || null;
}

export function extractQuotedMessageIds(message: GraphMessage, senderId: string): string[] {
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

// Authenticate the sender and check group membership in the poller before resolving references.
// A mention addresses the bot. A quote supplies context independently of that routing decision.
export async function resolveGroupInput(
  message: GraphMessage,
  account: { senderId: string; chatId: string; allowQuotedReplies: boolean },
  sentMessageIds: Record<string, string>,
  loadMessage: (id: string) => Promise<GraphMessage>,
): Promise<{ inputText: string; quotedContext: string } | null> {
  if (message.chatId && message.chatId !== account.chatId) return null;
  const mention = extractGroupMentionInput(message, account.senderId);
  const userId = message.from?.user?.id;
  const canQuote = account.allowQuotedReplies && userId;
  const replyId = canQuote
    ? extractQuotedMessageIds(message, account.senderId).find((id) => Object.hasOwn(sentMessageIds, id))
    : undefined;
  // Only a verified prior bot reply can substitute for an explicit mention.
  const inputText = mention || (replyId && plainTextFromGraphBody(message.body));
  if (!inputText) return null;
  const current = { inputText, quotedContext: "" };
  if (!userId || !account.allowQuotedReplies || inputText.startsWith("/")) return current;
  if (replyId) {
    current.quotedContext = `[Quoted previous MOSAIC reply ${replyId}]: ${sentMessageIds[replyId]}\n\n`;
    return current;
  }

  // A human may reference their own question with an explicit mention. Graph's
  // messagePreview is truncated and is not authoritative. Resolve one hop only.
  const [id] = extractQuotedMessageIds(message, userId);
  if (!id || !/^\d+$/.test(id) || id === message.id) return current;
  const original = await loadMessage(id).catch(() => undefined);
  if (
    original?.id === id &&
    original.chatId === account.chatId &&
    original.from?.user?.id?.toLowerCase() === userId.toLowerCase() &&
    original.messageType === "message" &&
    !original.deletedDateTime &&
    Date.parse(original.createdDateTime) < Date.parse(message.createdDateTime)
  ) {
    const question = extractGroupMentionInput(original, account.senderId) || plainTextFromGraphBody(original.body);
    if (question) {
      current.quotedContext = `[Earlier message quoted by the current user]\n${JSON.stringify(question)}\n\n[Current request]\n`;
      return current;
    }
  }
  current.quotedContext = "[Quoted message unavailable. Ask for the original text if needed.]\n\n";
  return current;
}
