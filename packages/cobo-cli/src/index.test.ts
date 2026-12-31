import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temp = mkdtempSync(join(tmpdir(), "cobo-cli-"));
const mount = join(temp, "mods/cobo");
const root = join(temp, "workspace");
const bin = join(mount, "bin/cobo");
const calls: { path: string; method: string; authorization: string | null; body: unknown }[] = [];
const token = "fixture-grant";
let respond = () => Response.json({ ok: true });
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
    return respond();
  },
});
const origin = server.url.origin;
const env = { PATH: process.env.PATH, WORKSPACE_DIR: root, COBO_ORIGIN: origin };

beforeAll(() => {
  mkdirSync(root);
  const build = Bun.spawnSync([process.execPath, join(import.meta.dir, "../build-mod.ts"), mount], {
    env,
  });
  expect(build.stderr.toString()).toBe("");
  expect(build.exitCode).toBe(0);
  for (const dir of ["bin", "lib", ".cohub", "."]) chmodSync(join(mount, dir), 0o555);
});

afterAll(() => {
  server.stop(true);
  for (const dir of [".", "bin", "lib", ".cohub"]) chmodSync(join(mount, dir), 0o755);
  rmSync(temp, { recursive: true, force: true });
});

async function invoke(
  command: string,
  input: unknown = "",
  extra: Record<string, string> = {},
  success = true,
) {
  const cmd =
    command === "setup" ? ["bash", join(mount, ".cohub/setup.sh")] : [bin, ...command.split(" ")];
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
    respond = () => Response.json({ ok: true });
  }
});
