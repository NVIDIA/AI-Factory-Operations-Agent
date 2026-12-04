// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";

const DEFAULT_PUBLIC_BASE = "/mosaic-artifacts";
const SAFE_ARTIFACT_RE = /^[a-zA-Z0-9._-]{1,180}\.(md|html|csv|json|txt|svg|png|pdf|yaml|yml|log)$/;
const CONTENT_TYPES: Record<string, string> = {
  ".md": "text/markdown; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".pdf": "application/pdf",
};
const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;

export function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] || c),
  );
}

export function normalizeArtifactUrls(text: string, fromPrefixes: string[], toOrigin: string): string {
  let out = String(text);
  const cleanTo = toOrigin.replace(/\/+$/, "");
  if (!cleanTo) return out;
  for (const p of fromPrefixes) {
    if (p) out = out.replaceAll(p.replace(/\/+$/, ""), cleanTo);
  }
  return out;
}

export function sanitizeArtifactFilename(raw: string): string {
  const base = basename(String(raw || "").trim());
  const ext = extname(base).toLowerCase();
  const allowedExt = ext in CONTENT_TYPES ? ext : ".md";
  const rawStem = ext in CONTENT_TYPES ? base.slice(0, -ext.length) : base;
  const stem = rawStem.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "").slice(0, 150);
  const safeStem = stem || `artifact_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}`;
  return `${safeStem}${allowedExt}`;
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
      return hold(`<a href="${escapeHtml(u.href)}" target="_blank">${escapeHtml(label)}</a>`);
    } catch {
      return `${label} (${href})`;
    }
  });
  s = escapeHtml(s);
  s = s.replace(/(https?:\/\/[^\s<)"]+)/g, '<a href="$1" target="_blank">$1</a>');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, idx: string) => tokens[Number(idx)] || "");
}

function splitTableCells(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(line.trim());
}

function markdownToHtmlDoc(title: string, mdFilename: string, publicBase: string, md: string): string {
  const lines = md.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      out.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableCells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes("|") && !lines[i].trim().startsWith("```")) {
        rows.push(splitTableCells(lines[i]));
        i++;
      }
      const thead = `<tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join("")}</tr>`;
      const tbody = rows.map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join("")}</tr>`).join("");
      out.push(`<table><thead>${thead}</thead><tbody>${tbody}</tbody></table>`);
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      out.push(`<h${h[1].length}>${renderInline(h[2])}</h${h[1].length}>`);
      i++;
      continue;
    }
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(renderInline(lines[i].trim().replace(/^>\s?/, "")));
        i++;
      }
      out.push(`<blockquote>${quoteLines.join("<br/>")}</blockquote>`);
      continue;
    }
    if (/^-{3,}$/.test(trimmed)) {
      out.push("<hr/>");
      i++;
      continue;
    }
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*[-*•]\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }
    const para: string[] = [renderInline(line)];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trim().startsWith("```") &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^>\s?/.test(lines[i].trim()) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^-{3,}$/.test(lines[i].trim()) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      para.push(renderInline(lines[i]));
      i++;
    }
    out.push(`<p>${para.join("<br/>")}</p>`);
  }

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;max-width:1040px;margin:2rem auto;padding:0 1.4rem;line-height:1.65;color:#1f2937}
h1,h2,h3,h4{color:#111827;border-bottom:1px solid #e5e7eb;padding-bottom:.25rem;margin-top:1.5rem}
code{background:#f3f4f6;padding:.12rem .35rem;border-radius:4px;font-size:.9em}
pre{background:#111827;color:#f9fafb;padding:1rem;border-radius:8px;overflow:auto}
pre code{background:transparent;padding:0}
blockquote{margin:1rem 0;padding:.6rem 1rem;border-left:4px solid #3b82f6;background:#eff6ff;color:#1e3a8a;border-radius:0 6px 6px 0}
table{border-collapse:collapse;width:100%;margin:1rem 0;font-size:.94em}
th,td{border:1px solid #d1d5db;padding:.5rem .75rem;text-align:left;vertical-align:top}
th{background:#f3f4f6;font-weight:600;color:#111827}
tbody tr:nth-child(even){background:#f9fafb}
a{color:#0f62fe}
.meta{background:#f0fdf4;border:1px solid #bbf7d0;padding:.8rem 1rem;border-radius:8px;margin-bottom:1.2rem}
</style></head><body>
<div class="meta"><strong>Download source:</strong>
<a href="${escapeHtml(publicBase)}/${encodeURIComponent(mdFilename)}" download>${escapeHtml(mdFilename)}</a> |
<a href="${escapeHtml(publicBase)}/">Artifacts archive</a></div>
${out.join("\n")}
</body></html>\n`;
}

function jsonResult(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
}

export function createArtifactsHttpHandler(artifactsDir: string, publicBase: string, routePrefix = "/mosaic-artifacts") {
  const rePrefix = new RegExp(`^${routePrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/?`);
  return async (req: { method?: string; url?: string }, res: { statusCode: number; setHeader: (k: string, v: string) => void; end: (body?: unknown) => void }) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.statusCode = 405;
      res.end("Method Not Allowed");
      return true;
    }
    const urlObj = new URL(req.url || `${routePrefix}/`, "http://localhost");
    const rel = decodeURIComponent(urlObj.pathname.replace(rePrefix, ""));
    if (!rel) {
      const files = readdirSync(artifactsDir)
        .filter((f) => SAFE_ARTIFACT_RE.test(f))
        .map((f) => {
          const st = statSync(join(artifactsDir, f));
          return { name: f, size: st.size, mtime: st.mtime.toISOString() };
        })
        .sort((a, b) => b.mtime.localeCompare(a.mtime));
      const rows = files
        .map(
          (f) =>
            `<tr><td><a href="${escapeHtml(publicBase)}/${encodeURIComponent(f.name)}">${escapeHtml(f.name)}</a></td><td>${f.size} B</td><td>${escapeHtml(f.mtime)}</td></tr>`,
        )
        .join("\n");
      res.statusCode = 200;
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>MOSAIC Artifacts Archive</title>` +
          `<style>body{font-family:sans-serif;max-width:920px;margin:2rem auto;padding:0 1rem}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:.5rem;border-bottom:1px solid #e5e7eb}</style></head>` +
          `<body><h2>MOSAIC Artifacts Archive</h2><table><thead><tr><th>Filename</th><th>Size</th><th>Updated (UTC)</th></tr></thead><tbody>${rows || '<tr><td colspan="3">No archived artifacts yet</td></tr>'}</tbody></table></body></html>`,
      );
      return true;
    }
    if (!SAFE_ARTIFACT_RE.test(rel)) {
      res.statusCode = 400;
      res.end("Invalid artifact filename");
      return true;
    }
    try {
      const buf = readFileSync(join(artifactsDir, rel));
      res.statusCode = 200;
      res.setHeader("content-type", CONTENT_TYPES[extname(rel).toLowerCase()] || "application/octet-stream");
      res.end(req.method === "HEAD" ? undefined : buf);
    } catch {
      res.statusCode = 404;
      res.end("Not Found");
    }
    return true;
  };
}

export default definePluginEntry({
  id: "mosaic-artifacts",
  name: "MOSAIC Generic Artifact Outlet",
  description: "Domain-agnostic file artifact storage and Gateway HTTP outlet for OpenClaw agents.",
  register(api) {
    const cfg = (api.pluginConfig && typeof api.pluginConfig === "object" ? api.pluginConfig : {}) as Record<string, unknown>;
    const publicBase = String(cfg.publicBaseUrl || DEFAULT_PUBLIC_BASE).replace(/\/+$/, "");
    const rewriteFrom = Array.isArray(cfg.rewriteFrom) ? cfg.rewriteFrom.map(String) : [];
    const rewriteTo = String(cfg.rewriteTo || "");

    const home = process.env.OPENCLAW_HOME || "/home/node/.openclaw";
    const artifactsDir = join(home, "artifacts");
    mkdirSync(artifactsDir, { recursive: true });

    api.registerHttpRoute({
      path: "/mosaic-artifacts",
      auth: "plugin",
      match: "prefix",
      handler: createArtifactsHttpHandler(artifactsDir, publicBase, "/mosaic-artifacts"),
    });

    api.registerTool({
      name: "artifact_write",
      label: "Write Downloadable Artifact File",
      description:
        "Save a text or binary file artifact (.md, .html, .csv, .json, .txt, .yaml, .svg, .png, .pdf) to MOSAIC persistent artifact storage and return downloadable URL(s). For .md files, also generates a styled .html preview.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          filename: {
            type: "string",
            description: "Archival filename with extension (e.g. cluster-health-report_prod_2026-12-04_1400.md, metrics.csv).",
          },
          title: {
            type: "string",
            description: "Optional human-readable title used for Markdown HTML preview.",
          },
          content: {
            type: "string",
            description: "UTF-8 text content of the file.",
          },
          contentBase64: {
            type: "string",
            description: "Optional Base64-encoded binary content (e.g. for .png or .pdf).",
          },
        },
        required: ["filename"],
      },
      async execute(_toolCallId, params) {
        const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
        const filename = sanitizeArtifactFilename(String(p.filename || ""));
        const ext = extname(filename).toLowerCase();
        mkdirSync(artifactsDir, { recursive: true });

        let bytes = 0;
        let previewFilename: string | undefined;
        let previewUrl: string | undefined;

        if (typeof p.contentBase64 === "string" && p.contentBase64.trim()) {
          const buf = Buffer.from(p.contentBase64.trim(), "base64");
          if (buf.length > MAX_ARTIFACT_BYTES) throw new Error("artifact_too_large");
          writeFileSync(join(artifactsDir, filename), buf);
          bytes = buf.length;
        } else {
          const text = normalizeArtifactUrls(String(p.content ?? ""), rewriteFrom, rewriteTo);
          bytes = Buffer.byteLength(text, "utf8");
          if (bytes > MAX_ARTIFACT_BYTES) throw new Error("artifact_too_large");
          writeFileSync(join(artifactsDir, filename), text, "utf8");
          if (ext === ".md") {
            const stem = filename.slice(0, -3);
            previewFilename = `${stem}.html`;
            const title = String(p.title || stem);
            writeFileSync(join(artifactsDir, previewFilename), markdownToHtmlDoc(title, filename, publicBase, text), "utf8");
            previewUrl = `${publicBase}/${encodeURIComponent(previewFilename)}`;
          }
        }

        return jsonResult({
          saved: true,
          filename,
          url: `${publicBase}/${encodeURIComponent(filename)}`,
          ...(previewFilename ? { previewFilename, previewUrl } : {}),
          archiveIndexUrl: `${publicBase}/`,
          bytes,
        });
      },
    });

    api.registerTool({
      name: "artifact_list",
      label: "List Archived Artifacts",
      description: "List archived downloadable files stored on MOSAIC with their download URLs.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          prefix: { type: "string", description: "Optional filename prefix filter." },
        },
      },
      async execute(_toolCallId, params) {
        const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
        const prefix = typeof p.prefix === "string" ? p.prefix.trim() : "";
        mkdirSync(artifactsDir, { recursive: true });
        const files = readdirSync(artifactsDir)
          .filter((f) => SAFE_ARTIFACT_RE.test(f) && (!prefix || f.startsWith(prefix)))
          .map((f) => {
            const st = statSync(join(artifactsDir, f));
            return {
              filename: f,
              bytes: st.size,
              updatedAt: st.mtime.toISOString(),
              url: `${publicBase}/${encodeURIComponent(f)}`,
            };
          })
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return jsonResult({ archiveIndexUrl: `${publicBase}/`, count: files.length, files });
      },
    });
  },
});
