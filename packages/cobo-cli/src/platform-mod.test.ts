import { expect, test } from "bun:test";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  CreateBot,
  CreateLoop,
  InteractionParser,
  InteractionSpec,
  UpdateBot,
  UpdatePreferences,
} from "../../protocol/src";

const root = join(import.meta.dir, "../platform-mod");
const system = ".cohub/APPEND_SYSTEM.md";
const skills = [
  "cobo-acceptance",
  "cobo-decision",
  "cobo-delivery",
  "cobo-loops",
  "cobo-memory",
  "cobo-parallel-work",
  "cobo-team",
  "cobo-tradeoffs",
  "cobo-work",
  "cobo-workbench",
];
const offline = ["tools/cobo.ts", "tools/learn.ts", "tools/memory-state.ts"];
const runtime = [
  ".cohub/setup.sh",
  "tools/cli.ts",
  "tools/commands.ts",
  "tools/origin.ts",
  ...offline,
];
const skillPath = (name: string) => `.agents/skills/${name}/SKILL.md`;
const read = (path: string) =>
  new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(root, path)));

test("the platform Mod distributes only regular UTF-8 instructions, skills and runtime", () => {
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
    (path) => !lstatSync(join(root, path)).isDirectory(),
  );
  expect(files.sort()).toEqual([system, "AGENTS.md", ...skills.map(skillPath), ...runtime].sort());
  for (const path of files) {
    expect(lstatSync(join(root, path)).isFile()).toBeTrue();
    expect(read(path)).not.toContain("\0");
  }
});

test("main, worker and handoff replies use distinct routes while preserving rollback markers", () => {
  for (const path of [system, "AGENTS.md", skillPath("cobo-delivery")]) {
    expect(read(path)).toContain("cobo-delivery-v1");
    expect(read(path)).toContain("cobo-delivery-v2");
    expect(read(path)).toContain("cobo-delivery-v3");
    expect(read(path)).toContain("cobo say");
  }
  for (const path of [system, "AGENTS.md"]) {
    expect(read(path)).toContain('"delivery":"cli"');
    expect(read(path)).toContain("cobo wake");
  }
  expect(read(system)).toContain("private working notes");
  expect(read(system)).toContain("cobo report");
  expect(read(skillPath("cobo-team"))).toContain("cobo report <handoffId>");
  expect(read(skillPath("cobo-parallel-work"))).toContain("cobo wake");
});

test("live updates continue the work but file delivery follows the active CLI turn", () => {
  const main = read(system).split("## Main Bot · CLI")[1].split("## Boundaries")[0];
  expect(main).toMatch(/user message or card response.*first acknowledge.*`cobo say`/i);
  expect(main).toMatch(/updates in order.*latest correction.*once/i);
  expect(main).toMatch(/already finished.*normally/i);
  expect(read("AGENTS.md")).toMatch(/continue.*current native turn.*`outputDir`.*never.*earlier/i);
});

test("top-level loop checks are read-only except for explicit messages or notices", () => {
  for (const file of [system, "AGENTS.md", skillPath("cobo-loops")]) {
    expect(read(file)).toContain("[cobo-loop:<id>]");
  }
  const run = read(skillPath("cobo-loops")).split("## Main Bot")[0];
  expect(run).toContain("No writes or delegation");
  expect(run).toContain("end silently");
  expect(run).toContain("cobo say");
  expect(run).toContain("cobo notify");
});

test("memory pass is JSON-only; silent foreground learning keeps an offline rollback path", () => {
  for (const file of [system, "AGENTS.md", skillPath("cobo-memory")]) {
    expect(read(file)).toMatch(/Memory pass:.*no tools.*JSON/i);
  }
  for (const file of [system, "AGENTS.md", skillPath("cobo-memory"), "tools/cobo.ts"]) {
    expect(read(file)).toContain("cobo-memory-v1");
  }
  const [current, rollback] = read(skillPath("cobo-memory")).split("cobo-delivery-v2");
  expect(current).toContain("cobo memory learn");
  expect(current).not.toContain("tools/cobo.ts");
  expect(rollback).toContain("tools/cobo.ts memory");
  for (const file of offline) {
    expect(read(file)).not.toMatch(/\bfetch\b|COHUB_|process\.env|\bBun\b/);
  }
});

test("live follow-ups defer automatic learning without disabling explicit memory requests", () => {
  const memory = read(skillPath("cobo-memory")).split("## Rollback")[0];
  for (const rules of [read(system), memory]) {
    expect(rules).toMatch(/live follow-up.*merged.*read-only Memory pass/i);
    expect(rules).toMatch(/entire task.*skip `learn`.*never substitute `remember`/i);
  }
  expect(read("AGENTS.md")).toMatch(/single-message.*learn/i);
  expect(memory).toMatch(/single-message.*`cobo memory learn/i);
  expect(memory).toMatch(/Only when explicitly requested:.*`cobo memory remember/s);
});

test("every routed native skill has matching YAML discovery metadata and instructions", () => {
  const rules = read("AGENTS.md");
  for (const name of skills) {
    expect(rules).toContain(`\`${name}\``);
    const [, yaml, body] = read(skillPath(name)).match(/^---\n([\s\S]+?)\n---\n([\s\S]+)$/) ?? [];
    expect(Bun.YAML.parse(yaml)).toEqual({
      name,
      description: expect.stringMatching(/[a-z].*\p{Script=Han}/iu),
    });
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

test("a public build for the requester goes straight to a private attachment, not a decision", () => {
  const policy = read(system);
  expect(policy).toMatch(
    /`cobo artifact`.*`outputDir`.*打包发我.*privately.*without another confirmation/,
  );
  expect(policy).toMatch(/Never use public uploads, platform commands/);
  expect(policy).toMatch(/explicit approval.*publication.*remote push.*spending.*destructive/);
  expect(policy).toMatch(/external HTTP\(S\).*UUIDs.*never internal IDs or credentials/);
  expect(read(skillPath("cobo-decision"))).toMatch(/no reasonable default.*lacks approval/);
});

test("requested works ship by card without changing private delivery or handoff rules", () => {
  const work = read(skillPath("cobo-work"));
  for (const path of [
    system,
    "AGENTS.md",
    ...["cobo-delivery", "cobo-team", "cobo-decision"].map(skillPath),
  ])
    expect(read(path)).toContain("`cobo-work`");
  expect(read(system)).toMatch(/`cobo work` without a confirmation card/);
  expect(work).toMatch(/private original.*`cobo artifact`/);
  expect(work).toMatch(/same slug.*[Oo]mit visibility on updates to preserve access/);
  expect(work).toMatch(/exit 0.*`messageId`.*`blockId`.*`workId`.*no duplicate.*`cobo report`/);
  expect(work).toContain("this turn's outer `outputDir`");
  expect(work).toContain("raw worktree");
});

test("work instructions restrict the viewer, never promise confidentiality of static assets", () => {
  const work = read(skillPath("cobo-work"));
  for (const policy of [read(system), work]) {
    expect(policy).toMatch(/`--visibility space`.*(?:new works|by default)/);
    expect(policy).toMatch(/explicitly requests a public or shareable non-sensitive work/);
    expect(policy).toMatch(/anyone with a direct asset URL can read/);
    expect(policy).toMatch(
      /Never publish private or restricted.*identifiable personal content.*credentials.*even in `space`/,
    );
    expect(policy).toMatch(/platform username.*never set or change/i);
  }
  const examples = work.match(/^cobo work .+$/gm) ?? [];
  expect(examples.length).toBeGreaterThan(0);
  for (const line of examples) expect(line).toMatch(/--visibility (space|public)\b/);
});

test("standalone delivery verifies text and binaries before private registration", () => {
  const [delivery] = read(skillPath("cobo-delivery")).split("cobo-delivery-v2");
  expect(delivery).toMatch(/`outputDir`.*`write`.*`read`.*`cobo artifact .*`artifactId`/s);
  expect(delivery).toMatch(/verify the final bytes.*`cobo artifact '<outputDir>\/<filename>'`/s);
  expect(delivery).toContain("128 MiB");
  expect(delivery).not.toMatch(/\[file\]|tools\/cobo\.ts|≤ 2 MiB/);
  const formats = [
    "md",
    "csv",
    "html",
    "json",
    "txt",
    "apk",
    "zip",
    "tar.gz",
    "tgz",
    "dmg",
    "exe",
    "msi",
    "deb",
    "AppImage",
    "pdf",
    "png",
    "jpg",
    "jpeg",
    "webp",
    "gif",
  ];
  for (const ext of formats) expect(delivery).toContain(`\`.${ext}\``);
});

test("only v2 uses the offline check, five text formats and file marker", () => {
  const rollback = read(skillPath("cobo-delivery"))
    .split("cobo-delivery-v2")[1]
    .split("cobo-delivery-v1")[0];
  expect(rollback).toMatch(/`write`.*exactly one.*2 MiB.*`read`/s);
  expect(rollback).not.toContain("cobo artifact");
  expect(rollback).toContain("tools/cobo.ts check");
  expect(rollback).toContain("`[file]` alone on one line");
  const formats = rollback.match(/`\.[a-z]+`/g)?.sort();
  expect(formats).toEqual(["`.csv`", "`.html`", "`.json`", "`.md`", "`.txt`"]);
});

test("all five CLI card examples have complete fallbacks and still render on rollback", () => {
  const [current, legacy] = read(skillPath("cobo-decision")).split("## Rollback");
  expect(current).not.toContain("<interaction-json>");
  expect(legacy).toContain("<interaction-json>…</interaction-json>");
  const examples = Array.from(
    current.matchAll(/^cobo card <<'JSON'\n(.+)\nJSON$/gm),
    (match) => match[1],
  );
  const kinds = ["decision", "options", "comparison", "multi", "brief"] as const;
  expect(examples).toHaveLength(kinds.length);
  for (const [index, json] of examples.entries()) {
    const spec = InteractionSpec.parse(JSON.parse(json));
    const { component, fallback } = spec;
    expect(component.kind).toBe(kinds[index]);
    expect(fallback).toContain(component.title);
    if (component.kind === "brief") {
      expect(fallback).toContain(component.time);
      for (const field of component.parameters) {
        expect(fallback).toContain(field.label);
        for (const option of field.options) expect(fallback).toContain(option.label);
      }
    } else if ("options" in component) {
      for (const option of component.options) {
        expect(fallback).toContain(option.label);
        if ("tradeoff" in option) {
          expect(fallback).toContain(option.benefit);
          expect(fallback).toContain(option.tradeoff);
        }
      }
    }
    const parser = new InteractionParser(index % 2 === 0 ? "zh-CN" : "en");
    const parts = parser.push(`Intro\n<interaction-json>${json}</interaction-json>`);
    expect([...parts, ...parser.finish()]).toMatchObject([
      { type: "markdown", text: "Intro\n" },
      { type: "interaction", spec },
    ]);
  }
});

test("team, settings and automation examples match workbench inputs", () => {
  const examples = (skill: string, command: string) =>
    Array.from(
      read(skillPath(skill)).matchAll(new RegExp(`^cobo ${command} '(.+)'$`, "gm")),
      (match) => JSON.parse(match[1]),
    );
  const created = CreateBot.parse(examples("cobo-team", "bot create")[0]);
  const patch = UpdateBot.parse(examples("cobo-team", `bot update ${created.slug}`)[0]);
  for (const profile of [created, patch]) {
    expect(profile.role).toBeDefined();
    expect(profile.instructions).toBeDefined();
    expect(profile.antiJobs).toContain("cos");
  }
  UpdatePreferences.parse(examples("cobo-workbench", "preferences set")[0]);
  const loops = examples("cobo-loops", "loop create");
  expect(loops.map((loop) => CreateLoop.parse(loop).trigger.kind)).toEqual([
    "schedule",
    "change",
    "webhook",
  ]);
});
