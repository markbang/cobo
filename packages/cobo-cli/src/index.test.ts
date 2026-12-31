import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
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

const temp = mkdtempSync(join(tmpdir(), "cobo-cli-"));
const mount = join(temp, "mods/cobo");
const root = join(temp, "workspace");
const upgrade = join(temp, "next/mods/cobo");
const nextOrigin = "https://cobo.example";
const memorySkill = ".agents/skills/cobo-memory/SKILL.md";
const deliverySkill = ".agents/skills/cobo-delivery/SKILL.md";
const teamSkill = ".agents/skills/cobo-team/SKILL.md";
const calls: { path: string; method: string; authorization: string | null; body: unknown }[] = [];
const token = "fixture-grant";
const bots = [
  { slug: "cos", name: "CoS", role: "Priorities", antiJobs: "No specs" },
  { slug: "pm", name: "PM", role: "规划", antiJobs: "不做日程管理" },
];
function reply(req: Request) {
  const auth = req.headers.get("authorization");
  const memory = auth === `Bearer ${token}-memory`;
  const botId = auth === `Bearer ${token}-pm` || memory ? "pm" : "cos";
  if (new URL(req.url).pathname.endsWith("/bot-scope")) return Response.json({ ok: true, botId });
  if (memory) return new Response(null, { status: 403 });
  switch (new URL(req.url).pathname.split("/").at(-1)) {
    case "bot-list":
      return Response.json({ ok: true, botId, bots });
    case "bot-tell":
      return Response.json({ ok: true, handoffId: "assignment-1" });
    case "artifact":
      if (botId === "pm") return Response.json({ ok: true, artifactId: "file-1" });
  }
  return Response.json({ ok: true });
}
let respond = reply;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    calls.push({
      path: new URL(req.url).pathname,
      method: req.method,
      authorization: req.headers.get("authorization"),
      body: await req.json(),
    });
    return respond(req);
  },
});
const origin = server.url.origin;
const env = { PATH: process.env.PATH, WORKSPACE_DIR: root, COBO_ORIGIN: origin };

beforeAll(() => {
  mkdirSync(root);
  for (const source of [mount, upgrade]) {
    const build = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "../build-mod.ts"), source],
      {
        env: { ...env, COBO_ORIGIN: source === mount ? origin : nextOrigin },
      },
    );
    expect(build.stderr.toString()).toBe("");
    expect(build.exitCode).toBe(0);
    if (source === upgrade) {
      for (const file of ["AGENTS.md", memorySkill, deliverySkill, teamSkill]) {
        writeFileSync(join(source, file), "\nNew release.\n", { flag: "a" });
      }
    }
    for (const file of [".", ...readdirSync(source, { recursive: true, encoding: "utf8" })]) {
      const path = join(source, file);
      chmodSync(path, statSync(path).mode & 0o555);
    }
  }
});

afterAll(() => {
  server.stop(true);
  for (const source of [mount, upgrade]) {
    for (const file of [".", ...readdirSync(source, { recursive: true, encoding: "utf8" })]) {
      const path = join(source, file);
      if (statSync(path).isDirectory()) chmodSync(path, 0o755);
    }
  }
  rmSync(temp, { recursive: true, force: true });
});

async function invoke(
  command: string,
  input: unknown = "",
  extra: Record<string, string> = {},
  success = true,
  source = mount,
) {
  const cmd =
    command === "setup"
      ? [join(source, ".cohub/setup.sh")]
      : [join(source, "bin/cobo"), ...command.split(" ")];
  const proc = Bun.spawn(cmd, {
    cwd: temp,
    env: { ...env, ...extra },
    stdin: new Blob([typeof input === "string" ? input : JSON.stringify(input)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(err).toBe("");
  expect(out).toMatch(/^[^\n]+\n$/);
  expect(out).not.toContain(token);
  const result = JSON.parse(out);
  expect(result.ok).toBe(success);
  expect(status).toBe(success ? 0 : 1);
  return result;
}

test("read-only Mod setup runs the packaged executable and writes a fresh, credential-free probe", async () => {
  const start = Date.now();
  const path = join(root, ".cohub/cobo/probe.json");
  await invoke("setup", "", { COHUB_EXECUTION_TOKEN: token });
  const record = JSON.parse(readFileSync(path, "utf8"));
  expect(record).toEqual({ ok: true, version: 1, origin, checkedAt: expect.any(Number) });
  expect(record.checkedAt).toBeGreaterThanOrEqual(start);
  const nodeOnly = join(temp, "node-only");
  mkdirSync(nodeOnly);
  symlinkSync(Bun.which("node")!, join(nodeOnly, "node"));
  expect((await invoke("probe", "", { PATH: nodeOnly }, false)).error).toBe("flock_failed");
});

test("setup installs and upgrades an offline workspace CLI and Mod docs without owning user files", async () => {
  const dir = mkdtempSync(join(temp, "install-"));
  const local = { WORKSPACE_DIR: dir };
  const managed = join(dir, ".cohub/cobo");
  mkdirSync(join(dir, ".agents/skills/cobo-memory"), { recursive: true });
  for (const name of ["AGENTS.md", memorySkill]) writeFileSync(join(dir, name), "personal");
  await Promise.all([invoke("setup", "", local), invoke("setup", "", local)]);
  const files = [
    "bin/cobo",
    "lib/cobo.mjs",
    "package.json",
    "AGENTS.md",
    memorySkill,
    deliverySkill,
    teamSkill,
  ];
  const times = () => files.map((file) => statSync(join(managed, file)).mtimeMs);
  const initial = times();
  await invoke("setup", "", local);
  expect(times()).toEqual(initial);
  expect(JSON.parse(readFileSync(join(managed, "package.json"), "utf8")).name).toBe("@cobo/cli");
  await invoke("memory upsert", { id: "test", text: "Offline" }, local, true, managed);
  expect(readFileSync(join(dir, "memory/entries.json"), "utf8")).toContain("Offline");

  const manifest = join(managed, "install.json");
  const old = JSON.parse(readFileSync(manifest, "utf8"));
  delete old.hashes[teamSkill];
  writeFileSync(manifest, JSON.stringify(old));
  rmSync(join(managed, teamSkill));
  const next = { ...local, COBO_ORIGIN: nextOrigin };
  await invoke("setup", "", next, true, upgrade);
  expect(readFileSync(join(managed, "AGENTS.md"), "utf8")).toContain(`/mods/cobo/${teamSkill}`);
  expect(JSON.parse(readFileSync(manifest, "utf8")).hashes[teamSkill]).toBe(
    createHash("sha256")
      .update(readFileSync(join(managed, teamSkill)))
      .digest("hex"),
  );
  for (const file of files) {
    expect(readFileSync(join(managed, file), "utf8")).toBe(
      readFileSync(join(upgrade, file), "utf8"),
    );
  }
  for (const name of ["AGENTS.md", memorySkill])
    expect(readFileSync(join(dir, name), "utf8")).toBe("personal");
  expect((await invoke("probe", "", local, false, managed)).error).toBe("cobo_origin_mismatch");
  await invoke("probe", "", next, true, managed);
  expect(JSON.parse(readFileSync(join(managed, "probe.json"), "utf8")).origin).toBe(nextOrigin);
  expect(existsSync(join(managed, "hook-probe.json"))).toBeFalse();
});

test("setup rejects unowned targets, hand-edits and symlinks before replacing any release files", async () => {
  const dir = mkdtempSync(join(temp, "conflict-"));
  const local = { WORKSPACE_DIR: dir };
  const managed = join(dir, ".cohub/cobo");
  mkdirSync(managed, { recursive: true });
  const doc = join(managed, "AGENTS.md");
  writeFileSync(doc, "mine");
  expect((await invoke("setup", "", local, false)).error).toBe("managed_file_conflict:AGENTS.md");
  expect(readFileSync(doc, "utf8")).toBe("mine");
  expect(existsSync(join(managed, "bin/cobo"))).toBeFalse();
  rmSync(doc);
  mkdirSync(join(managed, "bin"), { recursive: true });
  symlinkSync(doc, join(managed, "bin/cobo"));
  expect((await invoke("setup", "", local, false)).error).toBe("unsafe_path");
  rmSync(join(managed, "bin/cobo"));
  await invoke("setup", "", local);
  writeFileSync(join(managed, memorySkill), "edited");
  const selfInstall = Bun.spawnSync([join(managed, "bin/cobo"), "setup"], {
    env: { ...env, ...local },
  });
  expect(JSON.parse(selfInstall.stdout.toString())).toEqual({
    ok: false,
    error: "setup_requires_mod",
  });
  const next = { ...local, COBO_ORIGIN: nextOrigin };
  expect((await invoke("setup", "", next, false, upgrade)).error).toBe(
    `managed_file_conflict:${memorySkill}`,
  );
  expect(readFileSync(join(managed, memorySkill), "utf8")).toBe("edited");
  await invoke("probe", "", local, true, managed);
});

test("concurrent processes retain all JSON entries and Markdown lines under flock", async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `item-${i}`);
  await Promise.all(ids.map((id) => invoke("memory upsert", { id, text: `记录 ${id}` })));
  const file = join(root, "memory/entries.json");
  const read = () => JSON.parse(readFileSync(file, "utf8")) as { id: string; text: string }[];
  expect(
    read()
      .map((entry) => entry.id)
      .sort(),
  ).toEqual(ids);
  expect((await invoke("memory upsert", { id: ids[0], text: `记录 ${ids[0]}` })).changed).toBe(
    false,
  );
  await invoke("memory forget", { id: ids[0] });
  expect(
    read()
      .map((entry) => entry.id)
      .sort(),
  ).toEqual(ids.slice(1));
  expect(readdirSync(join(root, "memory")).sort()).toEqual(["entries.json", "entries.json.flock"]);

  const path = "goals/trip.md";
  await Promise.all(ids.map((text) => invoke("markdown append", { path, text })));
  expect(readFileSync(join(root, path), "utf8").trim().split("\n").sort()).toEqual(ids);
}, 20_000);

test("bad JSON, unsafe paths and corrupt manifests fail closed", async () => {
  expect((await invoke("unknown", "", {}, false)).error).toBe("unknown_command");
  expect((await invoke("memory upsert", "{", {}, false)).error).toBe("invalid_json");
  const dir = join(root, "unsafe");
  mkdirSync(dir);
  symlinkSync(temp, join(dir, "goals"));
  const local = { WORKSPACE_DIR: dir };
  for (const path of [
    "goals/x.md",
    "memory/../../x.md",
    ".agents/notes.md",
    "memory/.cohub/a.md",
    "goals/b.json",
    "memory/%2e%2e/x.md",
  ]) {
    expect((await invoke("markdown append", { path, text: "x" }, local, false)).error).toBe(
      "unsafe_path",
    );
  }
  mkdirSync(join(dir, "memory"));
  const bad = join(dir, "memory/entries.json");
  writeFileSync(bad, "[broken");
  await invoke("memory upsert", { id: "a", text: "unchanged" }, local, false);
  expect(readFileSync(bad, "utf8")).toBe("[broken");
});

const grant = { COHUB_EXECUTION_TOKEN: token, COHUB_TURN_ID: "t1" };
const notice = { eventId: "e1", title: "完成", delivery: "silent", collapseKey: "trip" };

test("business callbacks carry only scoped JSON and retries use stable identities", async () => {
  const decision = { title: "Go?", options: [{ id: "yes", label: "Yes" }], blockId: "b1" };
  const artifact = { path: "deliverables/trip.md", mime: "text/markdown" };
  await invoke("deliverable write", { path: artifact.path, text: "Kyoto" }, grant);
  for (const [command, payload] of Object.entries({ decision, notification: notice, artifact })) {
    const { deliveryKey } = await invoke(command, payload, grant);
    expect(deliveryKey).toMatch(/^[0-9a-f]{64}$/);
    expect(calls.at(-1)).toEqual({
      path: `/api/internal/agent/${command}`,
      method: "POST",
      authorization: `Bearer ${token}`,
      body: { deliveryKey, payload },
    });
    expect((await invoke(command, payload, grant)).deliveryKey).toBe(deliveryKey);
  }
  const other = await invoke("decision", decision, { ...grant, COHUB_TURN_ID: "t2" });
  expect(other.deliveryKey).not.toEqual((await invoke("decision", decision, grant)).deliveryKey);
});

const pm = { COHUB_EXECUTION_TOKEN: `${token}-pm`, COHUB_TURN_ID: "t2" };
const memoryGrant = { COHUB_EXECUTION_TOKEN: `${token}-memory`, COHUB_TURN_ID: "m1" };
const assignment = { toBotId: "pm", goal: "写反馈箱 PRD", context: "Two people, one week." };
const results = { handoffId: "assignment-1", report: "Spec ready.", artifactIds: ["file-1"] };

test("roster → delegate → register → report uses signed envelopes, stable retries and real references", async () => {
  const roster = await invoke("bot list", "", grant);
  expect(roster).toMatchObject({ botId: "cos", bots });
  expect(calls.at(-1)).toEqual({
    path: "/api/internal/agent/bot-list",
    method: "POST",
    authorization: `Bearer ${token}`,
    body: { deliveryKey: roster.deliveryKey, payload: {} },
  });
  const tell = await invoke("bot tell", assignment, grant);
  expect(tell.handoffId).toBe(results.handoffId);
  expect(calls.at(-1)).toMatchObject({
    path: "/api/internal/agent/bot-tell",
    method: "POST",
    authorization: `Bearer ${token}`,
    body: { deliveryKey: tell.deliveryKey, payload: assignment },
  });
  expect(await invoke("bot tell", assignment, grant)).toEqual(tell);
  expect(
    (await invoke("bot tell", assignment, { ...grant, COHUB_TURN_ID: "next" })).deliveryKey,
  ).not.toBe(tell.deliveryKey);
  const file = { path: "bots/pm/deliverables/反馈箱.md", text: "# 反馈箱\n" };
  const writes = await Promise.all([1, 2, 3].map(() => invoke("deliverable write", file, pm)));
  expect(writes.filter((write) => write.changed)).toHaveLength(1);
  expect((await invoke("deliverable write", file, pm)).changed).toBeFalse();
  expect((await invoke("deliverable write", { ...file, text: "new" }, pm, false)).error).toBe(
    "deliverable_exists",
  );
  expect(readFileSync(join(root, file.path), "utf8")).toBe(file.text);
  const artifact = { path: file.path, mime: "text/markdown" };
  const saved = await invoke("artifact", artifact, pm);
  expect(saved.artifactId).toBe("file-1");
  expect(calls.at(-1)).toEqual({
    path: "/api/internal/agent/artifact",
    method: "POST",
    authorization: `Bearer ${pm.COHUB_EXECUTION_TOKEN}`,
    body: { deliveryKey: saved.deliveryKey, payload: artifact },
  });
  const report = await invoke(
    "bot report",
    { ...results, handoffId: tell.handoffId, artifactIds: [saved.artifactId] },
    pm,
  );
  expect(calls.at(-1)).toEqual({
    path: "/api/internal/agent/bot-report",
    method: "POST",
    authorization: `Bearer ${pm.COHUB_EXECUTION_TOKEN}`,
    body: { deliveryKey: report.deliveryKey, payload: results },
  });
  expect(await invoke("bot report", results, pm)).toEqual(report);
}, 15_000);

test("rejects invented identities, unsafe IDs and oversized payloads before dispatch", async () => {
  const count = calls.length;
  await invoke("bot list", { botId: "cos" }, grant, false);
  await invoke("bot tell", assignment, { COHUB_EXECUTION_TOKEN: token }, false);
  for (const extra of [
    { fromBotId: "cos" },
    { depth: 1 },
    { toBotId: "../" },
    { toBotId: "constructor" },
    { goal: " " },
    { goal: "a".repeat(501) },
    { context: "a".repeat(8001) },
  ])
    await invoke("bot tell", { ...assignment, ...extra }, grant, false);
  for (const extra of [
    { handoffId: "../file" },
    { artifactIds: ["a", "a"] },
    { artifactIds: Array.from({ length: 13 }, (_, i) => `f-${i}`) },
    { report: "a".repeat(2001) },
    { botId: "pm" },
  ])
    await invoke("bot report", { ...results, ...extra }, pm, false);
  expect(calls).toHaveLength(count);
}, 15_000);

test("only validated callback fields can authorize a write or appear in a result", async () => {
  const dir = mkdtempSync(join(temp, "bad-response-"));
  const local = { ...pm, WORKSPACE_DIR: dir };
  try {
    respond = () => Response.json({ ok: true, botId: "pm", bots, sessionId: token });
    expect((await invoke("bot list", {}, local, false)).error).toBe("invalid_callback_response");
    await invoke("memory upsert", { id: "a", text: "no", botId: "pm" }, local, false);
    respond = () => Response.json({ ok: true });
    await invoke("bot tell", assignment, local, false);
    await invoke("memory upsert", { id: "a", text: "no" }, local, false);
    expect(readdirSync(dir)).toEqual([]);
    const path = "bots/pm/deliverables/data.csv";
    respond = reply;
    await invoke("deliverable write", { path, text: "a,b\n" }, local);
    respond = (req) => (req.url.endsWith("/artifact") ? Response.json({ ok: true }) : reply(req));
    expect((await invoke("artifact", { path, mime: "text/csv" }, local, false)).error).toBe(
      "invalid_callback_response",
    );
  } finally {
    respond = reply;
  }
});

test("memory passes use the scope binding, keep shared and private IDs independent and lock per list", async () => {
  const dir = mkdtempSync(join(temp, "memory-"));
  const local = { ...memoryGrant, WORKSPACE_DIR: dir };
  const entry = { id: "style", text: "Concise" };
  await invoke("memory upsert", entry, local);
  expect(calls.at(-1)).toEqual({
    path: "/api/internal/agent/bot-scope",
    method: "POST",
    authorization: `Bearer ${memoryGrant.COHUB_EXECUTION_TOKEN}`,
    body: { deliveryKey: expect.any(String), payload: {} },
  });
  await invoke("bot list", {}, local, false);
  await invoke("markdown append", { path: "bots/pm/goals/test.md", text: "wrong" }, local, false);
  const ids = [entry.id, "a", "b", "c"];
  await Promise.all(
    ids.map((id) => invoke("memory upsert", { botId: "pm", id, text: `private ${id}` }, local)),
  );
  const read = (prefix = "") =>
    JSON.parse(readFileSync(join(dir, prefix, "memory/entries.json"), "utf8"));
  expect(
    read("bots/pm").sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id)),
  ).toEqual(
    ids.toSorted().map((id) => ({ id, text: `private ${id}`, updatedAt: expect.any(Number) })),
  );
  await invoke("memory forget", { botId: "pm", id: entry.id }, { ...pm, WORKSPACE_DIR: dir });
  expect(read("bots/pm")).toHaveLength(3);
  expect(read()).toEqual([{ ...entry, updatedAt: expect.any(Number) }]);
  expect(readdirSync(join(dir, "bots/pm/memory")).sort()).toEqual([
    "entries.json",
    "entries.json.flock",
  ]);
}, 15_000);

test("no legacy or foreign writes for specialists, no offline fallback for scoped paths", async () => {
  const dir = mkdtempSync(join(temp, "scope-"));
  const local = { ...pm, WORKSPACE_DIR: dir };
  const offline = { WORKSPACE_DIR: dir };
  const entry = { id: "x", text: "test", botId: "cos" };
  await invoke("memory upsert", entry, local, false);
  await invoke("memory forget", { id: "x", botId: "cos" }, local, false);
  await invoke("memory upsert", entry, offline, false);
  await invoke(
    "memory upsert",
    { id: "x", text: "test" },
    { ...offline, COHUB_TURN_ID: "active" },
    false,
  );
  await invoke("memory upsert", { ...entry, botId: ".." }, local, false);
  await invoke("markdown append", { path: "bots/cos/goals/a.md", text: "no" }, offline, false);
  for (const path of [
    "goals/a.md",
    "memory/a.md",
    "bots/cos/goals/a.md",
    "bots/pm/AGENTS.md",
    "bots/pm/goals/../../cos/goals/a.md",
  ]) {
    await invoke("markdown append", { path, text: "no" }, local, false);
  }
  for (const path of [
    "deliverables/old.md",
    "bots/cos/deliverables/x.md",
    "bots/pm/deliverables/x.md.flock",
  ]) {
    await invoke("deliverable write", { path, text: "no" }, local, false);
    await invoke("artifact", { path, mime: "text/markdown" }, local, false);
  }
  expect(readdirSync(dir)).toEqual([]);
  const path = "bots/pm/goals/a.md";
  await invoke("markdown append", { path, text: "ready" }, local);
  expect(readFileSync(join(dir, path), "utf8")).toBe("ready\n");
}, 15_000);

test("links and linked locks cannot redirect a scoped write or file registration", async () => {
  const dir = mkdtempSync(join(temp, "links-"));
  const target = join(dir, "personal");
  writeFileSync(target, "original");
  const local = { ...pm, WORKSPACE_DIR: dir };
  mkdirSync(join(dir, "bots/pm/deliverables"), { recursive: true });
  symlinkSync(dir, join(dir, "bots/pm/memory"));
  await invoke("memory upsert", { botId: "pm", id: "x", text: "no" }, local, false);
  expect(existsSync(join(dir, "entries.json"))).toBeFalse();
  const path = "bots/pm/deliverables/plan.md";
  for (const link of [symlinkSync, linkSync]) {
    link(target, join(dir, path));
    await invoke("markdown append", { path, text: "no" }, local, false);
    await invoke("artifact", { path, mime: "text/markdown" }, local, false);
    rmSync(join(dir, path));
  }
  for (const link of [symlinkSync, linkSync]) {
    rmSync(join(dir, `${path}.flock`));
    link(target, join(dir, `${path}.flock`));
    await invoke("deliverable write", { path, text: "no" }, local, false);
    expect(existsSync(join(dir, path))).toBeFalse();
  }
  expect(readFileSync(target, "utf8")).toBe("original");
});

test("hooks consume reserved event variables, never argv or stdin for event data", async () => {
  const base = {
    ...grant,
    COHUB_HOOK_EVENT_ID: "event",
    COHUB_HOOK_SPACE_ID: "space",
    COHUB_HOOK_PATH: ".cohub/hooks/a.yml",
  };
  const cases = [
    {
      name: "turn-settled",
      type: "session.turn.finalized",
      fields: { SESSION_ID: "s", TURN_ID: "turn" },
      data: { sessionId: "s", turnId: "turn" },
    },
    {
      name: "fs-sync",
      type: "space.fs.changed",
      fields: {
        FS_PATHS: "memory/a.md\ngoals/b.md",
        FS_KINDS: '["modified"]',
        FS_CHANGE_COUNT: "2",
      },
      data: { paths: ["memory/a.md", "goals/b.md"], kinds: ["modified"], changeCount: 2 },
    },
    {
      name: "webhook",
      type: "webhook",
      fields: { WEBHOOK_NAME: "trigger-a", WEBHOOK_BODY: '{"eventId":"outside"}' },
      data: { webhookName: "trigger-a", body: { eventId: "outside" } },
    },
  ];
  for (const { name, type, fields, data } of cases) {
    const vars = {
      ...base,
      COHUB_HOOK_EVENT_TYPE: type,
      ...Object.fromEntries(
        Object.entries(fields).map(([key, value]) => [`COHUB_HOOK_${key}`, value]),
      ),
    };
    const { deliveryKey } = await invoke(`hook ${name}`, "ignored", vars);
    expect(calls.at(-1)).toMatchObject({
      path: `/api/internal/agent/${name}`,
      body: {
        deliveryKey,
        payload: { eventId: "event", eventType: type, spaceId: "space", ...data },
      },
    });
    expect((await invoke(`hook ${name}`, "", vars)).deliveryKey).toBe(deliveryKey);
    if (name === "webhook") {
      const retry = await invoke("hook webhook", "", { ...vars, COHUB_HOOK_EVENT_ID: "new-post" });
      expect(retry.deliveryKey).toBe(deliveryKey);
      await invoke("hook webhook", "", { ...vars, COHUB_HOOK_WEBHOOK_BODY: "{" }, false);
    }
  }
  await invoke("hook turn-settled", "", { ...base, COHUB_HOOK_EVENT_TYPE: "webhook" }, false);
});

const challengePath = "goals/cobo-probe.json";
const hookPath = ".cohub/hooks/10-fs-sync.yml";

function probeFixture() {
  const dir = mkdtempSync(join(temp, "event-"));
  const event = {
    WORKSPACE_DIR: dir,
    COHUB_HOOK_EVENT_TYPE: "space.fs.changed",
    COHUB_HOOK_EVENT_ID: "event-1",
    COHUB_HOOK_SPACE_ID: "space",
    COHUB_HOOK_PATH: hookPath,
    COHUB_HOOK_FS_PATHS: JSON.stringify([challengePath]),
    COHUB_HOOK_FS_KINDS: '["modify"]',
    COHUB_HOOK_FS_CHANGE_COUNT: "1",
  };
  mkdirSync(join(dir, "goals"));
  mkdirSync(join(dir, ".cohub/hooks"), { recursive: true });
  const digests: Record<string, string> = {};
  for (const [name, command] of [
    ["00-turn-settled.yml", "turn-settled"],
    ["10-fs-sync.yml", "fs-sync"],
  ]) {
    const text = `run: /mods/cobo/bin/cobo hook ${command}\r\n`;
    writeFileSync(join(dir, ".cohub/hooks", name), text);
    digests[name] = createHash("sha256").update(text).digest("hex");
  }
  const challenge = join(dir, challengePath);
  const proof = join(dir, ".cohub/cobo/hook-probe.json");
  const nonce = crypto.randomUUID();
  writeFileSync(challenge, JSON.stringify({ version: 1, nonce }));
  return { event, challenge, proof, nonce, digests };
}

test("only the base fs-sync event logs the nonce and exact hook bytes; mixed events still deliver business changes", async () => {
  const { event, challenge, proof, nonce, digests } = probeFixture();
  const count = calls.length;
  await invoke("setup", "", event);
  await invoke("probe", "", event);
  await invoke("hook fs-sync", "", { ...event, COHUB_HOOK_PATH: ".cohub/hooks/trigger-trip.yml" });
  expect(existsSync(proof)).toBeFalse();
  const start = Date.now();
  await invoke("hook fs-sync", "ignored", event);
  const record = JSON.parse(readFileSync(proof, "utf8"));
  expect(record).toEqual({
    version: 1,
    nonce,
    eventId: "event-1",
    hookPath,
    origin,
    checkedAt: expect.any(Number),
    digests,
  });
  expect(record.checkedAt).toBeGreaterThanOrEqual(start);
  expect(calls).toHaveLength(count);

  const second = crypto.randomUUID();
  writeFileSync(challenge, JSON.stringify({ version: 1, nonce: second }));
  const mixed = {
    ...event,
    ...grant,
    COHUB_HOOK_EVENT_ID: "event-2",
    COHUB_HOOK_FS_PATHS: `${challengePath}\nmemory/entries.json`,
    COHUB_HOOK_FS_CHANGE_COUNT: "2",
  };
  const { deliveryKey } = await invoke("hook fs-sync", "", mixed);
  expect(JSON.parse(readFileSync(proof, "utf8"))).toMatchObject({
    nonce: second,
    eventId: "event-2",
  });
  expect(calls.at(-1)).toMatchObject({
    path: "/api/internal/agent/fs-sync",
    body: {
      deliveryKey,
      payload: { paths: ["memory/entries.json"], changeCount: 1, eventId: "event-2" },
    },
  });
  writeFileSync(challenge, "bad");
  await invoke("hook fs-sync", "", { ...mixed, COHUB_HOOK_EVENT_ID: "event-3" }, false);
  expect(calls.at(-1)?.body).toMatchObject({
    payload: { paths: ["memory/entries.json"], eventId: "event-3" },
  });
  expect(calls).toHaveLength(count + 2);
});

test("bad challenge, wrong event, origin mismatch or linked hook never refresh evidence", async () => {
  const { event, challenge, proof, nonce } = probeFixture();
  const count = calls.length;
  await invoke("hook fs-sync", "", event);
  const original = readFileSync(proof, "utf8");
  const noLock = mkdtempSync(join(temp, "no-flock-"));
  symlinkSync(Bun.which("node")!, join(noLock, "node"));
  expect((await invoke("hook fs-sync", "", { ...event, PATH: noLock }, false)).error).toBe(
    "flock_failed",
  );
  const invalidEvents: Record<string, string>[] = [
    { COHUB_HOOK_PATH: ".cohub/hooks/other.yml" },
    { COHUB_HOOK_EVENT_TYPE: "webhook" },
    { COHUB_HOOK_EVENT_ID: " " },
    { COHUB_HOOK_FS_CHANGE_COUNT: "0" },
    { COBO_ORIGIN: nextOrigin },
  ];
  for (const extra of invalidEvents) {
    await invoke("hook fs-sync", "", { ...event, ...extra }, false);
  }
  for (const value of [
    "{",
    { version: 2, nonce },
    { version: 1, nonce: "bad" },
    { version: 1, nonce, extra: true },
  ]) {
    writeFileSync(challenge, typeof value === "string" ? value : JSON.stringify(value));
    await invoke("hook fs-sync", "", event, false);
  }
  writeFileSync(challenge, JSON.stringify({ version: 1, nonce: crypto.randomUUID() }));
  const hook = join(event.WORKSPACE_DIR, hookPath);
  rmSync(hook);
  symlinkSync(challenge, hook);
  expect((await invoke("hook fs-sync", "", event, false)).error).toBe("unsafe_path");
  expect(readFileSync(proof, "utf8")).toBe(original);
  expect(calls).toHaveLength(count);
});

test("rejects invalid input, missing grant, origin replacement, redirects and upstream errors", async () => {
  const count = calls.length;
  await invoke("artifact", { path: "deliverables/../private", mime: "text/plain" }, grant, false);
  await invoke("notification", notice, {}, false);
  await invoke("notification", { ...notice, url: origin }, grant, false);
  for (const value of [
    "https://untrusted.invalid",
    `${origin}/extra`,
    "http://untrusted.invalid",
  ]) {
    await invoke("notification", notice, { ...grant, COBO_ORIGIN: value }, false);
  }
  expect(calls).toHaveLength(count);
  try {
    respond = () => Response.redirect(`${origin}/must-not-follow`, 307);
    expect((await invoke("notification", notice, grant, false)).error).toBe("callback_failed");
    expect(calls).toHaveLength(count + 1);
    respond = () => new Response(token, { status: 403 });
    expect((await invoke("notification", notice, grant, false)).error).toBe("callback_http_403");
    respond = () => Response.json({ ok: false, error: token });
    expect((await invoke("notification", notice, grant, false)).error).toBe(
      "invalid_callback_response",
    );
    respond = () => new Response("not JSON");
    expect((await invoke("notification", notice, grant, false)).error).toBe(
      "invalid_callback_response",
    );
  } finally {
    respond = reply;
  }
});
