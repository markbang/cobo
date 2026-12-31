import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  changeMemory,
  emptyMemory,
  maxMemoryBytes,
  parseState,
  safeMemoryText,
} from "../platform-mod/tools/memory-state.ts";

test("one policy round trips, merges equivalent facts and only explicitly restores forgotten text", () => {
  const start = emptyMemory();
  const op = { action: "remember", id: "drink", text: "Drink ＴＥＡ" } as const;
  const first = changeMemory(start, op);
  expect(start).toEqual(emptyMemory());
  expect(parseState(JSON.stringify(first))).toEqual(first);
  expect(changeMemory(first, { action: "remember", text: "  drink \n tea " })).toBe(first);
  const logged = changeMemory(first, { action: "log", text: "Drink tea" });
  const edited = changeMemory(logged, { action: "edit", id: "drink", text: "Drink water" });
  expect(edited.forgotten).toEqual([createHash("sha256").update("drink tea").digest("hex")]);
  expect(edited.log).toEqual([]);
  expect(changeMemory(edited, { action: "edit", id: "drink", text: "drink tea" })).toBe(edited);
  const forgot = changeMemory(edited, { action: "forget", id: "drink" });
  expect(forgot.entries).toEqual([]);
  expect(JSON.stringify(forgot)).not.toContain("Drink");
  expect(changeMemory(forgot, op)).toBe(forgot);
  expect(changeMemory(forgot, { action: "log", text: "Drink tea" }, true)).toBe(forgot);
  const restored = changeMemory(forgot, op, true);
  expect(restored.entries).toMatchObject([{ id: "drink", text: op.text }]);
  expect(restored.forgotten).toHaveLength(1);
});

test("malformed, oversized and conflicting state or operations fail closed", () => {
  const state = changeMemory(emptyMemory(), { action: "remember", id: "pm", text: "weekly" });
  for (const invalid of [
    "null",
    "{",
    " ".repeat(maxMemoryBytes + 1),
    JSON.stringify({ ...state, version: 2 }),
    JSON.stringify({ ...state, raw: "hidden" }),
    JSON.stringify({ ...state, forgotten: ["weekly"] }),
    JSON.stringify({ ...state, entries: [...state.entries, ...state.entries] }),
    JSON.stringify({ ...state, log: [{ text: "weekly", updatedAt: -1 }] }),
  ])
    expect(() => parseState(invalid)).toThrow();
  for (const action of ["edit", "forget"] as const) {
    expect(() => changeMemory(state, { action })).toThrow();
    expect(() => changeMemory(state, { action, id: "unknown" })).toThrow();
  }
  expect(() => changeMemory(state, { action: "remember", id: "pm", text: "daily" })).toThrow();
  expect(() => changeMemory(state, { action: "remember", text: "字".repeat(8193) })).toThrow();
  expect(() => changeMemory(state, { action: "log", text: "字".repeat(321) })).toThrow();
  expect(() => changeMemory(state, { action: "log", text: "one\ntwo" })).toThrow();
  let full = emptyMemory();
  for (let i = 0; i < 10; i++)
    full = changeMemory(full, { action: "remember", text: `${i}${"字".repeat(8191)}` });
  expect(() => changeMemory(full, { action: "remember", text: "文".repeat(8192) })).toThrow(
    "memory_full",
  );
  let history = emptyMemory();
  for (let i = 0; i < 81; i++)
    history = changeMemory(history, { action: "log", text: `Done ${i}` });
  expect(history.log).toHaveLength(80);
  expect(history.log[0].text).toBe("Done 1");
});

test("credential-like content is rejected on all writes and on read, without echo", () => {
  const state = changeMemory(emptyMemory(), { action: "remember", id: "keep", text: "brief" });
  for (const text of [
    "密码是 abc",
    "My password: abc",
    "ＣＯＨＵＢ＿ＥＸＥＣＵＴＩＯＮ＿ＴＯＫＥＮ=abc",
    "API key abc",
    "Bearer abc",
    "PIN: 1234",
    "OTP: 123456",
    "Cookie: session=fixture",
    "4111 1111 1111 1111",
    "４１１１-１１１１-１１１１-１１１１",
    "sk-example1234",
    "ghp_example1234",
    "https://name:dummy@example.com",
    "-----BEGIN PRIVATE KEY-----",
  ]) {
    expect(safeMemoryText(text)).toBeFalse();
    for (const action of ["remember", "edit", "log"] as const) {
      expect(() =>
        changeMemory(state, { action, text, id: action === "edit" ? "keep" : undefined }, true),
      ).toThrow("unsafe_memory_text");
    }
    expect(() => parseState(JSON.stringify(state).replace("brief", text))).toThrow(
      "invalid_memory_entry",
    );
  }
});

const temp = mkdtempSync(join(tmpdir(), "cobo-memory-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));
const workspace = () => mkdtempSync(join(temp, "user-"));
const mod = join(import.meta.dir, "../platform-mod");
const tool = join(mod, "tools/cobo.ts");
const turn = { bot: "pm", outputDir: "bots/pm/deliverables/ed27decf-47fa-40f1-bc68-500777777777" };
const own = "bots/pm/memory/cobo.json";
const remember = { ...turn, scope: "personal", action: "remember", text: "周报先写结论。" };
const read = (dir: string, path = own) => readFileSync(join(dir, path), "utf8");

async function cli(cwd: string, command: string, data: unknown, success = true) {
  const child = Bun.spawn(["node", tool, command], {
    cwd,
    env: { PATH: process.env.PATH },
    stdin: new Blob([JSON.stringify(data)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(success ? err : out).toBe("");
  expect(code).toBe(success ? 0 : 1);
  const reply = JSON.parse(success ? out : err);
  expect(reply.ok).toBe(success);
  return reply;
}

test("the documented Node commands list, log and verify without creating a deliverable", async () => {
  const root = workspace();
  const example = async (skill: string, cmd: string) => {
    const source = read(mod, `.agents/skills/cobo-${skill}/SKILL.md`);
    const body = source
      .split(`node /mods/cobo/tools/cobo.ts ${cmd} <<'JSON'\n`)[1]
      .split("\nJSON")[0];
    return cli(root, cmd, JSON.parse(body));
  };
  expect(await example("memory", "memory")).toEqual({ ok: true, entries: [] });
  expect(readdirSync(root)).toEqual([]);
  expect(await example("memory", "log")).toEqual({ ok: true, changed: true });
  const state = parseState(read(root));
  expect(state.log).toHaveLength(1);
  expect(state.entries).toEqual([]);
  expect(existsSync(join(root, turn.outputDir))).toBeFalse();
  mkdirSync(join(root, turn.outputDir), { recursive: true });
  writeFileSync(join(root, turn.outputDir, "验收清单.md"), "# Test");
  expect(await example("delivery", "check")).toEqual({ ok: true, bytes: 6 });
});

test("Node memory receipts follow verified scope-local writes, edits and forgetting", async () => {
  const root = workspace();
  const list = { ...turn, scope: "personal", action: "list" };
  expect(await cli(root, "memory", remember)).toEqual({ ok: true, changed: true });
  expect(statSync(join(root, own)).mode & 0o777).toBe(0o600);
  expect(await cli(root, "memory", remember)).toEqual({ ok: true, changed: false });
  const { id } = (await cli(root, "memory", list)).entries[0];
  const shared = { ...remember, scope: "shared", text: "本周发布。" };
  await cli(root, "memory", shared);
  await cli(root, "memory", { ...list, action: "edit", id, text: "先列风险。" });
  expect(parseState(read(root)).entries[0].text).toBe("先列风险。");
  await cli(root, "memory", { ...list, action: "forget", id });
  expect(parseState(read(root)).forgotten).toHaveLength(2);
  expect(await cli(root, "memory", list)).toEqual({ ok: true, entries: [] });
  expect(parseState(read(root, "memory/cobo.json")).entries[0].text).toBe(shared.text);
  expect(existsSync(join(root, turn.outputDir))).toBeFalse();
});

test("concurrent local log and memory writers share one lock and leave only final files", async () => {
  const root = workspace();
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      i % 2
        ? cli(root, "log", { ...turn, text: `Done ${i}` })
        : cli(root, "memory", { ...remember, text: `Item ${i}` }),
    ),
  );
  const state = parseState(read(root));
  expect(state.log).toHaveLength(5);
  expect(state.entries).toHaveLength(5);
  expect(readdirSync(join(root, "bots/pm/memory")).sort()).toEqual([
    "cobo.json",
    "cobo.json.flock",
  ]);
});

test("no arbitrary scopes, free-form paths, credential receipts or silent repairs", async () => {
  const root = workspace();
  for (const changes of [
    { bot: "cos" },
    { scope: "cos" },
    { path: own },
    { outputDir: "../bots/pm" },
    { action: "log" },
  ]) {
    await cli(root, "memory", { ...remember, ...changes }, false);
  }
  expect(readdirSync(root)).toEqual([]);
  const text = "password=fixture";
  for (const cmd of ["memory", "log"]) {
    const error = await cli(root, cmd, { ...(cmd === "memory" ? remember : turn), text }, false);
    expect(error).toEqual({ ok: false, error: "unsafe_memory_text" });
  }
  expect(existsSync(join(root, own))).toBeFalse();
  writeFileSync(join(root, own), "{broken");
  expect((await cli(root, "memory", remember, false)).error).toBe("invalid_memory");
  expect(read(root)).toBe("{broken");
});

test("directory, lock, content symlinks and hardlinks cannot redirect memory I/O", async () => {
  const other = workspace();
  const original = JSON.stringify(emptyMemory());
  writeFileSync(join(other, "cobo.json"), original);
  for (const kind of ["dir", "lock", "file", "hard"]) {
    const root = workspace();
    mkdirSync(join(root, "bots/pm"), { recursive: true });
    if (kind === "dir") symlinkSync(other, join(root, "bots/pm/memory"));
    else {
      mkdirSync(join(root, "bots/pm/memory"));
      const path = join(root, own);
      if (kind === "hard") linkSync(join(other, "cobo.json"), path);
      else symlinkSync(join(other, "cobo.json"), kind === "lock" ? `${path}.flock` : path);
    }
    await cli(root, "memory", remember, false);
    expect(read(other, "cobo.json")).toBe(original);
  }
  expect(readdirSync(other)).toEqual(["cobo.json"]);
});

test("check accepts only one complete, regular, in-turn UTF-8 file", async () => {
  for (const [name, content] of [
    ["data.json", "{"],
    ["index.html", "<script>"],
    ["../out.txt", "outside"],
    ["bad.pdf", "test"],
    ["empty.md", " "],
    ["big.csv", "a".repeat(2 * 1024 * 1024 + 1)],
    ["bad.txt", Buffer.from([255])],
  ] as const) {
    const root = workspace();
    mkdirSync(join(root, turn.outputDir), { recursive: true });
    writeFileSync(join(root, turn.outputDir, name), content);
    await cli(root, "check", { ...turn, name }, false);
  }
  const root = workspace();
  const dir = join(root, turn.outputDir);
  mkdirSync(dir, { recursive: true });
  symlinkSync(tool, join(dir, "link.txt"));
  await cli(root, "check", { ...turn, name: "link.txt" }, false);
  writeFileSync(join(dir, "good.txt"), "done");
  await cli(root, "check", { ...turn, name: "good.txt" }, false);
});
