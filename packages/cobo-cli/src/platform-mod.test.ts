import { expect, test } from "bun:test";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { InteractionParser } from "../../protocol/src";

const root = join(import.meta.dir, "../platform-mod");
const system = ".cohub/APPEND_SYSTEM.md";
const skills = [
  "cobo-acceptance",
  "cobo-decision",
  "cobo-delivery",
  "cobo-image",
  "cobo-tradeoffs",
];
const skillPath = (name: string) => `.agents/skills/${name}/SKILL.md`;
const read = (path: string) =>
  new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(root, path)));

test("the platform Mod distributes only regular UTF-8 instruction and skill files", () => {
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
    (path) => !lstatSync(join(root, path)).isDirectory(),
  );
  expect(files.sort()).toEqual([system, "AGENTS.md", ...skills.map(skillPath)].sort());
  for (const path of files) {
    expect(lstatSync(join(root, path)).isFile()).toBeTrue();
    expect(read(path)).not.toContain("\0");
  }
  for (const path of [system, "AGENTS.md", skillPath("cobo-delivery")]) {
    expect(read(path)).toContain("cobo-delivery-v1");
  }
});

test("every routed native skill has matching YAML discovery metadata and instructions", () => {
  const rules = read("AGENTS.md");
  for (const name of skills) {
    expect(rules).toContain(`\`${name}\``);
    const [, yaml, body] = read(skillPath(name)).match(/^---\n([\s\S]+?)\n---\n([\s\S]+)$/) ?? [];
    expect(Bun.YAML.parse(yaml)).toEqual({ name, description: expect.stringMatching(/\S/) });
    expect(body.trim()).not.toBe("");
  }
});

test("the image skill uses one exact proposal command and never orders media", () => {
  const skill = read(skillPath("cobo-image"));
  expect(read(system)).toContain("cobo-image");
  expect(skill).toContain("node /mods/cobo/tools/cobo models image");
  expect(skill).toContain(`node /mods/cobo/tools/cobo image propose <<'COBO'
{"model":"MODEL_ID","prompt":"FULL_PROMPT"}
COBO`);
  expect(skill).toContain("[image]");
  expect(skill).not.toContain("cohub generate");
});

test("the decision skill example renders an actionable card with a Markdown fallback", () => {
  const parser = new InteractionParser("zh-CN");
  const example = read(skillPath("cobo-decision")).split("\n[answer]\n")[1].split("\n\n")[0];
  expect([...parser.push(example), ...parser.finish()]).toMatchObject([
    { type: "markdown" },
    {
      type: "interaction",
      spec: { fallback: expect.stringMatching(/\S/), component: { kind: "decision" } },
    },
  ]);
});
