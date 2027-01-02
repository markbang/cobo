import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CreateBot, UpdateBot } from "../../protocol/src";

const home = mkdtempSync(join(tmpdir(), "cobo-path-"));
const workspace = mkdtempSync(join(home, "workspace-"));
const system = ".agents/SYSTEM.md";
const mod = join(home, "Mod's files");
const setup = join(mod, ".cohub/setup.sh");
const bin = join(home, ".local/bin");
const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home };
const calls: { action: string; deliveryKey: string; payload: object }[] = [];
const responses: Response[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const action = new URL(request.url).pathname.match(/^\/api\/internal\/cli\/([a-z-]+)$/)?.[1];
    if (
      !action ||
      request.method !== "POST" ||
      request.headers.get("content-type") !== "application/json" ||
      request.headers.get("authorization") !== "Bearer fixture"
    )
      return new Response(null, { status: 400 });
    const body = (await request.json()) as { deliveryKey: string; payload: object };
    calls.push({ action, ...body });
    return responses.shift() ?? Response.json({ received: action });
  },
});

afterAll(() => {
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
});

function runSetup(cwd: string, userHome: string, script = setup) {
  return Bun.spawnSync(["/bin/bash", script], { cwd, env: { ...env, HOME: userHome } });
}

function install(cwd = workspace) {
  const result = runSetup(cwd, home);
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
}

beforeAll(() => {
  cpSync(join(import.meta.dir, "../platform-mod"), mod, { recursive: true });
  writeFileSync(
    join(mod, "tools/origin.ts"),
    `export const origin = ${JSON.stringify(server.url.origin)};`,
  );
  chmodSync(setup, 0o444);
  chmodSync(join(mod, system), 0o444);
  chmodSync(join(mod, "tools/cli.ts"), 0o444);
  install();
});

async function cli(args: string[], stdin = "", extra: Record<string, string> = {}) {
  const child = Bun.spawn(["/bin/sh", "-c", 'exec cobo "$@"', "sh", ...args], {
    cwd: home,
    env: { ...env, COHUB_EXECUTION_TOKEN: "fixture", COBO_ORIGIN: "http://127.0.0.1:1", ...extra },
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out, err };
}

async function submit(
  args: string[],
  action: string,
  payload: object,
  stdin = "",
  hook?: Record<string, string>,
) {
  const count = calls.length;
  const result = await cli(args, stdin, hook);
  expect(result).toEqual({ code: 0, out: `${JSON.stringify({ received: action })}\n`, err: "" });
  expect(calls).toHaveLength(count + 1);
  expect(calls[count]).toEqual({
    action,
    payload,
    deliveryKey: hook?.COHUB_HOOK_EVENT_ID ?? expect.stringMatching(/^[a-f0-9-]{36}$/),
  });
}

test("read-only Mod installs an executable on PATH, survives repeat setup and supports offline help", async () => {
  const target = join(bin, "cobo");
  const before = statSync(target);
  install();
  expect(statSync(target).ino).toBe(before.ino);
  chmodSync(target, 0o644);
  install();
  const where = Bun.spawnSync(["/bin/sh", "-c", "command -v cobo"], { env });
  expect(where.stdout.toString().trim()).toBe(target);
  const offline = { COHUB_EXECUTION_TOKEN: "" };
  const result = await cli(["--help"], "", offline);
  expect(result.code).toBe(0);
  expect(result.err).toBe("");
  expect(result.out).toContain("callback_http_<status>");
  for (const command of [
    "say",
    "card",
    "work <slug>",
    "wake",
    "preferences set",
    "avatar set <slot> <path>",
    "avatar reset [slot]",
    "memory search <query> [--scope personal|shared|all] [--limit <1..50>]",
    "history search <query> [--bot <slug>|all] [--limit <1..20>] [--context <0..3>]",
    "loop create",
    "notification read",
    "worker steer",
  ])
    expect(result.out).toContain(`cobo ${command}`);
  expect((await cli(["memory", "--help"], "", offline)).out).toContain("cobo memory forget");
  const help = await cli(["bot", "create", "--help"], "", offline);
  expect(help.out).toContain("antiJobs");
  expect(help.out).not.toContain("bot update");
  expect((await cli(["say", "hello"], "", offline)).err).toContain("missing_execution_token");
});

test("both Bot help examples specify ownership, exclusions and a handoff destination", async () => {
  for (const operation of ["create", "update"]) {
    const { out } = await cli(["bot", operation, "--help"], "", { COHUB_EXECUTION_TOKEN: "" });
    const example = out.match(/cobo bot (?:create|update pm) '(\{.*\})'/)?.[1];
    const schema = operation === "create" ? CreateBot : UpdateBot;
    const profile = schema.parse(JSON.parse(example ?? "null"));
    expect(profile.role).toBeTruthy();
    expect(profile.instructions).toBeTruthy();
    expect(profile.antiJobs).toMatch(/Do not .+ to cos\./);
  }
});

test("setup installs exact workspace instructions, without rewriting them or an existing CLI", () => {
  const target = join(workspace, system);
  const expected = readFileSync(join(mod, system));
  expect(readFileSync(target)).toEqual(expected);
  expect(existsSync(join(home, system))).toBeFalse();
  const before = statSync(target);
  install();
  expect(statSync(target).ino).toBe(before.ino);
  expect(statSync(target).mtimeMs).toBe(before.mtimeMs);

  const cli = statSync(join(bin, "cobo"));
  const fresh = mkdtempSync(join(home, "cli-only-"));
  install(fresh);
  expect(readFileSync(join(fresh, system))).toEqual(expected);
  expect(statSync(join(bin, "cobo")).ino).toBe(cli.ino);
});

test("setup seeds shared conventions once, even when SYSTEM and the CLI are current", () => {
  const dir = mkdtempSync(join(home, "existing-"));
  mkdirSync(join(dir, ".agents"));
  cpSync(join(mod, system), join(dir, system));
  install(dir);
  const path = join(dir, "AGENTS.md");
  const guide = readFileSync(path, "utf8");
  expect(guide).toContain("# Shared team conventions");
  expect(guide).toContain("global preferences");
  expect(readFileSync(join(workspace, "AGENTS.md"), "utf8")).toBe(guide);
  expect(existsSync(join(dir, "SOUL.md"))).toBeFalse();
  const before = statSync(path);
  install(dir);
  expect(statSync(path).ino).toBe(before.ino);
  expect(statSync(path).mtimeMs).toBe(before.mtimeMs);
});

test("setup preserves user AGENTS.md entries without following links", () => {
  const other = join(home, "outside.md");
  const missing = join(home, "missing.md");
  writeFileSync(other, "outside");
  for (const kind of ["custom", "", "symlink", "dangling", "hardlink", "directory"]) {
    const dir = mkdtempSync(join(home, "guide-"));
    const path = join(dir, "AGENTS.md");
    if (kind === "symlink") symlinkSync(other, path);
    else if (kind === "dangling") symlinkSync(missing, path);
    else if (kind === "hardlink") linkSync(other, path);
    else if (kind === "directory") mkdirSync(path);
    else writeFileSync(path, kind);
    const before = lstatSync(path);
    install(dir);
    expect(lstatSync(path).ino).toBe(before.ino);
    expect(lstatSync(path).mtimeMs).toBe(before.mtimeMs);
    if (kind === "custom" || kind === "") expect(readFileSync(path, "utf8")).toBe(kind);
    expect(readFileSync(other, "utf8")).toBe("outside");
    expect(existsSync(missing)).toBeFalse();
  }
});

const oldBody = "旧版 Cobo\n";
const digest = createHash("sha256").update(oldBody).digest("hex");
const oldSystem = `<!-- Managed by Cobo: system-v1 sha256=${digest} -->\n${oldBody}`;

test("an intact older managed prompt upgrades atomically, preserving other workspace files", () => {
  const dir = mkdtempSync(join(home, "upgrade-"));
  mkdirSync(join(dir, ".agents"));
  const target = join(dir, system);
  const custom = join(dir, ".agents/APPEND_SYSTEM.md");
  writeFileSync(custom, "user instructions");
  writeFileSync(target, oldSystem);
  const before = statSync(target);
  install(dir);
  expect(statSync(target).ino).not.toBe(before.ino);
  expect(readFileSync(target)).toEqual(readFileSync(join(mod, system)));
  expect(readFileSync(custom, "utf8")).toBe("user instructions");
});

test("custom, empty, hand-edited or unrecognized instructions block setup before CLI installation", () => {
  for (const content of [
    "custom",
    "",
    oldSystem.trimEnd(),
    oldSystem + "edit",
    oldSystem.replace("v1", "v2"),
  ]) {
    const dir = mkdtempSync(join(home, "custom-"));
    const target = join(dir, system);
    mkdirSync(join(dir, ".agents"));
    writeFileSync(target, content);
    const result = runSetup(dir, dir);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain(`Move the existing ${target}`);
    expect(readFileSync(target, "utf8")).toBe(content);
    expect(existsSync(join(dir, "AGENTS.md"))).toBeFalse();
    expect(existsSync(join(dir, ".local/bin/cobo"))).toBeFalse();
  }
});

test("setup refuses linked and non-regular instruction paths even for managed content", () => {
  const outside = mkdtempSync(join(home, "outside-"));
  const other = join(outside, "SYSTEM.md");
  writeFileSync(other, oldSystem);
  for (const kind of ["linked-dir", "file", "directory", "symlink", "dangling", "hardlink"]) {
    const dir = mkdtempSync(join(home, "unsafe-"));
    const agents = join(dir, ".agents");
    const target = join(dir, system);
    if (kind === "linked-dir") symlinkSync(outside, agents);
    else if (kind === "file") writeFileSync(agents, "custom");
    else {
      mkdirSync(agents);
      if (kind === "directory") mkdirSync(target);
      if (kind === "symlink") symlinkSync(other, target);
      if (kind === "dangling") symlinkSync(join(outside, "missing"), target);
      if (kind === "hardlink") linkSync(other, target);
    }
    const path = kind === "linked-dir" || kind === "file" ? agents : target;
    const before = lstatSync(path);
    const result = runSetup(dir, home);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain(`Move the existing ${path}`);
    expect(lstatSync(path).ino).toBe(before.ino);
    expect(readFileSync(other, "utf8")).toBe(oldSystem);
  }
});

test("a damaged Mod checksum blocks both upgrades and CLI installation", () => {
  const dir = mkdtempSync(join(home, "broken-"));
  const broken = join(dir, "mod");
  cpSync(mod, broken, { recursive: true });
  chmodSync(join(broken, system), 0o644);
  writeFileSync(join(broken, system), oldSystem + "edited");
  mkdirSync(join(dir, ".agents"));
  writeFileSync(join(dir, system), oldSystem);
  const result = runSetup(dir, dir, join(broken, ".cohub/setup.sh"));
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain(join(broken, system));
  expect(readFileSync(join(dir, system), "utf8")).toBe(oldSystem);
  expect(existsSync(join(dir, ".local/bin/cobo"))).toBeFalse();
});

test("setup leaves unrelated commands and symlinks alone", () => {
  for (const linked of [false, true]) {
    const dir = mkdtempSync(join(home, "other-"));
    const target = join(dir, ".local/bin/cobo");
    mkdirSync(join(dir, ".local/bin"), { recursive: true });
    if (linked) symlinkSync(join(bin, "cobo"), target);
    else writeFileSync(target, "user command");
    const previous = readFileSync(target, "utf8");
    const result = runSetup(dir, dir);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("Move the existing");
    expect(readFileSync(target, "utf8")).toBe(previous);
    expect(existsSync(join(dir, "AGENTS.md"))).toBeFalse();
    expect(existsSync(join(dir, system))).toBeFalse();
  }
});

test("a quoted message and a stdin card use only the pinned route and return JSON receipts", async () => {
  const link =
    "https://example.org/builds/d235b989-34c1-4d8b-bf52-0feabcd78696?platform=android#v1";
  const message =
    "中文 ' `echo test` $HOME\n**Markdown** /workspace/.agents AGENTS.md `cobo say` `cohub spaces ls` Bearer example " +
    link;
  await submit(["say", message], "say", { text: message });
  const stdin = `${message}\n`;
  await submit(["say"], "say", { text: stdin }, stdin);
  expect(calls.at(-1)?.deliveryKey).not.toBe(calls.at(-2)?.deliveryKey);
  await submit(["say", "--", "--help"], "say", { text: "--help" });
  const spec = {
    version: 1,
    fallback: `[Ship?](${link}) Yes\n${message}`,
    component: { kind: "decision", title: "Ship?", options: [{ id: "yes", label: "Yes" }] },
  };
  await submit(["card", "-"], "card", { spec }, JSON.stringify(spec));
  await submit(["inbox"], "inbox", {});
  const path = "bots/pm/deliverables/ed27decf-47fa-40f1-bc68-500777777777/周报.csv";
  await submit(["artifact", path], "artifact", { path });
  await submit(["artifact", "list"], "artifact-list", {});
});

test("artifact help describes private delivery and package registration sends only the path", async () => {
  const help = await cli(["artifact", "--help"], "", { COHUB_EXECUTION_TOKEN: "" });
  expect(help.code).toBe(0);
  expect(help.out).toMatch(/private.*owner/i);
  expect(help.out).toContain("128 MiB");
  for (const suffix of [".apk", ".zip", ".tar.gz", ".dmg", ".exe", ".AppImage"])
    expect(help.out).toContain(suffix);
  const path = "bots/pm/deliverables/ed27decf-47fa-40f1-bc68-500777777777/试用包 1.2.3.APK";
  await submit(["artifact", path], "artifact", { path });
});

const avatarDir = `bots/pm/deliverables/${crypto.randomUUID()}`;
const avatarReceipt = { ok: true, botId: "pm" };
const avatarSuccess = { code: 0, out: `${JSON.stringify(avatarReceipt)}\n`, err: "" };

test("installed avatar commands send just the slot and private file bytes or reset scope", async () => {
  const help = await cli(["avatar", "--help"], "", { COHUB_EXECUTION_TOKEN: "" });
  expect(help.out).toContain("still|idle|thinking|working|waiting|error");
  expect(help.out).toContain("outputDir");
  expect(help.out).toContain("5 MiB");
  mkdirSync(join(home, avatarDir), { recursive: true });
  const bytes = Buffer.from([0xff, 0, 0xfe, 0x7f]);
  for (const [slot, suffix, mime] of [
    ["still", "png", "image/png"],
    ["idle", "apng", "image/apng"],
    ["working", "JPG", "image/jpeg"],
    ["waiting", "jpeg", "image/jpeg"],
    ["error", "webp", "image/webp"],
    ["thinking", "gif", "image/gif"],
    ["working", "webm", "video/webm"],
    ["idle", "mp4", "video/mp4"],
  ]) {
    const path = `${avatarDir}/头像 1.${suffix}`;
    writeFileSync(join(home, path), bytes);
    const count = calls.length;
    responses.push(Response.json(avatarReceipt));
    const input = slot === "still" ? `/workspace/${path}` : path;
    expect(await cli(["avatar", "set", slot, input])).toEqual(avatarSuccess);
    expect(calls.slice(count)).toEqual([
      {
        action: "avatar-set",
        payload: { slot, path, mime, data: bytes.toString("base64") },
        deliveryKey: expect.stringMatching(/^[a-f0-9-]{36}$/),
      },
    ]);
  }
  for (const args of [["thinking"], []]) {
    const count = calls.length;
    responses.push(Response.json(avatarReceipt));
    expect(await cli(["avatar", "reset", ...args])).toEqual(avatarSuccess);
    expect(calls.slice(count)).toEqual([
      {
        action: "avatar-reset",
        payload: args.length ? { slot: args[0] } : {},
        deliveryKey: expect.any(String),
      },
    ]);
  }
});

test("avatar upload is bounded at 5 MiB and retries the same captured bytes and delivery key", async () => {
  mkdirSync(join(home, avatarDir), { recursive: true });
  const path = `${avatarDir}/large.png`;
  const bytes = Buffer.alloc(5 * 1024 * 1024, 0xff);
  writeFileSync(join(home, path), bytes);
  const count = calls.length;
  responses.push(new Response(null, { status: 503 }), Response.json(avatarReceipt));
  expect(await cli(["avatar", "set", "still", path])).toEqual(avatarSuccess);
  expect(calls).toHaveLength(count + 2);
  expect(calls[count]).toEqual(calls[count + 1]);
  expect((calls[count].payload as { data: string }).data === bytes.toString("base64")).toBeTrue();
  calls.splice(count);
});

test("avatar rejects unsafe paths, links, special files, size violations and bot overrides before callback", async () => {
  const dir = join(home, avatarDir);
  mkdirSync(dir, { recursive: true });
  const path = `${avatarDir}/valid.png`;
  writeFileSync(join(home, path), "private");
  writeFileSync(join(dir, "empty.png"), "");
  writeFileSync(join(dir, "huge.png"), Buffer.alloc(5 * 1024 * 1024 + 1));
  writeFileSync(join(dir, "other.svg"), "private");
  writeFileSync(join(dir, ".hidden.png"), "private");
  writeFileSync(join(dir, "outside.png"), "private");
  linkSync(join(dir, "outside.png"), join(dir, "hard.png"));
  symlinkSync(join(home, path), join(dir, "link.png"));
  symlinkSync(join(home, "bots/pm"), join(home, "bots/other"));
  mkdirSync(join(dir, "folder.png"));
  writeFileSync(join(dir, "folder.png/nested.png"), "private");
  expect(Bun.spawnSync(["mkfifo", join(dir, "pipe.png")]).exitCode).toBe(0);
  const count = calls.length;
  for (const args of [
    ["reset", "pm"],
    ["reset", "still", "pm"],
    ["reset", "--bot", "pm"],
    ["set", "done", path],
    ["set", "idle", path, "pm"],
    ["set", "idle", path, "--bot", "pm"],
    ...[
      join(home, path),
      `./${path}`,
      path.replace("/pm/", "/other/"),
      path.replace("/pm/", "/pm/../pm/"),
      path.replace("/pm/", "/pm//"),
      ...[
        "empty",
        "huge",
        "hard",
        "link",
        "folder",
        "pipe",
        ".hidden",
        "folder.png/nested",
        "folder.png/../valid",
      ].map((base) => `${avatarDir}/${base}.png`),
      `${avatarDir}/other.svg`,
    ].map((file) => ["set", "idle", file]),
  ]) {
    const { code, out, err } = await cli(["avatar", ...args]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(JSON.parse(err).error).toBeTruthy();
    expect(err).not.toContain(avatarDir);
  }
  expect(calls).toHaveLength(count);
});

test("avatar rejects incomplete, mismatched or overbroad receipts without echoing the response", async () => {
  mkdirSync(join(home, avatarDir), { recursive: true });
  const path = `${avatarDir}/receipt.png`;
  writeFileSync(join(home, path), "private");
  for (const response of [
    Response.json({ detail: "private" }, { status: 403 }),
    Response.json({ ok: true }),
    Response.json({ botId: "pm" }),
    Response.json({ ok: true, botId: "cos" }),
    Response.json({ ...avatarReceipt, data: "private" }),
  ]) {
    responses.push(response);
    const { code, out, err } = await cli(["avatar", "set", "still", path]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(JSON.parse(err)).toEqual({
      error: response.ok ? "invalid_avatar_receipt" : "callback_http_403",
      help: "cobo --help",
    });
  }
});

const workReceipt = {
  messageId: "m1",
  blockId: "b1",
  workId: "11d83714-5d24-4d54-a809-36cbe11b1dd4",
};

test("work publishes a single target through the pinned callback; updates omit visibility", async () => {
  const help = await cli(["work", "--help"], "", { COHUB_EXECUTION_TOKEN: "" });
  expect(help.code).toBe(0);
  expect(help.out).toContain("--visibility public|space");
  expect(help.out).toMatch(/New: choose --visibility space.*--visibility public only for explicit/);
  expect(help.out).toMatch(/Update:.*omit visibility to keep access/);
  expect(help.out).toMatch(/anyone with a direct static asset URL.*Never publish private/);
  expect(help.out).toContain("cobo artifact");
  expect(help.out).toContain("outputDir");
  const dir = "bots/pm/deliverables/ed27decf-47fa-40f1-bc68-500777777777";
  const slug = "demo_1";
  const title = "试用工具 · Demo";
  const subtitle = "Change the count";
  for (const { args, payload } of [
    {
      args: ["--file", `${dir}/计数 器.html`],
      payload: { targetType: "file", targetRef: `${dir}/计数 器.html` },
    },
    {
      args: [
        "--dir",
        `${dir}/site`,
        "--visibility",
        "space",
        "--hide-header",
        "--subtitle",
        subtitle,
      ],
      payload: {
        targetType: "directory",
        targetRef: `${dir}/site`,
        visibility: "space",
        hideHeader: true,
        subtitle,
      },
    },
    {
      args: ["--port", "3000", "--visibility", "public"],
      payload: { targetType: "port", targetRef: "3000", visibility: "public" },
    },
    { args: ["--port", "5173"], payload: { targetType: "port", targetRef: "5173" } },
  ]) {
    const count = calls.length;
    responses.push(Response.json(workReceipt));
    const result = await cli(["work", slug, ...args, "--title", title]);
    expect(result).toEqual({ code: 0, out: `${JSON.stringify(workReceipt)}\n`, err: "" });
    expect(calls.slice(count)).toEqual([
      { action: "work", payload: { slug, title, ...payload }, deliveryKey: expect.any(String) },
    ]);
  }
});

test("work rejects ambiguous targets, bad options and unsafe paths before sending", async () => {
  const count = calls.length;
  const args = ["demo", "--title", "Demo"];
  for (const input of [
    args,
    ["demo", "--file", "app.html"],
    ["Bad-Slug", "--title", "Demo", "--port", "5173"],
    [...args, "--port", "8080"],
    [...args, "--file", "app.html", "--dir", "site"],
    [...args, "--file", "app.html", "--file", "app.html"],
    [...args, "--dir", "."],
    [...args, "--file", "/workspace/app.html"],
    [...args, "--file", "site/../config"],
    [...args, "--port", "3000", "--visibility", "private"],
    [...args, "--port", "3000", "--hide-header=false"],
    [...args, "--port", "3000", "--hide-header", "--hide-header"],
    [...args, "--port", "3000", "--url", "other"],
  ]) {
    const result = await cli(["work", ...input]);
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(JSON.parse(result.err).error).toBeTruthy();
  }
  expect(calls).toHaveLength(count);
});

test("work reuses one delivery key on retry and requires the full card receipt", async () => {
  const args = ["work", "demo", "--port", "3000", "--title", "Demo"];
  const count = calls.length;
  responses.push(new Response(null, { status: 503 }), Response.json(workReceipt));
  expect((await cli(args)).code).toBe(0);
  expect(calls).toHaveLength(count + 2);
  expect(calls[count]).toEqual(calls[count + 1]);
  for (const patch of [
    { messageId: "" },
    { blockId: null },
    { workId: undefined },
    { workId: "../elsewhere" },
  ]) {
    responses.push(Response.json({ ...workReceipt, ...patch }));
    const result = await cli(args);
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain("invalid_work_receipt");
  }
});

test("explicit stdin text preserves indentation and trailing line breaks", async () => {
  const text = "    第一行\r\n\t第二行  \r\n\r\n";
  await submit(["say", "-"], "say", { text }, text);
  await submit(
    ["memory", "remember"],
    "memory",
    { action: "remember", scope: "personal", text },
    text,
  );
  await submit(
    ["memory", "edit", "abc", "-"],
    "memory",
    { action: "edit", id: "abc", scope: "personal", text },
    text,
  );
});

test("workbench JSON and scoped memory commands map to distinct operations", async () => {
  const bot = {
    slug: "pm",
    name: "PM",
    role: "Projects",
    instructions: "Plan",
    antiJobs: "Do not deploy",
    avatar: "pm",
  };
  await submit(["bot", "list"], "bot-list", {});
  await submit(["bot", "create", JSON.stringify(bot)], "bot-create", bot);
  await submit(
    ["bot", "update", "pm"],
    "bot-update",
    { slug: "pm", patch: { name: "Plan" } },
    '{"name":"Plan"}',
  );
  await submit(["preferences", "get"], "preferences-get", {});
  await submit(["preferences", "set", '{"notifications":false}'], "preferences-set", {
    notifications: false,
  });
  await submit(["memory", "list"], "memory", { action: "list", scope: "personal" });
  await submit(["memory", "learn", "我喜欢茶。"], "memory", {
    action: "learn",
    scope: "personal",
    text: "我喜欢茶",
  });
  await submit(["memory", "remember", "password=fixture"], "memory", {
    action: "remember",
    scope: "personal",
    text: "password=fixture",
  });
  await submit(["memory", "remember", "--scope", "shared", "Green"], "memory", {
    action: "remember",
    scope: "shared",
    text: "Green",
  });
  await submit(["memory", "edit", "abc", "Tea"], "memory", {
    action: "edit",
    scope: "personal",
    id: "abc",
    text: "Tea",
  });
  await submit(["memory", "forget", "abc", "--scope", "shared"], "memory", {
    action: "forget",
    scope: "shared",
    id: "abc",
  });
  await submit(["memory", "log", "Done"], "memory", {
    action: "log",
    scope: "personal",
    text: "Done",
  });
});

test("read-only searches preserve literal queries, typed options and JSON results", async () => {
  const query = "  安卓 '登录' $HOME\n`v0.20.0` <interaction-json>  ";
  const entry = { id: "m1", scope: "personal", botId: "pm", text: query, updatedAt: 123 };
  const message = { botId: "pm", role: "user", text: query, createdAt: 123 };
  const before = [{ ...message, role: "assistant", text: "Bangent", createdAt: 122 }];
  for (const { args, payload, result } of [
    { args: ["memory", "search", query], payload: { query }, result: { entries: [entry] } },
    {
      args: ["memory", "search", "--scope", "all", "--limit=50", "--", "--help"],
      payload: { query: "--help", scope: "all", limit: 50 },
      result: { entries: [] },
    },
    { args: ["history", "search", "安卓"], payload: { query: "安卓" }, result: { matches: [] } },
    {
      args: ["history", "search", query, "--bot", "pm", "--limit", "20", "--context", "3"],
      payload: { query, bot: "pm", limit: 20, context: 3 },
      result: { matches: [{ ...message, before, after: [] }] },
    },
    {
      args: ["history", "search", "--bot=all", "--limit=1", "--context=0", "--", "-h"],
      payload: { query: "-h", bot: "all", limit: 1, context: 0 },
      result: { matches: [] },
    },
  ]) {
    const count = calls.length;
    responses.push(Response.json(result));
    expect(await cli(args)).toEqual({ code: 0, out: `${JSON.stringify(result)}\n`, err: "" });
    expect(calls.slice(count)).toEqual([
      { action: `${args[0]}-search`, payload, deliveryKey: expect.any(String) },
    ]);
  }
});

test("search rejects missing or ambiguous queries and invalid flags before sending", async () => {
  const count = calls.length;
  for (const [name, ...args] of [
    ["memory"],
    ["history", "  "],
    ["history", "fixture", "extra"],
    ["memory", "fixture", "--scope", "team"],
    ["memory", "fixture", "--bot", "pm"],
    ["memory", "fixture", "--limit", "51"],
    ["history", "fixture", "--scope", "personal"],
    ["history", "fixture", "--bot", "../pm"],
    ["history", "fixture", "--limit", "0"],
    ["history", "fixture", "--limit", "21"],
    ["history", "fixture", "--limit", "1e1"],
    ["history", "fixture", "--context", "1.5"],
    ["history", "fixture", "--context", "4"],
    ["history", "fixture", "--context=0", "--context=1"],
  ]) {
    const { code, out, err } = await cli([name, "search", ...args]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(JSON.parse(err).error).toBeTruthy();
    expect(err).not.toContain("fixture");
  }
  expect(calls).toHaveLength(count);
});

test("search never prints an error body or mistakes a write receipt for search results", async () => {
  const count = calls.length;
  responses.push(
    Response.json({ detail: "fixture" }, { status: 403 }),
    Response.json({ ok: true }),
    Response.json({ entries: "fixture" }),
  );
  for (const [name, error] of [
    ["history", "callback_http_403"],
    ["history", "invalid_callback_response"],
    ["memory", "invalid_callback_response"],
  ]) {
    const { code, out, err } = await cli([name, "search", "fixture"]);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(JSON.parse(err)).toEqual({ error, help: "cobo --help" });
  }
  expect(calls).toHaveLength(count + 3);
});

test("team delegation and private worker controls carry only product identifiers", async () => {
  await submit(["tell", "pm", "Plan", "--context", "Today"], "tell", {
    toBotId: "pm",
    goal: "Plan",
    context: "Today",
  });
  await submit(["steer", "h1", "Stop"], "steer", { handoffId: "h1", text: "Stop" });
  await submit(["report", "h1", "Done", "--artifact", "a1", "--artifact", "a2"], "report", {
    handoffId: "h1",
    report: "Done",
    artifactIds: ["a1", "a2"],
  });
  await submit(
    [
      "spawn",
      "--model",
      "gpt-6.3-astra",
      "--provider",
      "test",
      "--thinking-level",
      "high",
      "--context-window",
      "400000",
    ],
    "spawn",
    {
      task: "Review",
      model: "gpt-6.3-astra",
      provider: "test",
      thinkingLevel: "high",
      contextWindow: 400000,
    },
    "Review",
  );
  await submit(["worker", "list"], "worker-list", {});
  await submit(["worker", "get", "w1"], "worker-get", { workerId: "w1" });
  await submit(["worker", "steer", "w1", "Stop"], "worker-steer", { workerId: "w1", text: "Stop" });
  await submit(["wake", "Done"], "wake", { report: "Done" });
});

test("automation commands send typed switches and normalized platform events with stable event keys", async () => {
  const loop = { title: "Updates", trigger: { kind: "change", source: "memory" } };
  await submit(["loop", "list"], "loop-list", {});
  await submit(["loop", "create", JSON.stringify(loop)], "loop-create", loop);
  await submit(["loop", "enable", "l1"], "loop-update", { id: "l1", enabled: true });
  await submit(["loop", "disable", "l1"], "loop-update", { id: "l1", enabled: false });
  await submit(["loop", "run", "l1"], "loop-run", { id: "l1" });
  await submit(["loop", "webhook", "l1"], "loop-webhook", { id: "l1" });
  await submit(["notify", "OK", "--delivery", "silent", "--collapse-key", "key"], "notify", {
    title: "OK",
    delivery: "silent",
    collapseKey: "key",
  });
  await submit(["notification", "list"], "notification-list", {});
  await submit(["notification", "read", "n1"], "notification-read", { id: "n1" });
  const event = { eventId: "event1", eventType: "space.fs.changed", hookPath: "trigger.yml" };
  await submit(
    ["hook", "fs"],
    "hook-fs",
    { ...event, paths: ["a", "b"], kinds: ["write"], changeCount: 2 },
    "",
    {
      COHUB_HOOK_EVENT_ID: event.eventId,
      COHUB_HOOK_EVENT_TYPE: event.eventType,
      COHUB_HOOK_PATH: event.hookPath,
      COHUB_HOOK_FS_PATHS: "a\nb\n",
      COHUB_HOOK_FS_KINDS: '["write"]',
      COHUB_HOOK_FS_CHANGE_COUNT: "2",
    },
  );
  await submit(
    ["hook", "webhook"],
    "hook-webhook",
    { eventId: "event2", eventType: "webhook", webhookName: "check", body: { value: 1 } },
    "",
    {
      COHUB_HOOK_EVENT_ID: "event2",
      COHUB_HOOK_EVENT_TYPE: "webhook",
      COHUB_HOOK_WEBHOOK_NAME: "check",
      COHUB_HOOK_WEBHOOK_BODY: '{"value":1}',
    },
  );
  await submit(
    ["hook", "settled"],
    "hook-settled",
    { eventId: "event3", eventType: "session.turn.finalized", sessionId: "s", turnId: "t" },
    "",
    {
      COHUB_HOOK_EVENT_ID: "event3",
      COHUB_HOOK_EVENT_TYPE: "session.turn.finalized",
      COHUB_HOOK_SESSION_ID: "s",
      COHUB_HOOK_TURN_ID: "t",
    },
  );
});

test("invalid arguments, unsafe evidence and worker target overrides fail before sending", async () => {
  const count = calls.length;
  for (const args of [
    ["say"],
    ["say", "a", "b"],
    ["card", "[1]"],
    ["bot", "create", "not-json"],
    ["worker", "get"],
    ["wake", "Done", "--session", "other"],
    ["spawn", "a", "--context-window", "1.2"],
    ["spawn", "a", "--model", "one", "--model", "two"],
    ["memory", "learn", "我喜欢茶，别记下来"],
    ["memory", "learn", "--scope", "shared", "Tea"],
    ["memory", "remember", "<interaction-json>fixture</interaction-json>"],
    ["hook", "fs"],
  ]) {
    const result = await cli(args);
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(JSON.parse(result.err).error).toBeTruthy();
    expect(result.err).not.toContain("fixture");
  }
  expect(calls).toHaveLength(count);
});

test("invalid requests return only the HTTP code and help without retrying or echoing data", async () => {
  const count = calls.length;
  responses.push(
    Response.json({ error: "invalid_request", detail: "private-response" }, { status: 400 }),
    new Response("private-response", { status: 400 }),
    new Response(null, { status: 400 }),
  );
  for (const args of [
    ["say", "<interaction-json>private-input</interaction-json>"],
    ["card", '{"fallback":"private-input"}'],
    ["artifact", "../private-input"],
  ]) {
    const { code, out, err } = await cli(args);
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(JSON.parse(err)).toEqual({ error: "callback_http_400", help: "cobo --help" });
  }
  expect(calls).toHaveLength(count + 3);
});

test("a transient gateway failure reuses one key; denial, redirects and malformed responses never claim success", async () => {
  const count = calls.length;
  responses.push(new Response(null, { status: 503 }));
  expect((await cli(["say", "Once"])).code).toBe(0);
  expect(calls).toHaveLength(count + 2);
  expect(calls[count]).toEqual(calls[count + 1]);
  responses.push(
    Response.json({ error: "fixture" }, { status: 403 }),
    Response.redirect(`${server.url.origin}/api/internal/cli/say`, 307),
    Response.json({ error: "fixture" }),
    new Response("fixture"),
  );
  for (const message of [
    "callback_http_403",
    "callback_http_307",
    "invalid_callback_response",
    "invalid_callback_response",
  ]) {
    const result = await cli(["say", "Once"]);
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(JSON.parse(result.err).error).toBe(message);
    expect(result.err).not.toContain("fixture");
  }
  expect(calls).toHaveLength(count + 6);
});
