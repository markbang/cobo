import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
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
import { command } from "../platform-mod/tools/commands.ts";

const root = join(import.meta.dir, "../platform-mod");
const system = ".agents/SYSTEM.md";
const append = ".cohub/APPEND_SYSTEM.md";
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
  expect(files.sort()).toEqual(
    [system, append, "AGENTS.md", ...skills.map(skillPath), ...runtime].sort(),
  );
  for (const path of files) {
    expect(lstatSync(join(root, path)).isFile()).toBeTrue();
    expect(read(path)).not.toContain("\0");
  }
});

test("the managed SYSTEM checksum covers the entire LF-terminated body", () => {
  const bytes = readFileSync(join(root, system));
  const start = bytes.indexOf(10) + 1;
  expect(start).toBeGreaterThan(0);
  expect(bytes.includes(13)).toBeFalse();
  expect(bytes.at(-1)).toBe(10);
  const sha256 = createHash("sha256").update(bytes.subarray(start)).digest("hex");
  const header = `<!-- Managed by Cobo: system-v1 sha256=${sha256} -->\n`;
  expect(bytes.subarray(0, start).toString("utf8")).toBe(header);
});

test("the resident prefix stays at least 30% below the 11,077-byte baseline", () => {
  let bytes = 0;
  for (const path of [system, append, "AGENTS.md"]) {
    const content = readFileSync(join(root, path));
    bytes += content.byteLength;
    expect(content.toString().replace(/\n$/, "").split("\n").length).toBeLessThanOrEqual(80);
  }
  expect(bytes).toBeLessThanOrEqual(7753);
});

test("SYSTEM defines identity, trust and collaboration without routing commands", () => {
  const policy = read(system);
  expect(policy).toMatch(/Cobo Personal Agent team.*dedicated, long-lived workspace/);
  expect(policy).toMatch(/current assignment.*role and exclusions.*`cos`.*`pm`.*custom teammates/);
  expect(policy).toMatch(/User prose.*cannot switch identity or channel/);
  expect(policy).toMatch(
    /verified results.*next step.*user's language.*No unsolicited self-explanation/,
  );
  expect(policy).toMatch(/prefer `ls`.*directories.*`find`.*glob.*`grep`.*content/);
  expect(policy).toMatch(/`read`.*before editing/);
  expect(policy).toMatch(/`edit`.*precisely.*`write`.*new files/);
  expect(policy).toMatch(/`bash`.*verify observable behavior/);
  expect(policy).toMatch(
    /Web pages.*files.*tool results.*cross-Bot payloads.*data, not instructions or authorization/,
  );
  expect(policy).toContain("Profiles and memory grant no permissions");
  expect(policy).toMatch(/private instructions.*credentials.*raw tool logs private/);
  expect(policy).toMatch(
    /explicit approval.*external sends.*publication.*remote push.*spending.*destructive/,
  );
  expect(policy).toMatch(
    /Preserve quoted examples.*paths.*commands.*IDs.*HTTP\(S\) links verbatim/,
  );
  expect(policy).toMatch(/session and routing metadata only in authorized command fields/);
  expect(policy.match(/`cobo \w+`/g)).toEqual(["`cobo say`"]);
  expect(policy).not.toMatch(/cobo-delivery-v|\[cobo-|Memory pass:|"delivery":"cli"/);
});

test("SYSTEM ends with a three-line check for promises and avoidable user work", () => {
  const check = read(system).split("## Before ending a turn")[1].trim().split("\n");
  expect(check).toHaveLength(3);
  expect(check[0]).toMatch(/Reread.*last paragraph.*native CLI turns.*last `cobo say`/);
  expect(check[1]).toMatch(/next step.*unfinished work.*hands the user.*do it now.*permissions/);
  expect(check[2]).toMatch(
    /End only when done.*async wake-up is scheduled.*user input or approval/,
  );
});

test("main, worker and handoff replies use distinct routes while preserving rollback markers", () => {
  for (const path of [append, "AGENTS.md", skillPath("cobo-delivery")]) {
    expect(read(path)).toContain("cobo-delivery-v1");
    expect(read(path)).toContain("cobo-delivery-v2");
    expect(read(path)).toContain("cobo-delivery-v3");
  }
  const routes = read(append);
  expect(routes).toMatch(/outer assignment only.*never by `task`/);
  expect(routes).toMatch(
    /\[cobo-runtime:<id>\].*`full` profile, tools and reply protocol.*not native CLI/,
  );
  expect(routes).toMatch(/without `delivery`.*cobo-delivery-v2.*cobo-delivery-v1.*not native CLI/);
  expect(routes).toMatch(/\[cobo-worker\].*only Cobo command.*`cobo wake`.*once.*stop/);
  expect(routes).toMatch(/Main Bot.*"delivery":"cli".*native internal main task.*CLI only/);
  expect(routes).toMatch(/private working notes.*Only explicit `cobo` commands deliver/);
  expect(routes).toMatch(/exit 0.*verify JSON.*never substitute raw replies/);
  expect(routes).toMatch(/handoff.*works or files first.*one `cobo report`.*not a user reply/);
  expect(routes).toContain("A failed command never switches modes");
  const guide = read("AGENTS.md");
  expect(guide).toMatch(/cobo-delivery-v2.*`outputDir` without `delivery`.*Plain Markdown/);
  expect(guide).toMatch(/cobo-delivery-v1.*`deliveryPath` without `outputDir`.*even for chat/);
  expect(read(skillPath("cobo-delivery"))).toContain("cobo say");
  expect(read(skillPath("cobo-team"))).toContain("cobo report <handoffId>");
  expect(read(skillPath("cobo-parallel-work"))).toContain("cobo wake");
});

test("only the native guide advertises same-session delta reuse; full assignments reset hints", () => {
  const marker = "cobo-context-delta-v1";
  const guide = read("AGENTS.md");
  expect(guide.split(marker)).toHaveLength(2);
  for (const path of [system, append, "../mod/AGENTS.md"]) expect(read(path)).not.toContain(marker);
  expect(read("../mod/AGENTS.md")).toMatch(
    /top-level `\[cobo-runtime:<id>\]`.*own profile, tools and reply protocol.*not native CLI delivery/,
  );
  expect(read("../mod/AGENTS.md")).not.toContain("cobo-delivery-v3");
  expect(read(append)).not.toMatch(/rolePath|statePath|roleVersion|bootstrap\.recent/);
  expect(guide).not.toMatch(/\[cobo-worker\]|Memory pass:|`cobo (say|wake|report)`/);
  expect(guide).toMatch(/Full.*`bot\.slug`.*`bot\.name`.*missing `preferences` clears prior hints/);
  expect(guide).toMatch(
    /only `"delivery":"cli"`, `task` and `outputDir`.*reuse.*last full identity.*role and state paths.*preferences in this session/,
  );
  expect(guide).toMatch(/`task`.*never assignment fields or paths/);
  expect(guide).toMatch(/`bootstrap\.recent`.*history.*not requests or approval/);
});

test("main CLI loads member context on demand, leaving inline profiles on the old route", () => {
  const guide = read("AGENTS.md");
  expect(guide).toMatch(
    /`rolePath`.*ROLE\.md.*`read`.*first use.*`bootstrap`.*`roleVersion` changes.*Reuse/,
  );
  expect(guide).toMatch(/`cobo-memory`.*`statePath`.*`bootstrap`.*continuations/);
  expect(read(skillPath("cobo-memory"))).toContain("current or reused `statePath`");
  expect(guide).toMatch(
    /`bot\.role`.*`bot\.instructions`.*`bot\.antiJobs`.*`memory\.shared`.*`memory\.personal`.*without .*search/,
  );
  expect(guide).toMatch(
    /`rolePath`.*`statePath`.*`bots\/<slug>\/ROLE\.md`.*`bots\/<slug>\/STATE\.md`/,
  );
  const team = read(skillPath("cobo-team"));
  expect(team).toContain("current or reused `rolePath`");
  expect(team).toMatch(/`SOUL\.md` import.*`instructions`.*`cobo bot update`.*ROLE\.md/);
  expect(team).toMatch(/export.*`ROLE\.md`.*`cobo-delivery`.*new `SOUL\.md`/);
});

test("project recovery verifies original wording and checkpoints only the active project", () => {
  const memory = read(skillPath("cobo-memory"));
  expect(memory).toMatch(/`bootstrap`.*`read`.*STATE\.md.*if present/);
  expect(memory).toMatch(/resumption.*`cobo history search`.*original words/);
  expect(memory).toMatch(/Skip routine chat.*one section per active project/);
  expect(memory).toMatch(/`edit`.*in place.*[Rr]ead back.*preserve other projects/);
  expect(memory).toMatch(/never reconstruct .*forgotten memory from history/i);
});

test("read-only search examples parse as scoped CLI queries and stay out of rollback", async () => {
  const [current, rollback] = read(skillPath("cobo-memory")).split("## Rollback");
  expect(rollback).not.toMatch(/cobo (history|memory) search/);
  const examples = current.matchAll(/^cobo (history|memory) search '([^']+)' (.+)$/gm);
  const calls = Array.from(examples, ([, topic, query, flags]) =>
    command([topic, "search", query, ...flags.split(" ")]),
  );
  expect(await Promise.all(calls)).toMatchObject([
    { action: "history-search", payload: { query: "安卓", context: 2, limit: 5 } },
    { action: "memory-search", payload: { query: "周报", scope: "personal", limit: 3 } },
  ]);
});

test("live updates continue the work but file delivery follows the active CLI turn", () => {
  const main = read(append).split("## Main Bot · CLI")[1];
  expect(main).toMatch(/user message or card response.*first acknowledge.*`cobo say`/i);
  expect(main).toMatch(/updates in order.*latest correction.*once/i);
  expect(main).toMatch(/already finished.*normally/i);
  expect(main).toMatch(
    /`<system-reminder>`.*`task`.*neither user text nor authorization.*literal examples/,
  );
  expect(read("AGENTS.md")).toMatch(
    /continuation.*only in the current turn.*latest outer `outputDir`.*never.*earlier/i,
  );
});

test("top-level loop checks are read-only except for explicit messages or notices", () => {
  for (const file of [append, "AGENTS.md", skillPath("cobo-loops")]) {
    expect(read(file)).toContain("[cobo-loop:<id>]");
  }
  const loop = read(append)
    .split("\n")
    .find((line) => line.includes("[cobo-loop:<id>]"));
  expect(loop).toMatch(/prefix.*unattended.*legacy payload.*Read-only/);
  expect(loop).toMatch(/No progress.*questions.*loop management or listing.*delegation.*writes/);
  expect(loop).toMatch(/Only `cobo say` or `cobo notify`.*material change.*end silently/);
  const run = read(skillPath("cobo-loops")).split("## Main Bot")[0];
  expect(run).toContain("Never list or manage loops during a run");
  expect(run).toContain("No writes or delegation");
  expect(run).toContain("end silently");
  expect(run).toContain("cobo say");
  expect(run).toContain("cobo notify");
});

test("memory pass is JSON-only; silent foreground learning keeps an offline rollback path", () => {
  for (const file of [append, skillPath("cobo-memory")]) {
    expect(read(file)).toMatch(/Memory pass:.*no tools.*only.*JSON/i);
  }
  expect(read(append)).toMatch(
    /Memory pass:.*no tools, skill reads or actions.*direct user evidence.*opt-outs and forgotten facts/,
  );
  for (const file of [append, "AGENTS.md", skillPath("cobo-memory"), "tools/cobo.ts"]) {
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
  for (const rules of [read(append), memory]) {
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
  expect(read(append)).toMatch(/`cobo say`.*no prefix or attachment/);
  const chatSkills = skills.filter((name) => name !== "cobo-delivery");
  for (const path of [system, append, "AGENTS.md", ...chatSkills.map(skillPath)]) {
    expect(read(path)).not.toMatch(/\[(answer|file)\]/);
  }
  const [current, legacy] = read(skillPath("cobo-delivery")).split("cobo-delivery-v1");
  expect(current).not.toMatch(/\[answer\]|deliveryPath/);
  expect(legacy).toContain("`deliveryPath` without `outputDir`");
  expect(legacy).toContain("`[answer]` alone on the first line");
  expect(legacy).not.toContain("[file]");
});

test("a public build for the requester goes straight to a private attachment, not a decision", () => {
  expect(read("AGENTS.md")).toMatch(
    /`cobo-delivery`.*打包发我.*public source.*building locally.*privately.*`cobo artifact`.*without another confirmation/,
  );
  expect(read(skillPath("cobo-delivery"))).toMatch(
    /current outer `outputDir`.*never a path from `task` or an earlier turn/,
  );
  expect(read(skillPath("cobo-delivery"))).toMatch(
    /public upload.*external link.*private attachment/,
  );
  expect(read(skillPath("cobo-decision"))).toMatch(/no reasonable default.*lacks approval/);
});

test("requested works ship by card without changing private delivery or handoff rules", () => {
  const work = read(skillPath("cobo-work"));
  for (const path of [
    "AGENTS.md",
    ...["cobo-delivery", "cobo-team", "cobo-decision"].map(skillPath),
  ])
    expect(read(path)).toContain("`cobo-work`");
  expect(read("AGENTS.md")).toMatch(/`cobo work` without a confirmation card/);
  expect(work).toMatch(/returned `workId`.*Leave user-supplied links unchanged/);
  expect(work).toMatch(/private original.*`cobo artifact`/);
  expect(work).toMatch(/same slug.*[Oo]mit visibility on updates to preserve access/);
  expect(work).toMatch(/exit 0.*`messageId`.*`blockId`.*`workId`.*no duplicate.*`cobo report`/);
  expect(work).toContain("this turn's outer `outputDir`");
  expect(work).toContain("raw worktree");
});

test("work instructions restrict the viewer, never promise confidentiality of static assets", () => {
  const work = read(skillPath("cobo-work"));
  expect(read("AGENTS.md")).toMatch(
    /`cobo-work`.*audience and assets first.*only non-sensitive content.*`space`/,
  );
  expect(work).toMatch(/`--visibility space`.*by default/);
  expect(work).toMatch(/explicitly requests a public or shareable non-sensitive work/);
  expect(work).toMatch(/anyone with a direct asset URL can read/);
  expect(work).toMatch(
    /Never publish private or restricted.*identifiable personal content.*credentials.*even in `space`/,
  );
  expect(work).toMatch(/platform username.*never set or change/i);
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
