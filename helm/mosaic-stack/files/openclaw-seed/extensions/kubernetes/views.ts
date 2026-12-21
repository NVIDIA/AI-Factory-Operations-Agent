// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { validateKubectlReadRequest } from "./policy.ts";

const projections = {
  shortfalls: ["deployments", ".spec.replicas", ".status.availableReplicas"],
  blockers: ["pods", ".spec.nodeName", ".metadata.ownerReferences[*].name", ".metadata.deletionTimestamp",
    ".status.phase", ".status.conditions[?(@.type==\"Ready\")].status",
    ".status.initContainerStatuses[*].state.waiting.reason", ".status.containerStatuses[*].state.waiting.reason"],
} as const;
type View = keyof typeof projections;
const pageSize = 20;
const tokenPattern = /^([a-f0-9]{64}):([1-9][0-9]{0,7})$/;

export function projectRead(args: string[], view: unknown, token?: unknown) {
  if (view === undefined && token === undefined) return;
  if (view !== "shortfalls" && view !== "blockers") throw new Error("Expected a shortfalls or blockers view");
  if (token !== undefined && (typeof token !== "string" || !tokenPattern.test(token))) throw new Error("Invalid pageToken");
  const [resource, ...paths] = projections[view];
  // Only append an internal projection to a scoped list. Never replace caller flags.
  const rest = args.slice(2);
  if (args[0] !== "get" || args[1] !== resource) throw new Error("Use get " + resource + " with this view");
  if (rest[0] === "-A" || rest[0] === "--all-namespaces") rest.shift();
  else if (rest[0] === "-n" || rest[0] === "--namespace") {
    rest.shift();
    if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(rest.shift() ?? "")) throw new Error("Invalid namespace");
  }
  if (view === "blockers" && rest[0] === "--field-selector") {
    rest.shift();
    if (!/^spec\.nodeName=[a-z0-9][a-z0-9.-]*$/.test(rest.shift() ?? "")) throw new Error("Expected spec.nodeName=NODE");
  }
  if (rest.length) throw new Error("Views allow only -A or -n NS and an optional pod --field-selector spec.nodeName=NODE");
  const columns = [".metadata.namespace", ".metadata.name", ...paths].map((p, i) => "C" + i + ":" + p);
  const projected = validateKubectlReadRequest([...args, "--no-headers", "-o", "custom-columns=" + columns.join(",")]);
  return { view, token, args: projected.args } as const;
}

function replicas(value: string) {
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Incomplete replica counts");
  return Number(value);
}

export function summarize(view: View, stdout: string, scope: string[], token?: unknown) {
  const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
  const objects = new Set<string>();
  const rows: string[] = [];
  let inactive = 0;
  for (const line of lines) {
    const fields = line.trim().split(/\s+/);
    const [ns, name] = fields;
    const id = ns + "/" + name;
    if (fields.length !== projections[view].length + 1 || !ns || !name || ns === "<none>" ||
        name === "<none>" || objects.has(id) || line.includes("...")) throw new Error("Incomplete or duplicate row in " + view);
    objects.add(id);
    if (view === "shortfalls") {
      const desired = replicas(fields[2]);
      const available = fields[3] === "<none>" ? 0 : replicas(fields[3]);
      if (available < desired) rows.push([id, desired, available, desired - available].join("\t"));
    } else {
      const [, , node, owners, deleting, phase, ready, initWait, wait] = fields;
      if (deleting !== "<none>" || ["Succeeded", "Failed"].includes(phase)) { inactive++; continue; }
      if (ready === "True" && phase === "Running" && initWait === "<none>" && wait === "<none>") continue;
      rows.push([id, node, owners, phase, ready, initWait, wait].join("\t"));
    }
  }
  const digest = createHash("sha256").update(JSON.stringify([scope, view, lines])).digest("hex");
  const prior = token === undefined ? null : tokenPattern.exec(String(token));
  const offset = prior ? Number(prior[2]) : 0;
  if (token !== undefined && (!prior || prior[1] !== digest || offset >= rows.length || offset % pageSize)) {
    throw new Error("View changed or invalid pageToken. Restart this view without pageToken.");
  }
  const page = rows.slice(offset, offset + pageSize);
  const end = offset + page.length;
  return {
    view, inspected: objects.size, matched: rows.length, inactiveExcluded: inactive,
    offset, returned: page.length, nextPageToken: end < rows.length ? digest + ":" + end : null,
    columns: view === "shortfalls" ? "namespace/name desired available missing" :
      "namespace/name node owners phase ready initWaiting waiting",
    stdout: page.join("\n"),
  };
}
