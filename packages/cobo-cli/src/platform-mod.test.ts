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
  "cobo-memory",
  "cobo-tradeoffs",
];
const tools = ["tools/cobo.ts", "tools/memory-state.ts"];
const skillPath = (name: string) => `.agents/skills/${name}/SKILL.md`;
const read = (path: string) =>
  new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(root, path)));

test("the platform Mod distributes only regular UTF-8 instructions, skills and local tools", () => {
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
    (path) => !lstatSync(join(root, path)).isDirectory(),
  );
  expect(files.sort()).toEqual([system, "AGENTS.md", ...skills.map(skillPath), ...tools].sort());
  for (const path of files) {
    expect(lstatSync(join(root, path)).isFile()).toBeTrue();
    expect(read(path)).not.toContain("\0");
  }
  for (const path of [system, "AGENTS.md", skillPath("cobo-delivery")]) {
    expect(read(path)).toContain("cobo-delivery-v1");
    expect(read(path)).toContain("cobo-delivery-v2");
  }
});

test("only foreground tasks route to local tools, never the read-only memory pass", () => {
  for (const file of [system, "AGENTS.md", skillPath("cobo-memory")]) {
    expect(read(file)).toMatch(/Memory pass:.*no tools/i);
  }
  for (const file of ["AGENTS.md", skillPath("cobo-memory"), tools[0]]) {
    expect(read(file)).toContain("cobo-memory-v1");
  }
  for (const file of tools) {
    expect(read(file)).not.toMatch(/\bfetch\b|COHUB_|process\.env|\bBun\b/);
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

test("chat and card replies need no marker; only legacy chat uses the escape prefix", () => {
  expect(read("AGENTS.md")).toContain("no prefix or attachment");
  const chatSkills = skills.filter((name) => name !== "cobo-delivery");
  for (const path of [system, "AGENTS.md", ...chatSkills.map(skillPath)]) {
    expect(read(path)).not.toMatch(/\[(answer|file)\]/);
  }
  const [current, legacy] = read(skillPath("cobo-delivery")).split("cobo-delivery-v1");
  expect(current).not.toMatch(/\[answer\]|deliveryPath/);
  expect(legacy).toContain("`deliveryPath` without `outputDir`");
  expect(legacy).toContain("`[answer]` alone on the first line");
  expect(legacy).not.toContain("[file]");
});

test("standalone delivery uses this turn's directory, native write and read, then the file marker", () => {
  const delivery = read(skillPath("cobo-delivery")).split("cobo-delivery-v1")[0];
  expect(delivery).toMatch(/`outputDir`.*`write`.*`read`.*`\[file\]` alone on one line/s);
  const formats = delivery.match(/`\.[a-z]+`/g)?.sort();
  expect(formats).toEqual(["`.csv`", "`.html`", "`.json`", "`.md`", "`.txt`"]);
});

test("decision and options examples render actionable cards with complete fallbacks", () => {
  const examples = read(skillPath("cobo-decision"))
    .split("\n\n")
    .filter((paragraph) => paragraph.includes("<interaction-json>"));
  expect(examples).toHaveLength(2);
  for (const [index, kind] of ["decision", "options"].entries()) {
    const parser = new InteractionParser(index === 0 ? "zh-CN" : "en");
    const parts = [...parser.push(examples[index]), ...parser.finish()];
    expect(parts).toMatchObject([
      { type: "markdown", text: expect.stringMatching(/\S/) },
      { type: "interaction", spec: { component: { kind } } },
    ]);
    const card = parts[1];
    if (card.type !== "interaction") throw new Error("Expected a card");
    const { component, fallback } = card.spec;
    if (!("options" in component)) throw new Error("Expected choices");
    expect(fallback).toContain(component.title);
    for (const option of component.options) expect(fallback).toContain(option.label);
  }
});
