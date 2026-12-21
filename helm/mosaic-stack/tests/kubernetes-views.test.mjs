// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { projectRead, summarize } from "../files/openclaw-seed/extensions/kubernetes/views.ts";

const scope = ["sample", "get", "deployments", "-A"];
test("counts only unavailable objects, including absent available replicas", () => {
  const result = summarize("shortfalls", "east a 1 <none>\neast b 0 <none>\nwest a 3 2\nwest b 1 2\n", scope);
  assert.equal(result.inspected, 4);
  assert.equal(result.matched, 2);
  assert.equal(result.stdout, "east/a\t1\t0\t1\nwest/a\t3\t2\t1");
  assert.equal(result.nextPageToken, null);
  assert.equal(summarize("shortfalls", "", scope).matched, 0);
});

test("malformed rows cannot turn a partial read into a zero", () => {
  for (const data of ["one two", "one two <none> 1", "a b 1 1\na b 1 1", "a b 1 -1", "a b 1 0\n..."]) {
    assert.throws(() => summarize("shortfalls", data, scope));
  }
});

test("active failures are separate from completed, deleting and ready pods", () => {
  const rows = ["done <none> Succeeded False <none> <none>", "old <none> Failed False <none> X",
    "drain 2026-01-01T01:00:00Z Running False <none> <none>", "live <none> Running True <none> <none>",
    "web <none> Pending False ImagePullBackOff <none>", "api <none> Running False <none> CrashLoopBackOff",
    "init <none> Pending <none> <none> <none>"].map(s => {
      const [name, ...tail] = s.split(" ");
      return ["dev", name, "node", "app-rs", ...tail].join(" ");
    }).join("\n");
  const v = summarize("blockers", rows, ["sample", "get", "pods"]);
  assert.deepEqual([v.inspected, v.inactiveExcluded, v.matched], [7, 3, 3]);
  assert.deepEqual(v.stdout.split("\n").map(line => line.split("\t")[0]), ["dev/web", "dev/api", "dev/init"]);
  assert.match(v.stdout, /ImagePullBackOff/);
});

test("pagination binds the full projection, view, arguments and cluster", () => {
  const rows = Array.from({length: 37}, (_, i) => "dev api-" + i + " 1 0").join("\n");
  const one = summarize("shortfalls", rows, scope);
  assert.equal(one.matched, 37);
  assert.equal(one.returned, 20);
  assert.ok(one.nextPageToken);
  const two = summarize("shortfalls", rows, scope, one.nextPageToken);
  assert.equal(two.nextPageToken, null);
  assert.equal(two.returned, 17);
  assert.equal(new Set((one.stdout+"\n"+two.stdout).split("\n")).size, 37);
  assert.throws(() => summarize("shortfalls", rows.replace("api-30", "updated"), scope, one.nextPageToken));
  assert.throws(() => summarize("shortfalls", rows, ["other", ...scope.slice(1)], one.nextPageToken));
  assert.throws(() => summarize("shortfalls", rows, scope, "bad"));
});

test("views keep read scope and refuse conflicting flags or other resources", () => {
  const args = ["get", "pods", "-A", "--field-selector", "spec.nodeName=worker-1"];
  assert.deepEqual(projectRead(args,"blockers").args.slice(0,args.length),args);
  assert.equal(projectRead(args, undefined), undefined);
  for (const a of [["delete","pods"], ["get","secrets"],["get","pods","-n","--raw"],
       ["get","pods","-A","-o","yaml"], ["get","pods","--field-selector","spec.nodeName=n,other=a"],
       ["get","pods","--as","root"],["get","deployments"]]) {
    assert.throws(() => projectRead(a, "blockers"));
  }
  assert.throws(() => projectRead(args, undefined, "invalid"));
  assert.throws(() => projectRead(args, "shortfalls"));
  assert.throws(() => projectRead(args, "blockers", "invalid"));
});
