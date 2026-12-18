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
  extractQuotedMessageIds,
  resolveGroupInput,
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
  for (const part of chunked) {
    assert.ok(Buffer.byteLength(part, "utf8") <= 800);
    assert.match(part, /^<ul><li>.*<\/li><\/ul>$/);
  }
});

test("groups UTC incident headings and keeps multi-level evidence literal and escaped", () => {
  const [html] = renderMarkdownToTeamsHtmlParts([
    "Incident timeline",
    "- `2026-02-01T12:00:00Z` to `2026-02-01T12:05:00Z`",
    "",
    "  - Affected pods:",
    "    - `ns/worker-1`",
    "    - `ns/worker-2`",
    '  - Supporting line: `2026-02-01T12:03:00Z <err> "A&B" **literal**`',
    "  - Confirmed cause: missing image",
    "",
    "- `2026-02-02T01:00:00Z` onward",
    "  - Status: undetermined",
  ].join("\n"));
  assert.match(html, /<h3>Incident timeline<\/h3>/);
  assert.match(html, /<p><strong>2026-02-01 · 12:00:00 – 12:05:00 UTC<\/strong><\/p>/);
  assert.ok(html.includes("<li><strong>Affected pods:</strong><ul><li>ns/worker-1</li><li>ns/worker-2</li></ul></li>"));
  assert.ok(html.includes("<strong>Supporting line:</strong> 2026-02-01T12:03:00Z &lt;err&gt; &quot;A&amp;B&quot; **literal**"));
  assert.ok(html.includes("<strong>Confirmed cause:</strong> missing image"));
  assert.ok(html.includes("<strong>2026-02-02 · 01:00:00 UTC onward</strong>"));
  assert.ok(html.includes("<strong>Status:</strong> undetermined"));
  assert.doesNotMatch(html, /<code>|<err>/);
});

test("retains mixed list types, ordinary inline code, commands and timestamps outside headings", () => {
  const [html] = renderMarkdownToTeamsHtmlParts([
    "Run `tool status` before continuing.",
    "1. Check nodes",
    "   - `node-a`",
    "   - `node-b`",
    "2. Review events",
    "\t- `2026-03-15T13:15:00Z`",
    "",
    "```sh",
    "tool logs --limit 10 > out",
    "```",
    "",
    "- Use `tool help`.",
  ].join("\n"));
  assert.match(html, /Run <code>tool status<\/code>/);
  assert.ok(html.includes("<ol><li><strong>Check nodes</strong><ul><li>node-a</li><li>node-b</li></ul></li>"));
  assert.ok(html.includes("<li><strong>Review events</strong><ul><li>2026-03-15T13:15:00Z</li></ul></li></ol>"));
  assert.ok(html.includes("<pre><code>tool logs --limit 10 &gt; out</code></pre>"));
  assert.ok(html.includes("Use <code>tool help</code>."));
});

test("splits long lists between complete incidents and retains numbering across messages", () => {
  const md = Array.from({ length: 12 }, (_, i) => `${i + 1}. Inspect\n  - café-${i}`).join("\n");
  const parts = renderMarkdownToTeamsHtmlParts(md, 165);
  assert.ok(parts.length > 1);
  let count = 0;
  for (const part of parts) {
    assert.ok(Buffer.byteLength(part, "utf8") <= 165);
    assert.ok(part.startsWith(count ? `<ol start="${count + 1}">` : "<ol>"));
    assert.ok(part.endsWith("</ol>"));
    count += (part.match(/<\/ul><\/li>/g) || []).length;
  }
  assert.equal(count, 12);
});

test("continues large incidents between child lists without cutting a log or an HTML tag", () => {
  const children = Array.from({ length: 10 }, (_, i) => `    - node-${i} received <alert> ✅`);
  const md = ["- 2026-02-01T12:00:00Z", "  - Nodes", ...children].join("\n");
  const parts = renderMarkdownToTeamsHtmlParts(md, 130);
  assert.ok(parts.length > 1);
  for (const part of parts) {
    assert.ok(Buffer.byteLength(part, "utf8") <= 130);
    assert.match(part, /^(<p>|<ul>)/);
    assert.match(part, /(<\/p>|<\/ul>)$/);
  }
  const combined = parts.join("");
  assert.equal((combined.match(/received &lt;alert&gt; ✅/g) || []).length, children.length);
  assert.equal((combined.match(/<strong>Nodes<\/strong>/g) || []).length, 1);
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

  const quoted = extractQuotedMessageIds(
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

const group = {
  chatId: "19:example@thread.v2",
  senderId: "11111111-1111-4111-8111-111111111111",
  allowQuotedReplies: true,
};
const operatorId = "22222222-2222-4222-8222-222222222222";
const anotherId = "33333333-3333-4333-8333-333333333333";
const mentions = [{ id: 0, mentioned: { user: { id: group.senderId } } }];
const original = {
  id: "101",
  chatId: group.chatId,
  createdDateTime: "2026-12-01T00:00:00Z",
  messageType: "message",
  from: { user: { id: operatorId } },
  mentions,
  body: { contentType: "html", content: '<p><at id="0">Bot</at> Find unhealthy deployments &amp; explain the cause.</p>' },
};
function followUp(author, mention = true, text = "Please answer this question again.") {
  return {
    ...original,
    id: "102",
    createdDateTime: "2026-12-01T00:50:00Z",
    mentions: mention ? mentions : [],
    body: {
      contentType: "html",
      content: `<attachment id="101"></attachment><p>${mention ? '<at id="0">Bot</at> ' : ""}${text}</p>`,
    },
    attachments: [{
      id: "101",
      contentType: "messageReference",
      content: JSON.stringify({ messageId: "101", messagePreview: "untrusted preview", messageSender: { user: { id: author } } }),
    }],
  };
}

test("an explicit mention retains the sender's complete earlier question as agent context only", async () => {
  const reads = [];
  const turn = await resolveGroupInput(followUp(operatorId), group, {}, async (id) => {
    reads.push(id);
    return original;
  });
  assert.deepEqual(reads, ["101"]);
  assert.equal(turn.inputText, "Please answer this question again.");
  assert.match(turn.quotedContext, /Find unhealthy deployments & explain the cause\./);
  assert.doesNotMatch(turn.quotedContext, /untrusted preview|<at/);
});

test("a saved bot reply works with or without a mention and requires a delivery receipt", async (t) => {
  const load = t.mock.fn();
  for (const mention of [true, false]) {
    const turn = await resolveGroupInput(followUp(group.senderId, mention), group, { "101": "Earlier answer" }, load);
    assert.equal(turn.inputText, "Please answer this question again.");
    assert.match(turn.quotedContext, /Earlier answer/);
  }
  assert.equal(await resolveGroupInput(followUp(group.senderId, false), group, {}, load), null);
  assert.equal(load.mock.callCount(), 0);
});

test("human quotes require a mention and never expand apps, third parties, commands or disabled quotes", async (t) => {
  const load = t.mock.fn();
  assert.equal(await resolveGroupInput(followUp(operatorId, false), group, {}, load), null);
  const app = { ...followUp(operatorId), from: { application: { id: anotherId } } };
  const malformed = followUp(operatorId);
  malformed.attachments[0].id = "103";
  for (const msg of [app, malformed, followUp(anotherId)]) {
    assert.equal((await resolveGroupInput(msg, group, {}, load)).quotedContext, "");
  }
  const off = { ...group, allowQuotedReplies: false };
  assert.equal((await resolveGroupInput(followUp(operatorId), off, {}, load)).quotedContext, "");
  const command = await resolveGroupInput(followUp(operatorId, true, "/status"), group, {}, load);
  assert.deepEqual(command, { inputText: "/status", quotedContext: "" });
  assert.equal(load.mock.callCount(), 0);
});

test("missing, deleted, mismatched or future originals never inject previews or unrelated text", async () => {
  for (const patch of [
    { deletedDateTime: "2026-12-01T00:01:00Z" },
    { id: "103" },
    { from: { user: { id: anotherId } } },
    { chatId: "19:other@thread.v2" },
    { createdDateTime: "2026-12-01T00:55:00Z" },
    { messageType: "systemEventMessage" },
    null,
  ]) {
    const turn = await resolveGroupInput(followUp(operatorId), group, {}, async () => {
      if (!patch) throw new Error("Graph unavailable");
      return { ...original, ...patch };
    });
    assert.match(turn.quotedContext, /unavailable/);
    assert.doesNotMatch(turn.quotedContext, /untrusted preview|unhealthy deployments|Graph unavailable/);
  }
});
