// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs/promises";
import path from "node:path";
import { createChatChannelPlugin, defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import {
  normalizeRewrittenUrls,
  plainTextFromGraphBody,
  renderMarkdownToTeamsHtmlParts,
} from "./format.ts";
import {
  GraphClient,
  type GraphMessage,
  type GraphMentionTarget,
  GUID_RE,
  resolveGroupInput,
  TEAMS_CHAT_ID_RE,
} from "./graph.ts";

const CHANNEL_ID = "msteams-graph";
const DEFAULT_POLL_SECONDS = 10;

type AccountConfig = {
  accountId: string;
  enabled: boolean;
  name: string;
  chatId: string;
  chatType: "oneOnOne" | "group";
  senderId: string;
  senderUpn: string;
  recipientId?: string;
  allowedUserIds: string[];
  allowedAppIds: string[];
  mentionAppReplies: boolean;
  maxConsecutiveAppReplies: number;
  requireMention: boolean;
  allowQuotedReplies: boolean;
  pollSeconds: number;
  publicUrlRewriteFrom: string[];
  publicUrlRewriteTo: string;
};

type PollState = {
  version: number;
  accountId: string;
  chatId: string;
  activatedAt: string;
  cursor: string;
  processedIds: string[];
  sentMessageIds: Record<string, string>;
  consecutiveAppTurns?: number;
};

const graphClients = new Map<string, GraphClient>();

function getGraphClient(account: AccountConfig): GraphClient {
  const key = account.senderUpn.toLowerCase();
  let client = graphClients.get(key);
  if (!client) {
    client = new GraphClient(account.senderUpn);
    graphClients.set(key, client);
  }
  return client;
}

function channelCfgOf(cfg: Record<string, unknown> | undefined): Record<string, unknown> {
  const channels = (cfg?.channels && typeof cfg.channels === "object" ? cfg.channels : {}) as Record<string, unknown>;
  const raw = channels[CHANNEL_ID];
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

function listAccountIds(cfg: Record<string, unknown>): string[] {
  const ch = channelCfgOf(cfg);
  const accounts = (ch.accounts && typeof ch.accounts === "object" ? ch.accounts : {}) as Record<string, unknown>;
  const ids = Object.keys(accounts);
  if (ids.length) return ids;
  return ch.chatId ? ["default"] : [];
}

function resolveDefaultAccountId(cfg: Record<string, unknown>): string {
  const ch = channelCfgOf(cfg);
  const ids = listAccountIds(cfg);
  if (typeof ch.defaultAccount === "string" && ids.includes(ch.defaultAccount)) return ch.defaultAccount;
  return ids[0] || "default";
}

function resolveAccount(cfg: Record<string, unknown>, accountId?: string): AccountConfig {
  const ch = channelCfgOf(cfg);
  const id = accountId && accountId.trim() ? accountId.trim() : resolveDefaultAccountId(cfg);
  const accounts = (ch.accounts && typeof ch.accounts === "object" ? ch.accounts : {}) as Record<string, Record<string, unknown>>;
  const acc = accounts[id] || {};
  const chatType: "oneOnOne" | "group" = acc.chatType === "group" || ch.chatType === "group" ? "group" : "oneOnOne";
  const rawAllowed = Array.isArray(acc.allowedUserIds) ? acc.allowedUserIds : Array.isArray(ch.allowedUserIds) ? ch.allowedUserIds : [];
  const rawAllowedApps = Array.isArray(acc.allowedAppIds) ? acc.allowedAppIds : Array.isArray(ch.allowedAppIds) ? ch.allowedAppIds : [];
  const rawFrom = Array.isArray(ch.publicUrlRewriteFrom) ? ch.publicUrlRewriteFrom.map(String) : [];

  return {
    accountId: id,
    enabled: ch.enabled !== false && acc.enabled !== false,
    name: String(acc.name || `Teams (${id})`),
    chatId: String(acc.chatId || ch.chatId || "").trim(),
    chatType,
    senderId: String(acc.senderId || ch.senderId || "").trim(),
    senderUpn: String(acc.senderUpn || ch.senderUpn || "").trim(),
    recipientId: typeof (acc.recipientId ?? ch.recipientId) === "string" ? String(acc.recipientId ?? ch.recipientId).trim() : undefined,
    allowedUserIds: rawAllowed.map((u) => String(u).toLowerCase()),
    allowedAppIds: rawAllowedApps.map((u) => String(u).toLowerCase()),
    mentionAppReplies: Boolean(acc.mentionAppReplies ?? ch.mentionAppReplies),
    maxConsecutiveAppReplies: Math.max(1, Math.min(20, Number(acc.maxConsecutiveAppReplies || ch.maxConsecutiveAppReplies || 6) || 6)),
    requireMention: acc.requireMention !== false,
    allowQuotedReplies: Boolean(acc.allowQuotedReplies),
    pollSeconds: Math.max(5, Math.min(300, Number(acc.pollSeconds || ch.pollSeconds || DEFAULT_POLL_SECONDS) || DEFAULT_POLL_SECONDS)),
    publicUrlRewriteFrom: rawFrom,
    publicUrlRewriteTo: String(ch.publicUrlRewriteTo || "").trim(),
  };
}

function isConfigured(account: AccountConfig): boolean {
  return Boolean(
    account.chatId &&
      TEAMS_CHAT_ID_RE.test(account.chatId) &&
      GUID_RE.test(account.senderId) &&
      account.senderUpn &&
      process.env.MOSAIC_TEAMS_GRAPH_CREDENTIALS_JSON,
  );
}

function normalizeTarget(raw: string): string {
  return String(raw || "")
    .trim()
    .replace(/^(?:msteams-graph|teams-graph|teams|chat):/i, "")
    .trim();
}

function looksLikeTarget(raw: string): boolean {
  const n = normalizeTarget(raw);
  return TEAMS_CHAT_ID_RE.test(n) || n === "group" || n === "dm";
}

function resolveAccountForTarget(cfg: Record<string, unknown>, to: string | undefined, accountId?: string): { account: AccountConfig; chatId: string } {
  const cleaned = normalizeTarget(to || "");
  if (cleaned === "group" || cleaned === "dm") {
    const acc = resolveAccount(cfg, cleaned);
    return { account: acc, chatId: acc.chatId };
  }
  if (TEAMS_CHAT_ID_RE.test(cleaned)) {
    for (const id of listAccountIds(cfg)) {
      const acc = resolveAccount(cfg, id);
      if (acc.chatId === cleaned) return { account: acc, chatId: cleaned };
    }
    const fallback = resolveAccount(cfg, accountId);
    return { account: fallback, chatId: cleaned };
  }
  const acc = resolveAccount(cfg, accountId);
  return { account: acc, chatId: acc.chatId };
}

function stateFilePath(accountId: string): string {
  const home = process.env.OPENCLAW_HOME || "/home/node/.openclaw";
  return path.join(home, "state", `msteams-graph-${accountId.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`);
}

async function readState(account: AccountConfig): Promise<PollState> {
  const file = stateFilePath(account.accountId);
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as PollState;
    if (parsed.chatId === account.chatId && parsed.version === 1) return parsed;
  } catch {}
  const now = new Date().toISOString();
  const initial: PollState = {
    version: 1,
    accountId: account.accountId,
    chatId: account.chatId,
    activatedAt: now,
    cursor: now,
    processedIds: [],
    sentMessageIds: {},
  };
  await writeState(account, initial);
  return initial;
}

async function writeState(account: AccountConfig, state: PollState): Promise<void> {
  const file = stateFilePath(account.accountId);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  if (state.processedIds.length > 500) {
    state.processedIds = state.processedIds.slice(-500);
  }
  const keys = Object.keys(state.sentMessageIds);
  if (keys.length > 200) {
    for (const k of keys.slice(0, keys.length - 200)) delete state.sentMessageIds[k];
  }
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(tmp, file);
}

async function deliverTeamsMarkdown(
  account: AccountConfig,
  chatId: string,
  markdown: string,
  state?: PollState,
  mention?: GraphMentionTarget,
): Promise<string[]> {
  const client = getGraphClient(account);
  const normalized = normalizeRewrittenUrls(markdown, account.publicUrlRewriteFrom, account.publicUrlRewriteTo);
  const htmlParts = renderMarkdownToTeamsHtmlParts(normalized, 18000);
  const sentIds: string[] = [];
  for (let i = 0; i < htmlParts.length; i++) {
    const receipt = await client.sendHtmlMessage(chatId, htmlParts[i], i === 0 ? mention : undefined);
    sentIds.push(receipt.id);
    if (state) {
      state.sentMessageIds[receipt.id] = normalized.slice(0, 400);
    }
  }
  if (state) await writeState(account, state);
  return sentIds;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

async function runGraphPoller(ctx: {
  cfg: Record<string, unknown>;
  account: AccountConfig;
  channelRuntime: any;
  abortSignal?: AbortSignal;
  log?: { info?: (m: string) => void; warn?: (m: string) => void; error?: (m: string) => void };
}): Promise<void> {
  const { cfg, account, channelRuntime, abortSignal, log } = ctx;
  if (!account.enabled || !isConfigured(account)) {
    log?.warn?.(`[msteams-graph:${account.accountId}] skipped (not enabled or not configured)`);
    return;
  }

  const client = getGraphClient(account);
  await client.verifyIdentity(account.senderId, account.senderUpn);
  let memberIds = await client.verifyChatMembers({
    chatId: account.chatId,
    chatType: account.chatType,
    senderId: account.senderId,
    recipientId: account.recipientId,
  });
  const state = await readState(account);
  log?.info?.(
    `[msteams-graph:${account.accountId}] ready chatType=${account.chatType} chatId=${account.chatId} pollSeconds=${account.pollSeconds} members=${memberIds.size}`,
  );

  while (!abortSignal?.aborted) {
    try {
      memberIds = await client.verifyChatMembers({
        chatId: account.chatId,
        chatType: account.chatType,
        senderId: account.senderId,
        recipientId: account.recipientId,
      });
      const floorMs = Date.parse(state.cursor) - 300000;
      const messages = await client.fetchRecentMessages(account.chatId, floorMs);
      let newestMs = Date.parse(state.cursor);
      const processedSet = new Set(state.processedIds);

      for (const msg of messages) {
        const createdMs = Date.parse(msg.createdDateTime);
        if (Number.isFinite(createdMs) && createdMs > newestMs) newestMs = createdMs;
        if (!Number.isFinite(createdMs) || createdMs < Date.parse(state.activatedAt)) continue;
        if (processedSet.has(msg.id) || msg.deletedDateTime || msg.messageType !== "message") continue;

        const userId = msg.from?.user?.id?.toLowerCase() || "";
        const appId = !userId ? (msg.from?.application?.id?.toLowerCase() || "") : "";
        const isAppSender = Boolean(appId);
        const fromId = userId || appId;
        const fromName = msg.from?.user?.displayName || msg.from?.application?.displayName || fromId;
        if (!fromId || fromId === account.senderId.toLowerCase()) continue;

        let inputText: string | null = null;
        let quotedContext = "";

        if (account.chatType === "group") {
          if (isAppSender) {
            if (!account.allowedAppIds.includes(appId)) continue;
          } else if (!account.allowedUserIds.includes(userId) || !memberIds.has(userId)) {
            continue;
          }
          const resolved = await resolveGroupInput(msg, account, state.sentMessageIds, async (id) => {
            const recent = messages.find((candidate) => candidate.id === id);
            return recent ?? client.request<GraphMessage>(
              `/v1.0/chats/${encodeURIComponent(account.chatId)}/messages/${encodeURIComponent(id)}`,
            );
          });
          if (!resolved) continue;
          ({ inputText, quotedContext } = resolved);
        } else {
          if (fromId !== account.recipientId?.toLowerCase()) continue;
          inputText = plainTextFromGraphBody(msg.body) || null;
        }

        if (!inputText) continue;

        // Mark processed BEFORE invoking model to prevent duplicate execution on crash/restart
        state.processedIds.push(msg.id);
        processedSet.add(msg.id);
        state.cursor = new Date(newestMs).toISOString();
        await writeState(account, state);

        log?.info?.(`[msteams-graph:${account.accountId}] inbound msg=${msg.id} from=${fromId} chars=${inputText.length}`);

        const peerKind = account.chatType === "group" ? "group" : "direct";
        const route = channelRuntime.routing.resolveAgentRoute({
          cfg,
          channel: CHANNEL_ID,
          accountId: account.accountId,
          peer: { kind: peerKind, id: account.chatId },
        });
        const sessionKey = route.sessionKey;
        if (!isAppSender) {
          state.consecutiveAppTurns = 0;
        }
        const canMentionApp =
          isAppSender &&
          account.mentionAppReplies &&
          (state.consecutiveAppTurns || 0) < account.maxConsecutiveAppReplies;
        const replyMention: GraphMentionTarget | undefined = canMentionApp
          ? { kind: "application", id: appId, displayName: fromName }
          : undefined;
        const hitAppMentionCap = isAppSender && account.mentionAppReplies && !canMentionApp;
        const botGuard = isAppSender
          ? canMentionApp
            ? `[Peer AI application message from ${fromName}; answer using available read-only tools/connectors. The Teams channel adapter will attach an explicit @${fromName} mention on your reply, so you do not need to prefix "${fromName}:".]\n\n`
            : `[Peer AI application message from ${fromName}; answer using available read-only tools/connectors and do not @-mention ${fromName} back.]\n\n`
          : "";
        const agentPrompt = `${botGuard}${quotedContext}${inputText}`;

        await channelRuntime.inbound.run({
          channel: CHANNEL_ID,
          accountId: account.accountId,
          raw: msg,
          adapter: {
            ingest: () => ({
              id: msg.id,
              timestamp: createdMs,
              rawText: inputText!,
              textForAgent: agentPrompt,
              textForCommands: inputText!,
              raw: msg,
            }),
            resolveTurn: async (input: any) => {
              const ctxPayload = channelRuntime.inbound.buildContext({
                channel: CHANNEL_ID,
                accountId: account.accountId,
                timestamp: input.timestamp,
                from: isAppSender ? `${CHANNEL_ID}:app:${fromId}` : `${CHANNEL_ID}:${fromId}`,
                sender: { id: isAppSender ? `app:${fromId}` : fromId, name: fromName },
                conversation: {
                  kind: peerKind,
                  id: account.chatId,
                  label: account.name,
                },
                route: {
                  agentId: route.agentId,
                  accountId: account.accountId,
                  routeSessionKey: sessionKey,
                  dispatchSessionKey: sessionKey,
                },
                reply: { to: `chat:${account.chatId}` },
                message: {
                  rawBody: input.rawText,
                  commandBody: input.textForCommands,
                  bodyForAgent: input.textForAgent,
                },
                extra: {
                  MessageSid: msg.id,
                  ChatId: account.chatId,
                  SenderId: isAppSender ? `app:${fromId}` : fromId,
                  CommandAuthorized: !isAppSender,
                },
              });
              const storePath = channelRuntime.session.resolveStorePath((cfg as any).session?.store, {
                agentId: route.agentId,
              });
              return {
                cfg,
                channel: CHANNEL_ID,
                accountId: account.accountId,
                agentId: route.agentId,
                routeSessionKey: sessionKey,
                storePath,
                ctxPayload,
                recordInboundSession: channelRuntime.session.recordInboundSession,
                dispatchReplyWithBufferedBlockDispatcher: channelRuntime.reply.dispatchReplyWithBufferedBlockDispatcher,
                delivery: {
                  durable: () => ({ to: `chat:${account.chatId}` }),
                  deliver: async (payload: { text?: string; mediaUrl?: string; mediaUrls?: string[] }) => {
                    let body = String(payload?.text || "").trim();
                    const medias = [
                      ...(payload?.mediaUrl ? [payload.mediaUrl] : []),
                      ...(Array.isArray(payload?.mediaUrls) ? payload.mediaUrls : []),
                    ].filter(Boolean);
                    if (medias.length) {
                      body += "\n\n**附件 / 产物链接**\n" + medias.map((u) => `- [${u}](${u})`).join("\n");
                    }
                    if (!body) return { visibleReplySent: false };
                    // Re-verify membership before sending
                    await client.verifyChatMembers({
                      chatId: account.chatId,
                      chatType: account.chatType,
                      senderId: account.senderId,
                      recipientId: account.recipientId,
                    });
                    if (hitAppMentionCap) {
                      body += `\n\n_Auto @-mention paused after ${account.maxConsecutiveAppReplies} consecutive bot turns; any human message resets the counter._`;
                    }
                    if (isAppSender && replyMention) {
                      state.consecutiveAppTurns = (state.consecutiveAppTurns || 0) + 1;
                    }
                    const sent = await deliverTeamsMarkdown(account, account.chatId, body, state, replyMention);
                    log?.info?.(`[msteams-graph:${account.accountId}] delivered reply msgIds=${sent.join(",")}${replyMention ? ` mentionedApp=${replyMention.id} appTurn=${state.consecutiveAppTurns}/${account.maxConsecutiveAppReplies}` : ""}`);
                    return { visibleReplySent: true };
                  },
                },
              };
            },
          },
        });
      }

      state.cursor = new Date(newestMs).toISOString();
      await writeState(account, state);
    } catch (err) {
      log?.error?.(`[msteams-graph:${account.accountId}] poll error: ${err instanceof Error ? err.message : String(err)}`);
      await sleepAbortable(30000, abortSignal);
      continue;
    }

    await sleepAbortable(account.pollSeconds * 1000, abortSignal);
  }
}

async function sendTeamsOutboundText(ctx: {
  cfg: Record<string, unknown>;
  to?: string;
  text: string;
  accountId?: string;
}) {
  const { account, chatId } = resolveAccountForTarget(ctx.cfg, ctx.to, ctx.accountId);
  if (!chatId || !TEAMS_CHAT_ID_RE.test(chatId)) {
    throw new Error(`Invalid msteams-graph target: ${ctx.to}`);
  }
  const client = getGraphClient(account);
  await client.verifyChatMembers({
    chatId,
    chatType: account.chatType,
    senderId: account.senderId,
    recipientId: account.recipientId,
  });
  const state = await readState(account);
  const sentIds = await deliverTeamsMarkdown(account, chatId, ctx.text, state);
  return {
    channel: CHANNEL_ID,
    messageId: sentIds[0],
    chatId,
  };
}

const msTeamsGraphPlugin = createChatChannelPlugin({
  base: {
    id: CHANNEL_ID,
    meta: {
      id: CHANNEL_ID,
      label: "Teams (Graph)",
      selectionLabel: "Microsoft Teams (Graph Polling)",
      detailLabel: "Microsoft Teams via delegated Graph API",
      docsPath: "/channels/msteams-graph",
      docsLabel: "msteams-graph",
      blurb: "Native outbound Microsoft Graph polling channel for Teams DMs and allowlisted group chats.",
      order: 65,
    },
    capabilities: {
      chatTypes: ["direct", "group"],
      media: true,
      threads: false,
      reactions: false,
      edit: false,
      unsend: false,
      reply: true,
      effects: false,
      blockStreaming: false,
    },
    reload: { configPrefixes: [`channels.${CHANNEL_ID}`] },
    config: {
      listAccountIds,
      resolveAccount,
      defaultAccountId: resolveDefaultAccountId,
      isConfigured,
      unconfiguredReason: () => "Requires chatId, senderId, senderUpn, and MOSAIC_TEAMS_GRAPH_CREDENTIALS_JSON.",
      describeAccount: (account: AccountConfig) => ({
        accountId: account.accountId,
        name: account.name,
        configured: isConfigured(account),
        enabled: account.enabled,
      }),
    },
    messaging: {
      targetPrefixes: ["msteams-graph", "teams-graph", "chat"],
      normalizeTarget,
      targetResolver: {
        looksLikeId: looksLikeTarget,
        hint: "chat:<19:...@thread.v2 | 19:...@unq.gbl.spaces> or group | dm",
      },
    },
    gateway: {
      startAccount: async (ctx: any) => {
        if (!ctx.channelRuntime) {
          ctx.log?.warn?.("[msteams-graph] channelRuntime unavailable; poller not started");
          return;
        }
        await runGraphPoller(ctx);
      },
    },
    status: {
      buildAccountSnapshot: ({ account }: { account: AccountConfig }) => {
        const configured = isConfigured(account);
        return {
          accountId: account.accountId,
          name: account.name,
          enabled: account.enabled,
          configured,
          statusState: !account.enabled ? "disabled" : configured ? "configured" : "unconfigured",
        };
      },
    },
    agentPrompt: {
      messageToolHints: () => [
        "",
        "### Microsoft Teams (msteams-graph)",
        "- Native channel `msteams-graph` delivers formatted HTML (headings, tables, code, links) to Teams.",
        "- For investigations, lead with the finding and affected scope. Use short headings, group evidence under each incident, and finish with numbered actions.",
        "- Separate confirmed causes from hypotheses. Keep identifiers and timestamps in plain text, quote decisive evidence once, and use fenced code for commands or multiline logs.",
        "- For scheduled `cron` jobs targeting the Teams group chat, use `delivery: { mode: \"announce\", channel: \"msteams-graph\", to: \"chat:<teams-chat-id>\" }`.",
        "- For downloadable files, save them with `artifact_write` and include the returned artifact URLs in your reply.",
      ],
    },
  },
  outbound: {
    deliveryMode: "gateway",
    textChunkLimit: 18000,
    resolveTarget: ({ cfg, to, accountId }: { cfg?: Record<string, unknown>; to?: string; accountId?: string }) => {
      const { chatId } = resolveAccountForTarget(cfg || {}, to, accountId);
      if (chatId && TEAMS_CHAT_ID_RE.test(chatId)) {
        return { ok: true as const, to: `chat:${chatId}` };
      }
      return { ok: false as const, error: new Error(`Invalid msteams-graph target: ${to}`) };
    },
    sendText: sendTeamsOutboundText,
    sendMedia: async (ctx: {
      cfg: Record<string, unknown>;
      to?: string;
      text?: string;
      mediaUrl?: string;
      accountId?: string;
    }) => {
      const parts = [ctx.text?.trim(), ctx.mediaUrl ? `📎 产物文件：[${ctx.mediaUrl}](${ctx.mediaUrl})` : ""].filter(Boolean);
      return await sendTeamsOutboundText({
        cfg: ctx.cfg,
        to: ctx.to,
        text: parts.join("\n\n") || "(empty media)",
        accountId: ctx.accountId,
      });
    },
  },
});

export default defineChannelPluginEntry({
  id: CHANNEL_ID,
  name: "Microsoft Teams (Graph)",
  description: "Native OpenClaw channel for Microsoft Teams via outbound delegated Microsoft Graph polling.",
  plugin: msTeamsGraphPlugin,
});
