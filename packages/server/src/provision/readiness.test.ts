import { afterEach, expect, spyOn, test } from "bun:test";
import { findUser, registerUser } from "../auth/users";
import { FakeCohubAdapter } from "../cohub";
import { assistants, loops } from "../db";
import { Service } from "../service";
import { updateSpaceText } from "../space-fs";
import { verifyHookDelivery } from "./delivery";
import { installHooks, provisionAssistantSpace, SETUP_VERSION } from "./index";

const origin = "https://cobo.example";
const challenge = "goals/cobo-probe.json";
const log = ".cohub/cobo/hook-probe.json";
const system = ".agents/SYSTEM.md";
const source = Bun.file(new URL(`../../../cobo-cli/platform-mod/${system}`, import.meta.url));
const oldBody = "Old Cobo system.\n旧版说明。\n";
const previousSystem = `<!-- Managed by Cobo: system-v1 sha256=${Bun.SHA256.hash(oldBody, "hex")} -->\n${oldBody}`;
const services: Service[] = [];
afterEach(async () => {
  while (services.length) await services.pop()!.close();
});

function fixture() {
  const service = new Service({ NODE_ENV: "test", COBO_AUTH_MODE: "dev", COBO_ORIGIN: origin });
  services.push(service);
  const { db } = service;
  const profile = {
    logtoSub: "sub",
    cohubUserId: "u",
    displayName: "A",
    avatarUrl: null,
    email: null,
  };
  registerUser(db, profile);
  const principal = { ...findUser(db, profile)!, accessToken: "offline" };
  const adapter = new FakeCohubAdapter(profile.cohubUserId);
  const prepare = (execution = false) =>
    provisionAssistantSpace(db, principal.userId, adapter, { origin, execution });
  const binding = () => db.select().from(assistants).get()!;
  return { db, service, principal, adapter, prepare, binding };
}

test("concurrent bootstrap calls open just one space, then rebind with each caller's own adapter", async () => {
  const { prepare, db, adapter, principal } = fixture();
  const [first, second, third] = await Promise.all([prepare(), prepare(), prepare()]);
  expect(first.space).toBe(second.space);
  expect(first.mainSessionId).toBe(third.mainSessionId);
  expect(first.memorySessionId).toBe(second.memorySessionId);
  expect(db.select().from(assistants).all()).toHaveLength(1);
  await expect(adapter.getSpace("fake-u-2")).rejects.toThrow();
  db.update(assistants).set({ setupVersion: 1 }).run();
  const owner = prepare();
  const other = provisionAssistantSpace(db, principal.userId, new FakeCohubAdapter("other"), {
    origin,
    execution: false,
  });
  await owner;
  await expect(other).rejects.toThrow("Unknown workspace");
});

test("concurrent requests share one binding and a warm M0 binding upgrades exactly once", async () => {
  const { db, service, principal, binding } = fixture();
  const open = () =>
    service.run(principal, async ({ space, mainSessionId, memorySessionId }) => ({
      space,
      mainSessionId,
      memorySessionId,
      challenge: await space.files.read(challenge),
    }));
  const [first, ...others] = await Promise.all(Array.from({ length: 6 }, open));
  expect(others.every((other) => Bun.deepEquals(other, first))).toBeTrue();
  const { space } = first;
  const before = binding();
  expect(before).toMatchObject({ spaceState: "ready", setupVersion: SETUP_VERSION });
  const preserved = [
    "AGENTS.md",
    "goals/custom.md",
    "deliverables/brief.md",
    ".cohub/hooks/trigger-other.yml",
  ];
  for (const path of preserved) await updateSpaceText(space.files, path, () => "personal");
  const memory = await space.files.read("memory/entries.json");
  db.update(assistants).set({ setupVersion: 1 }).run();
  const [second, third] = await Promise.all([open(), open()]);
  expect(second.challenge?.content).not.toEqual(first.challenge?.content);
  expect(third.challenge).toEqual(second.challenge);
  expect(binding()).toEqual({ ...before, updatedAt: expect.any(Number) });
  for (const path of preserved) expect((await space.files.read(path))?.content).toBe("personal");
  expect(await space.files.read("memory/entries.json")).toEqual(memory);
});

test("full setup installs exact SYSTEM bytes; only user re-entry upgrades them without reprovisioning", async () => {
  const { prepare, binding } = fixture();
  const { space } = await prepare();
  const { files } = space;
  const expected = await source.bytes();
  const installed = await files.read(system);
  expect(new TextEncoder().encode(installed!.content)).toEqual(expected);
  const original = binding();
  const receipt = await files.read(challenge);
  await prepare();
  expect(await files.read(system)).toEqual(installed);

  await updateSpaceText(files, system, () => previousSystem);
  const old = await files.read(system);
  await prepare(true);
  expect(await files.read(system)).toEqual(old);
  await prepare();
  expect(new TextEncoder().encode((await files.read(system))!.content)).toEqual(expected);
  expect(await files.read(challenge)).toEqual(receipt);
  expect(binding()).toEqual(original);
});

test("full setup preserves custom, empty and hand-edited SYSTEM files, including concurrent edits", async () => {
  using events = spyOn(console, "error").mockImplementation(() => {});
  const { prepare, binding } = fixture();
  const { space } = await prepare();
  const { files } = space;
  const before = binding();
  for (const text of [
    "",
    "Personal instructions",
    previousSystem.trimEnd(),
    `${previousSystem}Mine`,
  ]) {
    await updateSpaceText(files, system, () => text);
    const personal = await files.read(system);
    await expect(prepare()).rejects.toThrow("Move the custom or edited .agents/SYSTEM.md");
    expect(await files.read(system)).toEqual(personal);
    expect((await prepare(true)).space).toBe(space);
    expect(events.mock.calls).toEqual([["cobo.system_prompt_conflict", "full"]]);
    events.mockClear();
  }
  await updateSpaceText(files, system, () => previousSystem);
  const write = files.write;
  files.write = async (input) => {
    if (input.path === system) {
      await write({ path: system, content: "Personal edit", encoding: "utf-8" });
    }
    await write(input);
  };
  await expect(prepare()).rejects.toThrow("Move the custom or edited");
  expect(events.mock.calls).toEqual([["cobo.system_prompt_conflict", "full"]]);
  expect((await files.read(system))?.content).toBe("Personal edit");
  expect(binding()).toEqual(before);
});

test("a missing SYSTEM write cannot mark full setup ready; retry resumes the same workspace", async () => {
  const { prepare, adapter, binding } = fixture();
  const create = adapter.createSpace.bind(adapter);
  adapter.createSpace = async (options) => {
    const space = await create(options);
    const write = space.files.write;
    space.files.write = async (input) => {
      if (input.path === system) {
        space.files.write = write;
        return;
      }
      await write(input);
    };
    return space;
  };
  await expect(prepare()).rejects.toThrow("SYSTEM.md readback failed");
  const partial = binding();
  expect(partial.spaceState).toBe("provisioning");
  const { space } = await prepare();
  expect(space.id).toBe(partial.cohubSpaceId!);
  expect((await space.files.read(system))?.content).toBe(await source.text());
});

test("M1 refreshes the managed Mod once on sign-in, keeping personal instructions and sessions", async () => {
  const { prepare, db, binding } = fixture();
  const first = await prepare();
  const { files } = first.space;
  const seeded = (await files.read("AGENTS.md"))!.content;
  expect(seeded).toContain("/mods/cobo/.agents/skills/cobo-delivery/SKILL.md");
  await updateSpaceText(files, "AGENTS.md", () => `${seeded}\nPrefer short replies.`);
  const personal = await files.read("AGENTS.md");
  const before = await files.read(challenge);
  db.update(assistants).set({ setupVersion: 2 }).run();
  await expect(prepare(true)).rejects.toThrow("unavailable");
  expect(await files.read(challenge)).toEqual(before);
  expect(await prepare()).toEqual(first);
  expect(binding()).toMatchObject({ spaceState: "ready", setupVersion: SETUP_VERSION });
  expect(await files.read("AGENTS.md")).toEqual(personal);
  const after = await files.read(challenge);
  expect(after?.content).not.toBe(before?.content);
  await prepare();
  expect(await files.read(challenge)).toEqual(after);
});

test("setup retries resume partial checkpoints; callbacks cannot provision and a ready binding needs no in-memory feed", async () => {
  const { adapter, prepare, binding } = fixture();
  const createSpace = adapter.createSpace.bind(adapter);
  let creations = 0;
  adapter.createSpace = async (input) => {
    creations++;
    const space = await createSpace(input);
    const create = space.createSession;
    space.createSession = async (role) => {
      if (role === "memory") {
        space.createSession = create;
        throw new Error("interrupted");
      }
      return create(role);
    };
    return space;
  };
  await expect(prepare(true)).rejects.toThrow("unavailable");
  expect(binding()).toBeUndefined();
  await expect(prepare()).rejects.toThrow("interrupted");
  const partial = binding();
  expect(partial).toMatchObject({
    spaceState: "provisioning",
    mainSessionId: expect.any(String),
    memorySessionId: null,
  });
  const space = await adapter.getSpace(partial.cohubSpaceId!);
  const list = space.listCronJobs;
  space.listCronJobs = async () => {
    throw new Error("list failed");
  };
  await expect(prepare()).rejects.toThrow("list failed");
  const checkpoint = binding();
  expect(checkpoint).toMatchObject({
    spaceState: "provisioning",
    setupVersion: 0,
    mainSessionId: partial.mainSessionId,
    memorySessionId: expect.any(String),
  });
  await expect(prepare(true)).rejects.toThrow("unavailable");
  space.listCronJobs = list;
  const ready = await prepare();
  expect(ready.memorySessionId).toBe(checkpoint.memorySessionId!);
  expect(creations).toBe(1);
  space.setup = async () => {
    throw new Error("unexpected reconfiguration");
  };
  expect((await prepare()).space).toBe(space);
  expect((await prepare(true)).space).toBe(space);
});

test("M0 upgrades require all enabled and paused jobs and never create missing schedules", async () => {
  const { db, principal, binding, prepare } = fixture();
  const { space, mainSessionId } = await prepare();
  const spec = {
    sessionId: mainSessionId,
    cronExpression: "0 8 * * *",
    timezone: "UTC",
    text: "brief",
  };
  const live = await space.createCronJob(spec);
  const paused = await space.createCronJob(spec);
  for (const id of [live, paused]) {
    db.insert(loops)
      .values({
        id,
        userId: principal.userId,
        title: "brief",
        enabled: id === live,
        triggerJson: { kind: "schedule", cron: spec.cronExpression, timezone: spec.timezone },
        scheduleCron: spec.cronExpression,
        timezone: spec.timezone,
        cohubCronJobId: id,
      })
      .run();
  }
  db.update(assistants).set({ setupVersion: 1 }).run();
  await expect(prepare()).rejects.toThrow("Cron verification");
  expect(binding()).toMatchObject({ setupVersion: 1, spaceState: "provisioning" });
  await space.toggleCronJob(paused, false);
  const list = space.listCronJobs;
  space.listCronJobs = async () => (await list()).filter((job) => job.id !== live);
  await expect(prepare()).rejects.toThrow("Cron verification");
  space.listCronJobs = list;
  await prepare();
  expect(binding()).toMatchObject({ setupVersion: SETUP_VERSION, spaceState: "ready" });
  expect((await list()).map((job) => job.id)).toEqual([live, paused]);
});

test("a mismatched hook event or digest blocks ready; a new challenge recovers without losing files", async () => {
  const { prepare, binding, db } = fixture();
  const { space } = await prepare();
  db.update(assistants).set({ setupVersion: 1 }).run();
  const { files } = space;
  const read = files.read;
  const previous = await read(log);
  for (const invalid of [
    { eventId: " " },
    { origin: "https://other.example" },
    { checkedAt: 0 },
    { hookPath: ".cohub/hooks/trigger-goals.yml" },
    ...["00-turn-settled.yml", "10-fs-sync.yml"].map((name) => ({
      digests: { ...JSON.parse(previous!.content).digests, [name]: "0".repeat(64) },
    })),
  ]) {
    files.read = async (path) => {
      const file = await read(path);
      if (path !== log || !file) return file;
      return { ...file, content: JSON.stringify({ ...JSON.parse(file.content), ...invalid }) };
    };
    await expect(prepare()).rejects.toThrow();
    expect(binding().spaceState).toBe("provisioning");
  }
  files.read = read;
  await updateSpaceText(files, "memory/entries.json", () => "not JSON");
  await expect(prepare()).rejects.toThrow();
  expect((await read("memory/entries.json"))?.content).toBe("not JSON");
  await updateSpaceText(files, "memory/entries.json", () => "[]");
  await prepare();
  expect(binding().spaceState).toBe("ready");
  expect((await read(log))?.content).not.toBe(previous?.content);
});

test("command success alone is insufficient: stale, missing and stalled hook reads have a deadline", async () => {
  const { adapter } = fixture();
  const space = await adapter.createSpace({ origin, modSpaceId: "mod" });
  await installHooks(space, origin);
  const { files } = space;
  expect(await files.read(log)).toBeNull();
  await verifyHookDelivery(files, origin);
  const previous = await files.read(log);
  for (const result of [previous, null, new Promise<never>(() => {})]) {
    await expect(
      verifyHookDelivery(
        { ...files, read: async (path) => (path === log ? result : files.read(path)) },
        origin,
        10,
      ),
    ).rejects.toThrow("timed out");
  }
  let delayed = true;
  await verifyHookDelivery(
    {
      ...files,
      read: async (path) => {
        if (path === log && delayed) {
          delayed = false;
          return previous;
        }
        return files.read(path);
      },
    },
    origin,
    1000,
  );
  expect(delayed).toBeFalse();
  await updateSpaceText(files, challenge, () => '{"private":"untouched"}');
  await expect(verifyHookDelivery(files, origin)).rejects.toThrow();
  expect((await files.read(challenge))?.content).toBe('{"private":"untouched"}');
});
