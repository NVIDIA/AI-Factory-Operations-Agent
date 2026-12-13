// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const chart = fileURLToPath(new URL("..", import.meta.url));
const skillsRoot = join(chart, "files/openclaw-seed/skills");

function render(...args) {
  const result = spawnSync(
    "helm",
    ["template", "mosaic", chart, "--namespace", "mosaic-test", ...args],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function configMapBlock(rendered, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = rendered.match(
    new RegExp(`^  ${escaped}: \\|-\\n((?:    .*\\n|\\n)*)`, "m"),
  );
  assert.ok(match, `Missing ConfigMap key ${key}`);
  return match[1].replace(/^    /gm, "");
}

function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(match, "Missing YAML frontmatter");
  const raw = match[1];
  assert.doesNotMatch(raw, /\t/, "Frontmatter must not contain tabs");
  const name = raw.match(/^name:\s*(.+)$/m)?.[1]?.trim();
  const license = raw.match(/^license:\s*(.+)$/m)?.[1]?.trim();
  let description = "";
  const folded = raw.match(/^description:\s*>-\n((?:  .+\n?)+)/m);
  if (folded) {
    description = folded[1].replace(/^  /gm, "").replace(/\n+/g, " ").trim();
  } else {
    description = (raw.match(/^description:\s*(.+)$/m)?.[1] || "").trim().replace(/^"|"$/g, "");
  }
  return { raw, name, description, license };
}

test("keeps default AGENTS.md compact with generous OpenClaw bootstrap headroom", () => {
  const seed = render("--show-only", "templates/openclaw-seed-configmap.yaml");
  const agentsMd = configMapBlock(seed, "AGENTS.md");
  const config = JSON.parse(configMapBlock(seed, "openclaw.json"));

  assert.ok(
    agentsMd.length < 10000,
    `Expected default AGENTS.md < 10000 chars, got ${agentsMd.length}`,
  );
  assert.ok(config.agents.defaults.bootstrapMaxChars >= 20000);
  assert.ok(config.agents.defaults.bootstrapMaxChars >= agentsMd.length + 2048);
  assert.doesNotMatch(agentsMd, /^## Kubernetes$/m);
  assert.doesNotMatch(agentsMd, /^## Slurm$/m);
});

test("gates workspace skills and openclaw skill catalog on enabled chart modules", () => {
  const minimalArgs = [
    "--set", "modules.kubernetes.enabled=false",
    "--set", "modules.observability.enabled=false",
    "--set", "modules.grafana.enabled=false",
    "--set", "modules.research.enabled=false",
    "--set", "modules.diagnostics.enabled=false",
    "--set", "modules.bcm.enabled=false",
    "--set", "modules.slurm.enabled=false",
  ];
  const minimalSeed = render(...minimalArgs, "--show-only", "templates/openclaw-seed-configmap.yaml");
  const minimalConfig = JSON.parse(configMapBlock(minimalSeed, "openclaw.json"));
  assert.deepEqual(minimalConfig.agents.defaults.skills, ["gpu-networking", "remote-diagnostics"]);
  assert.doesNotMatch(minimalSeed, /^  (?:kubernetes|observability|grafana|iraop|hardware-agent|bcm|slurm)\.SKILL\.md:/m);

  const defaultSeed = render("--show-only", "templates/openclaw-seed-configmap.yaml");
  const defaultRuntime = render("--show-only", "templates/openclaw.yaml");
  const defaultConfig = JSON.parse(configMapBlock(defaultSeed, "openclaw.json"));
  assert.deepEqual(
    defaultConfig.agents.defaults.skills,
    ["gpu-networking", "grafana", "kubernetes", "observability", "remote-diagnostics", "slurm"],
  );
  assert.match(defaultRuntime, /cp \/seed\/kubernetes\.SKILL\.md \/home\/node\/\.openclaw\/workspace\/skills\/kubernetes\/SKILL\.md/);
  assert.match(defaultRuntime, /cp \/seed\/remote-diagnostics\.SKILL\.md \/home\/node\/\.openclaw\/workspace\/skills\/remote-diagnostics\/SKILL\.md/);
  assert.match(defaultRuntime, /cp \/seed\/grafana\.SKILL\.md \/home\/node\/\.openclaw\/workspace\/skills\/grafana\/SKILL\.md/);
});

test("enforces 3-stage progressive disclosure, single-hop references, evals, and skill cards", () => {
  const skillDirs = readdirSync(skillsRoot).sort();
  assert.deepEqual(skillDirs, [
    "bcm",
    "gpu-networking",
    "grafana",
    "hardware-agent",
    "iraop",
    "kubernetes",
    "observability",
    "remote-diagnostics",
    "slurm",
  ]);

  for (const skill of skillDirs) {
    const dir = join(skillsRoot, skill);
    const skillMdPath = join(dir, "SKILL.md");
    const content = readFileSync(skillMdPath, "utf8");
    const fm = parseFrontmatter(content);

    assert.equal(fm.name, skill, `${skill}: frontmatter name must match folder`);
    assert.ok(fm.license, `${skill}: missing license`);
    assert.ok(fm.description.length >= 120 && fm.description.length <= 600, `${skill}: description length ${fm.description.length} out of bounds`);
    assert.match(fm.description, /Do not use|Out of scope/i, `${skill}: description should state negative scope boundary`);
    assert.doesNotMatch(fm.description, /\b(I can|You can)\b/i, `${skill}: description must use third-person`);
    assert.ok(content.length < 10000, `${skill}: SKILL.md body (${content.length} chars) must stay well under OpenClaw 15KB limit`);

    for (const refMatch of content.matchAll(/\]\((references\/[^)]+)\)/g)) {
      const refRel = refMatch[1];
      assert.equal(refRel.split("/").length, 2, `${skill}: reference ${refRel} must be single-hop`);
      const refFull = join(dir, refRel);
      assert.ok(existsSync(refFull), `${skill}: missing referenced file ${refRel}`);
      const refBody = readFileSync(refFull, "utf8");
      assert.doesNotMatch(refBody, /\]\(references\//, `${skill}/${refRel}: nested 2-hop reference link is forbidden`);
    }

    const evalsPath = join(dir, "evals/evals.json");
    assert.ok(existsSync(evalsPath), `${skill}: missing evals/evals.json`);
    const evals = JSON.parse(readFileSync(evalsPath, "utf8"));
    assert.equal(evals.skill_name, skill);
    assert.ok(Array.isArray(evals.evals) && evals.evals.length >= 3, `${skill}: evals.json must contain >= 3 cases`);
    assert.ok(evals.evals.some((e) => e.expected_skill === skill), `${skill}: missing positive eval case`);
    assert.ok(evals.evals.some((e) => e.expected_skill === null), `${skill}: missing near-miss negative eval case`);

    const cardPath = join(dir, "skill-card.md");
    assert.ok(existsSync(cardPath), `${skill}: missing skill-card.md`);
    assert.match(readFileSync(cardPath, "utf8"), /Known Risks and Mitigations/);
  }
});
