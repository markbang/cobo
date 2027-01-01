import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { InteractionParser } from "@cobo/protocol";
import { createCohubClient } from "@neta-art/cohub";
import { parse } from "yaml";
import { SdkCohubAdapter } from "../cohub";
import { assistants, bots, openDatabase, userPreferences, users } from "../db";
import { verifyHookDelivery } from "./delivery";
import { generateHooks, provisionAssistantSpace, SETUP_VERSION } from "./index";

const origin = "https://cobo.example";
const spaceId = "space";
const modSpaceId = "mod";
const challenge = "goals/cobo-probe.json";
const log = ".cohub/cobo/hook-probe.json";
const sync = ".cohub/hooks/10-fs-sync.yml";

function localSandbox(temp: string) {
  const mount = join(temp, "mods/cobo");
  const root = join(temp, "workspace");
  const pathOf = (path: string) => join(root, path);
  const read = (path: string) => readFileSync(pathOf(path), "utf8");
  const env = { PATH: process.env.PATH, WORKSPACE_DIR: root, MOUNT: mount, COBO_ORIGIN: origin };
  const event = { corrupt: "", enabled: true, id: "", commands: 0, exitCode: 0 };

  async function run(command: string, fields: Record<string, string> = {}) {
    const local = command
      .replace("cd /workspace", 'cd "$WORKSPACE_DIR"')
      .replaceAll("/mods/cobo", '"$MOUNT"');
    const child = Bun.spawn(["sh", "-ec", local], {
      cwd: root,
      env: { ...env, ...fields },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [status, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (status !== 0) throw new Error(`Sandbox command failed: ${out}${err}`);
  }

  async function dispatch() {
    const hook = parse(read(sync));
    expect(hook.on.event).toBe("space.fs.changed");
    expect(hook.on.paths).toContain("goals/**");
    if (event.corrupt) appendFileSync(pathOf(event.corrupt), "# changed after command probe\n");
    event.id = crypto.randomUUID();
    await run(hook.run, {
      COHUB_HOOK_EVENT_TYPE: hook.on.event,
      COHUB_HOOK_EVENT_ID: event.id,
      COHUB_HOOK_SPACE_ID: spaceId,
      COHUB_HOOK_PATH: sync,
      COHUB_HOOK_FS_PATHS: JSON.stringify([challenge]),
      COHUB_HOOK_FS_KINDS: '["modify"]',
      COHUB_HOOK_FS_CHANGE_COUNT: "1",
    });
  }

  function file(path: string) {
    const stat = lstatSync(pathOf(path), { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink()) return { kind: "symlink", path, target: readlinkSync(pathOf(path)) };
    return { path, encoding: "utf-8", size: stat.size, mtimeMs: stat.mtimeMs, content: read(path) };
  }

  async function respond(input: string, init: RequestInit) {
    const { pathname, searchParams } = new URL(input);
    const body = init.body && JSON.parse(String(init.body));
    switch (`${init.method ?? "GET"} ${pathname}`) {
      case "GET /api/spaces/space":
        return Response.json({ id: spaceId, userUuid: "owner" });
      case "GET /api/spaces/space/mods":
        return Response.json({
          items: [
            {
              id: "mount",
              enabled: true,
              spaceId,
              modSpaceId,
              mountSlug: "cobo",
              mountPath: "/mods/cobo",
            },
          ],
        });
      case "POST /api/spaces/space/sessions":
        return Response.json({
          session: { id: body.title === "Cobo" ? "pm-main" : "pm-memory", spaceId },
        });
      case "GET /api/sessions/main":
      case "GET /api/sessions/memory":
        return Response.json({ session: { id: pathname.split("/").at(-1), spaceId } });
      case "POST /api/spaces/space/commands":
        event.commands++;
        await run(body.command);
        return Response.json({ taskRunId: "command" });
      case "GET /api/tasks/command":
        return Response.json({
          run: {
            id: "command",
            status: "completed",
            spaceId,
            result: { exitCode: event.exitCode },
          },
        });
      case "GET /api/spaces/space/fs/file": {
        const entry = file(searchParams.get("path")!);
        return entry
          ? Response.json(entry)
          : Response.json({ code: "path_not_found" }, { status: 404 });
      }
      case "PUT /api/spaces/space/fs/file": {
        const { path, content, expected } = body;
        expect(path).not.toStartWith(".cohub/cobo/");
        const current = file(path);
        if (current && "kind" in current) throw new Error("Unexpected write through a symlink");
        expect(expected).toEqual(
          current ? { size: current.size, mtimeMs: current.mtimeMs } : undefined,
        );
        mkdirSync(dirname(pathOf(path)), { recursive: true });
        writeFileSync(pathOf(path), content);
        if (path === challenge && event.enabled) await dispatch();
        return Response.json(file(path));
      }
      case "GET /api/cron-jobs":
        return Response.json({ jobs: [] });
      default:
        throw new Error(`Unexpected SDK request: ${pathname}`);
    }
  }

  const client = createCohubClient({
    baseUrl: "https://offline.invalid",
    getAccessToken: () => "offline",
    fetch: respond as typeof fetch,
  });
  return { mount, root, read, env, event, client };
}

test("M0 upgrade requires a matching fs-sync receipt from the packaged read-only Mod", async () => {
  const temp = mkdtempSync(join(tmpdir(), "cobo-provision-"));
  const { mount, root, read, env, event, client } = localSandbox(temp);
  const db = openDatabase(":memory:");
  const directories: string[] = [];
  try {
    const build = join(import.meta.dir, "../../../cobo-cli/build-mod.ts");
    const result = Bun.spawnSync([process.execPath, build, mount], { env });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    for (const name of [".", ...readdirSync(mount, { recursive: true, encoding: "utf8" })]) {
      const path = join(mount, name);
      const stat = statSync(path);
      if (stat.isDirectory()) directories.push(path);
      chmodSync(path, stat.mode & 0o555);
    }
    mkdirSync(join(root, "goals"), { recursive: true });
    writeFileSync(join(root, "AGENTS.md"), "Personal instructions");
    writeFileSync(join(root, "goals/trip.md"), "京都");
    const binding = {
      userId: "user",
      cohubSpaceId: spaceId,
      mainSessionId: "main",
      memorySessionId: "memory",
    };
    db.insert(users)
      .values({ id: binding.userId, cohubUserId: "owner", logtoSub: "sub", displayName: "Alex" })
      .run();
    db.insert(userPreferences).values({ userId: binding.userId }).run();
    db.insert(assistants)
      .values({ ...binding, spaceState: "ready", setupVersion: 1 })
      .run();
    const adapter = new SdkCohubAdapter("owner", client);
    const prepare = () =>
      provisionAssistantSpace(db, binding.userId, adapter, {
        origin,
        modSpaceId,
        execution: false,
      });
    const row = () => db.select().from(assistants).get();
    const hooks = generateHooks(origin);
    const nonces = new Set<string>();
    for (const path of hooks.keys()) {
      event.corrupt = path;
      await expect(prepare()).rejects.toThrow("Cobo hook digest mismatch");
      expect(row()).toMatchObject({ ...binding, spaceState: "provisioning", setupVersion: 1 });
      nonces.add(JSON.parse(read(challenge)).nonce);
    }
    event.corrupt = "";
    event.enabled = false;
    const { files } = await adapter.getSpace(spaceId);
    await expect(verifyHookDelivery(files, origin, 30)).rejects.toThrow("timed out");
    nonces.add(JSON.parse(read(challenge)).nonce);
    event.enabled = true;
    await prepare();
    expect(row()).toMatchObject({ ...binding, spaceState: "ready", setupVersion: SETUP_VERSION });
    expect(db.select().from(bots).orderBy(bots.slug).all()).toMatchObject([
      { slug: "cos", mainSessionId: "main", memorySessionId: "memory" },
      { slug: "pm", mainSessionId: "pm-main", memorySessionId: "pm-memory" },
    ]);
    expect(read("bots/pm/AGENTS.md")).toContain("产品与项目经理");
    const { nonce } = JSON.parse(read(challenge));
    expect(nonces.size).toBe(3);
    expect(nonces.has(nonce)).toBeFalse();
    const digests: Record<string, string> = {};
    for (const [path, content] of hooks) {
      expect(read(path)).toBe(content);
      digests[path.split("/").at(-1)!] = createHash("sha256").update(content).digest("hex");
    }
    expect(JSON.parse(read(log))).toEqual({
      version: 1,
      nonce,
      origin,
      eventId: event.id,
      hookPath: sync,
      checkedAt: expect.any(Number),
      digests,
    });
    const manifest = JSON.parse(read(".cohub/cobo/install.json"));
    expect(manifest.version).toBe(1);
    const delivery = ".agents/skills/cobo-delivery/SKILL.md";
    expect(read(".cohub/cobo/AGENTS.md")).toContain(`/mods/cobo/${delivery}`);
    const parser = new InteractionParser("en");
    const parts = [...parser.push(read(`.cohub/cobo/${delivery}`)), ...parser.finish()];
    expect(parts.filter((part) => part.type === "interaction")).toMatchObject(
      ["decision", "options", "comparison", "multi", "brief"].map((kind, i) => ({
        blockId: `b${i + 1}`,
        spec: { version: 1, fallback: expect.stringMatching(/\S/), component: { kind } },
      })),
    );
    for (const path of ["bin/cobo", "lib/cobo.mjs", "AGENTS.md", delivery]) {
      const actual = createHash("sha256")
        .update(read(`.cohub/cobo/${path}`))
        .digest("hex");
      expect(actual).toBe(manifest.hashes[path]);
      expect(actual).toBe(
        createHash("sha256")
          .update(readFileSync(join(mount, path)))
          .digest("hex"),
      );
    }
    expect(read("AGENTS.md")).toBe("Personal instructions");
    expect(read("goals/trip.md")).toBe("京都");
    expect(JSON.parse(read("memory/entries.json"))).toEqual([]);
    expect(readdirSync(join(root, "deliverables"))).toEqual([]);

    const system = ".agents/SYSTEM.md";
    const expected = readFileSync(join(import.meta.dir, "../../../cobo-cli/platform-mod", system));
    const installed = join(root, system);
    expect(readFileSync(installed)).toEqual(expected);
    const commands = event.commands;
    await prepare();
    expect(event.commands).toBe(commands);
    rmSync(installed);
    event.exitCode = 1;
    await expect(prepare()).rejects.toThrow("Cannot verify .agents/SYSTEM.md");
    expect(lstatSync(installed, { throwIfNoEntry: false })).toBeUndefined();
    event.exitCode = 0;
    await prepare();
    expect(readFileSync(installed)).toEqual(expected);
    expect(JSON.parse(read(challenge)).nonce).toBe(nonce);

    const body = "Old managed instructions\n";
    const old = `<!-- Managed by Cobo: system-v1 sha256=${Bun.SHA256.hash(body, "hex")} -->\n${body}`;
    writeFileSync(installed, old);
    const linked = join(temp, "linked");
    linkSync(installed, linked);
    await expect(prepare()).rejects.toThrow("Cannot verify .agents/SYSTEM.md");
    expect(readFileSync(linked, "utf8")).toBe(old);
    rmSync(linked);
    await prepare();
    expect(readFileSync(installed)).toEqual(expected);

    rmSync(installed);
    symlinkSync("../AGENTS.md", installed);
    await expect(prepare()).rejects.toThrow("symbolic link");
    expect(read("AGENTS.md")).toBe("Personal instructions");
    rmSync(installed);
    const outside = join(temp, "outside");
    renameSync(dirname(installed), outside);
    symlinkSync(outside, dirname(installed));
    await expect(prepare()).rejects.toThrow("Cannot verify .agents/SYSTEM.md");
    expect(readdirSync(outside)).not.toContain("SYSTEM.md");
    writeFileSync(join(outside, "SYSTEM.md"), old);
    await expect(prepare()).rejects.toThrow("Cannot verify .agents/SYSTEM.md");
    expect(readFileSync(join(outside, "SYSTEM.md"), "utf8")).toBe(old);
  } finally {
    client.dispose();
    db.$client.close();
    for (const path of directories) chmodSync(path, 0o755);
    rmSync(temp, { recursive: true, force: true });
  }
}, 20_000);
