// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import {
  normalizeRewrittenUrls,
  plainTextFromGraphBody,
  renderMarkdownToTeamsHtmlParts,
} from "../files/openclaw-seed/extensions/msteams-graph/format.ts";
import {
  buildGraphMentionPayload,
  extractGroupMentionInput,
  extractQuotedBotMessageIds,
} from "../files/openclaw-seed/extensions/msteams-graph/graph.ts";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "openclaw/plugin-sdk/channel-core") {
      return {
        url: "data:text/javascript,export const createChatChannelPlugin = (p) => ({ ...p.base, outbound: p.outbound }); export const defineChannelPluginEntry = (e) => e;",
        shortCircuit: true,
      };
    }
    return next(specifier, context);
  },
});

const { default: teamsGraphEntry } = await import(
  "../files/openclaw-seed/extensions/msteams-graph/index.ts"
);
hooks.deregister();

test("renders escaped Markdown headings, lists, code, links, and tables into Graph HTML chunks", () => {
  const md = [
    "# Weekly Report",
    "",
    "| Node | Status |",
    "| --- | --- |",
    "| gpu-01 | Ready |",
    "",
    "- Link: [Dashboard](https://grafana.example/d/abc)",
    "- Raw tag: <script>alert(1)</script>",
  ].join("\n");

  const parts = renderMarkdownToTeamsHtmlParts(md, 18000);
  assert.equal(parts.length, 1);
  assert.match(parts[0], /<h1>Weekly Report<\/h1>/);
  assert.match(parts[0], /<table><thead><tr><th>Node<\/th><th>Status<\/th><\/tr><\/thead>/);
  assert.match(parts[0], /<td>gpu-01<\/td><td>Ready<\/td>/);
  assert.match(parts[0], /<a href="https:\/\/grafana\.example\/d\/abc">Dashboard<\/a>/);
  assert.doesNotMatch(parts[0], /<script>/);
  assert.match(parts[0], /&lt;script&gt;/);

  const longMd = Array.from({ length: 40 }, (_, i) => `- item ${i} ${"x".repeat(80)}`).join("\n");
  const chunked = renderMarkdownToTeamsHtmlParts(longMd, 800);
  assert.ok(chunked.length > 1);
  for (const part of chunked) assert.ok(Buffer.byteLength(part, "utf8") <= 800);
});

test("extracts verified group mentions, quoted bot replies, and rewrites configured URLs", () => {
  const botId = "11111111-1111-4111-8111-111111111111";
  const mentioned = extractGroupMentionInput(
    {
      id: "m1",
      createdDateTime: "2026-12-01T00:00:00Z",
      body: { contentType: "html", content: '<p><at id="0">Bot</at> check cluster health</p>' },
      mentions: [{ id: 0, mentioned: { user: { id: botId } } }],
    },
    botId,
  );
  assert.equal(mentioned, "check cluster health");

  const unmentioned = extractGroupMentionInput(
    {
      id: "m2",
      createdDateTime: "2026-12-01T00:00:00Z",
      body: { contentType: "html", content: "<p>Bot check cluster health</p>" },
      mentions: [],
    },
    botId,
  );
  assert.equal(unmentioned, null);

  const quoted = extractQuotedBotMessageIds(
    {
      id: "m3",
      createdDateTime: "2026-12-01T00:01:00Z",
      body: { contentType: "html", content: '<attachment id="1001"></attachment><p>follow up</p>' },
      attachments: [
        {
          id: "1001",
          contentType: "messageReference",
          content: JSON.stringify({ messageId: "1001", messageSender: { user: { id: botId } } }),
        },
      ],
    },
    botId,
  );
  assert.deepEqual(quoted, ["1001"]);

  assert.equal(plainTextFromGraphBody({ contentType: "html", content: "<p>a &amp; b</p>" }), "a & b");
  assert.equal(
    normalizeRewrittenUrls("see http://10.0.0.5:30080/d/x", ["http://10.0.0.5:30080"], "http://proxy.example:13080"),
    "see http://proxy.example:13080/d/x",
  );
});

test("registers native msteams-graph channel plugin with multi-account config and target resolution", () => {
  assert.equal(teamsGraphEntry.id, "msteams-graph");
  const plugin = teamsGraphEntry.plugin;
  const cfg = {
    channels: {
      "msteams-graph": {
        enabled: true,
        defaultAccount: "group",
        senderId: "11111111-1111-4111-8111-111111111111",
        senderUpn: "svc-mosaic@example.com",
        accounts: {
          group: {
            enabled: true,
            chatId: "19:examplegroupchatid@thread.v2",
            chatType: "group",
            allowedUserIds: ["22222222-2222-4222-8222-222222222222"],
          },
          dm: {
            enabled: true,
            chatId: "19:22222222-2222-4222-8222-222222222222_11111111-1111-4111-8111-111111111111@unq.gbl.spaces",
            chatType: "oneOnOne",
            recipientId: "22222222-2222-4222-8222-222222222222",
          },
        },
      },
    },
  };

  assert.deepEqual(plugin.config.listAccountIds(cfg), ["group", "dm"]);
  assert.equal(plugin.config.defaultAccountId(cfg), "group");
  assert.equal(plugin.messaging.normalizeTarget("chat:19:abc@thread.v2"), "19:abc@thread.v2");
  assert.equal(plugin.messaging.targetResolver.looksLikeId("chat:19:abc@thread.v2"), true);
  assert.equal(plugin.messaging.targetResolver.looksLikeId("not-a-chat"), false);

  const resolvedDefault = plugin.outbound.resolveTarget({ cfg, to: undefined });
  assert.equal(resolvedDefault.ok, true);
  assert.equal(resolvedDefault.to, "chat:19:examplegroupchatid@thread.v2");

  const resolvedDm = plugin.outbound.resolveTarget({ cfg, to: "dm" });
  assert.equal(resolvedDm.ok, true);
  assert.equal(
    resolvedDm.to,
    "chat:19:22222222-2222-4222-8222-222222222222_11111111-1111-4111-8111-111111111111@unq.gbl.spaces",
  );
});

test("authorizes allowlisted human Teams senders for slash commands while restricting app senders", () => {
  const indexSrc = readFileSync(
    new URL("../files/openclaw-seed/extensions/msteams-graph/index.ts", import.meta.url),
    "utf8",
  );
  assert.match(indexSrc, /CommandAuthorized:\s*!isAppSender/);
  assert.match(indexSrc, /account\.allowedAppIds\.includes\(appId\)/);
});

test("extracts mentions and text from Adaptive Card attachments sent by allowlisted peer bots", () => {
  const botId = "11111111-1111-4111-8111-111111111111";
  const cardMsg = {
    id: "m-card",
    createdDateTime: "2026-12-04T02:28:20Z",
    from: { application: { id: "22222222-2222-4222-8222-222222222222", displayName: "Peer AI" } },
    mentions: [{ mentionText: "svc-mosaic", mentioned: { user: { id: botId, displayName: "svc-mosaic" } } }],
    body: { contentType: "html", content: '<attachment id="card-1"></attachment>' },
    attachments: [
      {
        id: "card-1",
        contentType: "application/vnd.microsoft.card.adaptive",
        content: JSON.stringify({
          type: "AdaptiveCard",
          body: [
            { type: "TextBlock", text: 'Hello.\n\n<at id="0">svc-mosaic</at> What are the main components?' },
            { type: "ColumnSet", columns: [{ type: "Column", items: [{ type: "TextBlock", isSubtle: true, text: "Org footer" }] }] },
          ],
        }),
      },
    ],
  };
  const extracted = extractGroupMentionInput(cardMsg, botId);
  assert.equal(extracted, "Hello.\n\nWhat are the main components?");
});

test("builds valid Microsoft Graph chatMessageMention payload for peer bot replies", () => {
  const payload = buildGraphMentionPayload("<p>Live check complete.</p>", {
    kind: "application",
    id: "22222222-2222-4222-8222-222222222222",
    displayName: "Peer AI <Bot>",
  });
  assert.deepEqual(payload, {
    body: {
      contentType: "html",
      content: '<p><at id="0">Peer AI &lt;Bot&gt;</at></p>\n<p>Live check complete.</p>',
    },
    mentions: [
      {
        id: 0,
        mentionText: "Peer AI <Bot>",
        mentioned: {
          application: {
            id: "22222222-2222-4222-8222-222222222222",
            displayName: "Peer AI <Bot>",
            applicationIdentityType: "bot",
          },
        },
      },
    ],
  });
});
