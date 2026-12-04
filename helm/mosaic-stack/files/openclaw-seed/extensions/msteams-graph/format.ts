// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// Graph v1.0 chatMessage.body accepts text/html (not Bot Framework Markdown).
// Render a conservative, escaped HTML subset including headings, lists, code, links, and tables.

export function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] || c),
  );
}

export function plainTextFromGraphBody(body: { contentType?: string; content?: string } | undefined): string {
  if (!body) return "";
  if (body.contentType === "text") return String(body.content || "").trim();
  return String(body.content || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr)>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&#(x[0-9a-f]+|[0-9]+);/gi, (_, n: string) => {
      const v = n[0].toLowerCase() === "x" ? parseInt(n.slice(1), 16) : Number(n);
      return v <= 0x10ffff ? String.fromCodePoint(v) : "\ufffd";
    })
    .replace(/&(lt|gt|quot|apos|nbsp|amp);/g, (_, n: string) =>
      ({ lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", amp: "&" }[n] || n),
    )
    .trim();
}

export function normalizeRewrittenUrls(text: string, fromPrefixes: string[], toOrigin: string): string {
  let out = String(text);
  const cleanTo = toOrigin.replace(/\/+$/, "");
  if (!cleanTo) return out;
  for (const prefix of fromPrefixes) {
    if (prefix) out = out.replaceAll(prefix.replace(/\/+$/, ""), cleanTo);
  }
  return out;
}

function renderInline(line: string): string {
  const tokens: string[] = [];
  const hold = (h: string) => `\u0000${tokens.push(h) - 1}\u0000`;
  let s = line.replace(/\u0000/g, "\ufffd");
  s = s.replace(/`([^`\n]+)`/g, (_, code: string) => hold(`<code>${escapeHtml(code)}</code>`));
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label: string, href: string) => {
    try {
      const u = new URL(href);
      if (u.username || u.password) return `${label} (${href})`;
      return hold(`<a href="${escapeHtml(u.href)}">${escapeHtml(label)}</a>`);
    } catch {
      return `${label} (${href})`;
    }
  });
  s = escapeHtml(s);
  s = s.replace(/(https?:\/\/[^\s<)"]+)/g, (m) => `<a href="${m}">${m}</a>`);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, idx: string) => tokens[Number(idx)] || "");
}

function splitTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  const t = line.trim();
  return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(t);
}

export function renderMarkdownToTeamsHtmlParts(markdown: string, maxBytes = 18000): string[] {
  const lines = String(markdown || "").split(/\r?\n/);
  const blocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    // Markdown table
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableCells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes("|") && !lines[i].trim().startsWith("```")) {
        rows.push(splitTableCells(lines[i]));
        i++;
      }
      const thead = `<tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join("")}</tr>`;
      const tbody = rows
        .map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join("")}</tr>`)
        .join("");
      blocks.push(`<table><thead>${thead}</thead><tbody>${tbody}</tbody></table>`);
      continue;
    }

    // Heading (# -> h1, ## -> h2, ###/####/【...】 -> h3; avoid h4 which Teams renders smaller than body text)
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length;
      const tag = level === 1 ? "h1" : level === 2 ? "h2" : "h3";
      blocks.push(`<${tag}>${renderInline(heading[2])}</${tag}>`);
      i++;
      continue;
    }
    if (/^【[^】]{1,40}】$/.test(trimmed)) {
      blocks.push(`<h3>${escapeHtml(trimmed)}</h3>`);
      i++;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(renderInline(lines[i].trim().replace(/^>\s?/, "")));
        i++;
      }
      blocks.push(`<blockquote>${quoteLines.join("<br/>")}</blockquote>`);
      continue;
    }

    // Horizontal rule
    if (/^-{3,}$/.test(trimmed)) {
      blocks.push("<hr/>");
      i++;
      continue;
    }

    // Bullet list
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*[-*•]\s+/, ""))}</li>`);
        i++;
      }
      blocks.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Numbered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`);
        i++;
      }
      blocks.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Paragraph (coalesce contiguous plain lines)
    const para: string[] = [renderInline(line)];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trim().startsWith("```") &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^【[^】]{1,40}】$/.test(lines[i].trim()) &&
      !/^>\s?/.test(lines[i].trim()) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^-{3,}$/.test(lines[i].trim()) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      para.push(renderInline(lines[i]));
      i++;
    }
    blocks.push(`<p>${para.join("<br/>")}</p>`);
  }

  if (!blocks.length) return [`<p>${escapeHtml(String(markdown || ""))}</p>`];

  const parts: string[] = [];
  let cur = "";
  for (const blk of blocks) {
    if (Buffer.byteLength(blk, "utf8") > maxBytes) {
      if (cur) {
        parts.push(cur);
        cur = "";
      }
      // Split oversized block conservatively at character boundary
      let chunk = "";
      for (const ch of blk) {
        if (Buffer.byteLength(chunk + ch, "utf8") > maxBytes) {
          parts.push(chunk);
          chunk = ch;
        } else {
          chunk += ch;
        }
      }
      if (chunk) parts.push(chunk);
      continue;
    }
    if (cur && Buffer.byteLength(cur + "\n" + blk, "utf8") > maxBytes) {
      parts.push(cur);
      cur = blk;
    } else {
      cur = cur ? `${cur}\n${blk}` : blk;
    }
  }
  if (cur) parts.push(cur);
  return parts;
}
