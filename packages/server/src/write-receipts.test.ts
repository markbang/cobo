import { afterEach, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpError } from "@neta-art/cohub";
import { createCoboClient } from "../../sdk/src";
import { findUser, registerUser } from "./auth/users";
import { FakeCohubAdapter, SdkCohubAdapter, type AssistantSpace, type Prompt } from "./cohub";
import { assistants, messages, writeReceipts } from "./db";
import { createApiRuntime } from "./index";
import { SETUP_VERSION } from "./provision";
import { registerDecision } from "./thread";

const origin = "https://cobo.invalid";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture(mode: "agent" | "direct" | "full", path = ":memory:") {
  const runtime = createApiRuntime({
    NODE_ENV: "test",
    COBO_INTEGRATION: mode,
    COBO_DB_PATH: path,
    COBO_ORIGIN: origin,
    COHUB_SPACE_ID: "host",
    COBO_PLATFORM_MOD_SPACE_ID: "mod",
    COHUB_BASE_URL: "http://127.0.0.1:1",
    LOGTO_APP_ID: "fixture",
    LOGTO_APP_SECRET: randomBytes(32).toString("hex"),
    LOGTO_COOKIE_SECRET: randomBytes(32).toString("hex"),
    COHUB_EXECUTION_SIGNING_KEY: randomBytes(32).toString("hex"),
  });
  const { app, service } = runtime;
  const { db, auth } = service;
  const spaces = new Map<string, AssistantSpace>();
  const upstream = spyOn(SdkCohubAdapter.prototype, "getSpace").mockImplementation(async (id) =>
    spaces.get(id)!,
  );
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await runtime.close();
    upstream.mockRestore();
  }
  cleanups.push(close);
  const users = new Map<string, { userId: string; cohubUserId: string; accessToken: string }>();
  spyOn(auth, "readPrincipal").mockImplementation(
    async (req) => users.get(req.headers.get("cookie")!) ?? null,
  );
  spyOn(auth, "hasSession").mockImplementation((req) => users.has(req.headers.get("cookie")!));
  async function account(name: string) {
    const profile = {
      logtoSub: name,
      cohubUserId: name,
      displayName: name,
      avatarUrl: null,
      email: null,
    };
    registerUser(db, profile);
    const principal = { ...findUser(db, profile)!, accessToken: "fixture" };
    users.set(name, principal);
    const viewerId = principal.userId;
    const space = await new FakeCohubAdapter(name).createSpace({ origin, modSpaceId: "mod" });
    spaces.set(space.id, space);
    space.prepareAgent = async () => {};
    db.insert(assistants)
      .values({
        userId: viewerId,
        cohubSpaceId: space.id,
        mainSessionId: await space.createSession("main"),
        memorySessionId: mode === "full" ? await space.createSession("memory") : null,
        spaceState: "ready",
        setupVersion: mode === "full" ? SETUP_VERSION : -1,
      })
      .onConflictDoNothing()
      .run();
    const request = async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      headers.set("cookie", name);
      headers.set("origin", origin);
      return app.request(url, { ...init, headers });
    };
    const api = createCoboClient({ fetch: request });
    const key = (clientRequestId: string) => ({ viewerId, clientRequestId });
    const consent = mode === "agent" ? viewerId : undefined;
    const initial = await api.workbench();
    return { space, request, api, key, consent, initial, principal };
  }
  return { ...(await account("alice")), app, db, account, service, close };
}

for (const mode of ["agent", "full", "direct"] as const) {
  test(`${mode}: concurrent writes share one real turn; SSE, replay and HTTP agree`, async () => {
    const { api, key, initial, consent, space, db } = await fixture(mode);
    const accepted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    cleanups.push(() => release.resolve());
    const turns: Prompt[] = [];
    const prepare = spyOn(space, "prepareAgent");
    space.stream = async function* (input) {
      const turnId = `t${turns.push(input)}`;
      input.onAccepted!(turnId);
      accepted.resolve();
      await release.promise;
      yield { turnId, done: true, text: "Reply" };
    };
    const id = key("client_one");
    const text = "  逐行保留\n第一行\n  中文  ";
    const send = (botId?: string) => api.sendMessage({ text, botId }, consent, id);
    const snapshots = await Promise.all([send(), send("cos"), send()]);
    await accepted.promise;
    const first = snapshots[0];
    expect(snapshots).toEqual([first, first, first]);
    expect(first.thread[0]).toMatchObject({
      role: "user",
      clientRequestId: id.clientRequestId,
      parts: [{ text }],
    });
    expect(first.thread.at(-1)?.status).toBe("streaming");
    expect(turns).toHaveLength(1);
    expect(turns[0].clientMessageId).toBe(first.thread[0].id);
    expect(turns[0].text).not.toContain(id.clientRequestId);
    expect(JSON.stringify(db.select().from(messages).all())).not.toContain("clientRequestId");
    expect(JSON.stringify(db.select().from(writeReceipts).all())).not.toContain("逐行保留");
    expect(JSON.stringify(first)).not.toMatch(/fingerprint|pendingId/);
    const watch = api.watch(initial, AbortSignal.timeout(3000));
    expect((await watch.next()).value).toEqual(first);
    release.resolve();
    let latest = first;
    for await (const snapshot of watch) {
      latest = snapshot;
      if (latest.thread.at(-1)?.status === "complete") break;
    }
    expect(latest.thread.at(-1)?.status).toBe("complete");
    expect(latest.thread.filter((item) => item.clientRequestId)).toEqual([latest.thread[0]]);
    expect(await send()).toEqual(latest);
    expect(await api.workbench()).toEqual(latest);
    expect(prepare).toHaveBeenCalledTimes(mode === "agent" ? 1 : 0);
    expect(turns).toHaveLength(1);
    await expect(send("pm")).rejects.toMatchObject({ status: 409 });
    await expect(send("unknown")).rejects.toMatchObject({ status: 409 });
    await expect(api.sendMessage({ text: text.trim() }, consent, id)).rejects.toMatchObject({
      status: 409,
    });
    if (mode === "agent")
      await expect(api.sendMessage({ text }, undefined, id)).rejects.toMatchObject({ status: 403 });
    else
      await expect(api.sendMessage({ text }, id.viewerId, id)).rejects.toMatchObject({
        status: 409,
      });
    await api.sendMessage({ text }, consent, key("different"));
    expect(turns).toHaveLength(2);
  });
}

test("keys require paired valid headers, current authorization and a matching viewer; accounts do not collide", async () => {
  const { app, api, key, request, account, db } = await fixture("full");
  const bob = await account("bob");
  const id = key("shared");
  const data = { text: "alice only" };
  const headers = { "idempotency-key": id.clientRequestId, "x-cobo-viewer": id.viewerId };
  await api.sendMessage(data, undefined, id);
  const init = { method: "POST", body: JSON.stringify(data) };
  const invalid: Record<string, string>[] = [
    { "idempotency-key": id.clientRequestId },
    { "x-cobo-viewer": id.viewerId },
    { ...headers, "idempotency-key": "not valid" },
    { ...headers, "x-cobo-viewer": "" },
  ];
  for (const extra of invalid) {
    const result = await request("/api/messages", {
      ...init,
      headers: { "content-type": "application/json", ...extra },
    });
    expect(result.status).toBe(400);
  }
  expect((await app.request("/api/messages", { ...init, headers })).status).toBe(401);
  expect(
    (
      await request("/api/messages", {
        ...init,
        headers: { ...headers, "sec-fetch-site": "cross-site" },
      })
    ).status,
  ).toBe(403);
  await expect(bob.api.sendMessage(data, undefined, id)).rejects.toMatchObject({ status: 403 });
  await expect(api.addMemory(data, undefined, id)).rejects.toMatchObject({ status: 409 });
  const state = await bob.api.sendMessage({ text: "bob only" }, undefined, bob.key("shared"));
  expect(state.thread[0]).toMatchObject({
    clientRequestId: "shared",
    parts: [{ text: "bob only" }],
  });
  expect(JSON.stringify(state)).not.toContain("alice only");
  expect(db.select().from(writeReceipts).all()).toHaveLength(2);
});

test("receipt failure rolls back the message and decision together; replay never submits another choice", async () => {
  const { api, key, consent, principal, service, db, space } = await fixture("agent");
  const stream = spyOn(space, "stream");
  const card = await service.run(principal, (ctx) => {
    registerDecision(ctx, "source", "block", {
      kind: "decision",
      title: "Ship?",
      options: [
        { id: "yes", label: "Go" },
        { id: "no", label: "Stop" },
      ],
    });
    return ctx.feed.snapshot().decisions[0];
  });
  const action = {
    type: "decision.resolve",
    messageId: card.messageId,
    blockId: card.blockId,
    optionId: "yes",
  } as const;
  const choose = () => api.interact(action, consent, key("answer"));
  db.$client.exec(
    "CREATE TRIGGER reject_receipt BEFORE INSERT ON write_receipts BEGIN SELECT RAISE(ABORT,'busy'); END;",
  );
  await expect(choose()).rejects.toMatchObject({ status: 503 });
  expect((await api.workbench()).decisions[0].status).toBe("pending");
  expect(db.select().from(messages).all()).toHaveLength(1);
  expect(stream).not.toHaveBeenCalled();
  db.$client.exec("DROP TRIGGER reject_receipt");
  const [, state] = await Promise.all([choose(), choose()]);
  expect(state.decisions[0]).toMatchObject({ status: "resolved", optionId: "yes" });
  expect(state.thread[1]).toMatchObject({
    role: "user",
    clientRequestId: "answer",
    parts: [{ text: "Go" }],
  });
  await expect(
    api.interact({ ...action, optionId: "no" }, consent, key("answer")),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    api.interact({ ...action, messageId: "missing" }, consent, key("answer")),
  ).rejects.toMatchObject({ status: 409 });
  await expect(api.interact(action, consent)).rejects.toMatchObject({ status: 409 });
  expect(stream).toHaveBeenCalledTimes(1);
});

test("receipt survives a new runtime on the same WAL database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cobo-reopen-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "db.sqlite");
  const before = await fixture("agent", path);
  const body = { text: "once" };
  const key = before.key("accepted");
  const first = await before.api.sendMessage(body, before.consent, key);
  await before.close();
  const after = await fixture("agent", path);
  const stream = spyOn(after.space, "stream");
  const replay = await after.api.sendMessage(body, after.consent, key);
  expect(replay.thread).toHaveLength(1);
  expect(replay.thread[0]).toMatchObject({ id: first.thread[0].id, clientRequestId: "accepted" });
  expect(stream).not.toHaveBeenCalled();
});

test("offline artifact shortcut delivers once", async () => {
  const { app, close } = createApiRuntime({
    NODE_ENV: "test",
    COBO_AUTH_MODE: "dev",
    COBO_ORIGIN: "http://127.0.0.1:5173",
  });
  cleanups.push(close);
  const login = await app.request("/api/auth/login");
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const api = createCoboClient({
    fetch: async (url, init) => {
      const headers = new Headers(init.headers);
      headers.set("cookie", cookie);
      return app.request(url, { ...init, headers });
    },
  });
  const id = { viewerId: (await api.workbench()).viewer.id, clientRequestId: "demo" };
  const send = () => api.sendMessage({ text: "Deliverables" }, undefined, id);
  const [first, second] = await Promise.all([send(), send()]);
  expect(first.artifacts).toHaveLength(4);
  expect(first.thread.filter((item) => item.role === "user")).toMatchObject([
    { clientRequestId: "demo" },
  ]);
  expect(second).toEqual(first);
});

const member = {
  slug: "writer",
  name: "Writer",
  role: "Editor",
  instructions: "Edit drafts",
  antiJobs: "No publishing",
  avatar: "mint",
} as const;
const schedule = {
  title: "Check tomorrow",
  trigger: { kind: "schedule", cron: "0 8 * * *", timezone: "Asia/Shanghai" },
} as const;

for (const mode of ["agent", "full"] as const) {
  test(`${mode}: lost memory ACK is recovered by entry identity; a replay cannot restore a forgotten memory`, async () => {
    const { api, key, space } = await fixture(mode);
    const write = space.files.write;
    let writes = 0;
    space.files.write = async (input) => {
      await write(input);
      if (input.path.startsWith("bots/pm/memory/") && ++writes === 1)
        throw new Error("connection lost");
    };
    const data = { text: "  Stay\nprecise.  " };
    const add = () => api.addMemory(data, "pm", key("remember"));
    await expect(add()).rejects.toMatchObject({ status: 503 });
    const state = await add();
    expect(writes).toBe(1);
    expect(state.memory).toMatchObject([{ botId: "pm", text: data.text }]);
    await expect(api.addMemory(data, undefined, key("remember"))).rejects.toMatchObject({
      status: 409,
    });
    await api.forgetMemory(state.memory[0].id, "pm");
    expect((await add()).memory).toEqual([]);
    expect(writes).toBe(2);
  });

  test(`${mode}: creating and running a schedule commit once, including retries while the member is busy`, async () => {
    const { api, key, consent, space } = await fixture(mode);
    const submit = spyOn(space, "submit");
    const cron = spyOn(space, "createCronJob");
    const create = () => api.createLoop(schedule, consent, key("schedule"));
    const [state, replay] = await Promise.all([create(), create()]);
    expect(state.loops).toHaveLength(1);
    expect(replay).toEqual(state);
    const loop = state.loops[0];
    await expect(
      api.createLoop({ ...schedule, botId: "missing" }, consent, key("schedule")),
    ).rejects.toMatchObject({ status: 409 });
    const run = () => api.runLoop(loop.id, consent, key("run"));
    const [started, retried] = await Promise.all([run(), run()]);
    expect(started.loops[0].lastRun?.status).toBe("submitted");
    expect(retried).toEqual(started);
    await api.updateLoop(loop.id, { enabled: false }, consent);
    const release = Promise.withResolvers<void>();
    cleanups.push(() => release.resolve());
    space.stream = async function* (input) {
      input.onAccepted!("busy");
      await release.promise;
      yield { turnId: "busy", done: true, text: "Done" };
    };
    const active = await api.sendMessage({ text: "Hold" }, consent, key("active"));
    expect(await run()).toEqual(active);
    expect(
      await api.createLoop(
        { ...schedule, title: " Check tomorrow ", botId: "cos" },
        consent,
        key("schedule"),
      ),
    ).toEqual(active);
    await expect(api.runLoop(loop.id, consent, key("schedule"))).rejects.toMatchObject({
      status: 409,
    });
    if (mode === "agent")
      await expect(api.createLoop(schedule, consent, key("other"))).rejects.toMatchObject({
        status: 409,
      });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(cron).toHaveBeenCalledTimes(1);
  });
}

for (const mode of ["agent", "full", "direct"] as const) {
  test(`${mode}: keyed member registration never provisions a second set of sessions`, async () => {
    const { api, key, space } = await fixture(mode);
    const sessions = spyOn(space, "createSession");
    const create = () => api.createBot(member, key("member"));
    const [first, second] = await Promise.all([create(), create()]);
    expect(first.bots?.find((item) => item.slug === member.slug)).toMatchObject(member);
    expect(second).toEqual(first);
    const latest = await api.updateBot(member.slug, { name: "Editor" });
    expect(await create()).toEqual(latest);
    await expect(
      api.createBot({ ...member, slug: "reporter" }, key("member")),
    ).rejects.toMatchObject({ status: 409 });
    expect(sessions).toHaveBeenCalledTimes(mode === "direct" ? 1 : 2);
  });
}

test("used keys reject missing replacement targets without bypassing authentication or ownership", async () => {
  const { api, key, consent, space, db } = await fixture("agent");
  const id = key("original");
  const state = await api.createLoop(schedule, consent, key("create"));
  const loopId = state.loops[0].id;
  const submit = spyOn(space, "submit");
  await api.runLoop(loopId, consent, id);
  const input = { botId: "unknown", text: "Different" };
  await expect(api.sendMessage(input, undefined, id)).rejects.toMatchObject({ status: 403 });
  await expect(api.runLoop("missing", consent, { ...id, viewerId: "other" })).rejects.toMatchObject(
    { status: 403 },
  );
  for (const send of [
    (k?: typeof id) => api.sendMessage(input, consent, k),
    (k?: typeof id) =>
      api.interact(
        { type: "decision.resolve", messageId: "missing", blockId: "pick", optionId: "go" },
        consent,
        k,
      ),
    (k?: typeof id) => api.createLoop({ ...schedule, botId: "unknown" }, consent, k),
    (k?: typeof id) => api.addMemory({ text: "A rule" }, "unknown", k),
    (k?: typeof id) => api.runLoop("missing", consent, k),
  ]) {
    await expect(send(id)).rejects.toMatchObject({ status: 409 });
    await expect(send(key("fresh"))).rejects.toMatchObject({ status: 404 });
    await expect(send()).rejects.toMatchObject({ status: 404 });
  }
  db.$client.query("DELETE FROM loops WHERE id = ?").run(loopId);
  await expect(api.runLoop(loopId, consent, id)).rejects.toMatchObject({ status: 404 });
  expect(submit).toHaveBeenCalledTimes(1);
});

test("full member recovery verifies both managed files even after setup cached a repair", async () => {
  const { api, key, space, db } = await fixture("full");
  const create = () => api.createBot(member, key("member"));
  const sessions = spyOn(space, "createSession");
  const role = "bots/writer/AGENTS.md";
  const memory = "bots/writer/memory/entries.json";
  const { read, write } = space.files;
  let blocked: string | undefined = role;
  const missing = new Set<string>();
  space.files.read = async (path) => (missing.has(path) ? null : read(path));
  space.files.write = async (input) => {
    if (input.path === blocked) throw new Error("file write unavailable");
    await write(input);
    missing.delete(input.path);
  };
  await expect(create()).rejects.toMatchObject({ status: 503 });
  expect(await read(role)).toBeNull();
  blocked = memory;
  await expect(create()).rejects.toMatchObject({ status: 503 });
  expect(await read(memory)).toBeNull();
  blocked = undefined;
  await api.workbench();
  expect((await read(role))?.content).toContain(member.instructions);
  expect((await read(memory))?.content).toBe("[]\n");
  missing.add(role);
  missing.add(memory);
  blocked = memory;
  await expect(create()).rejects.toMatchObject({ status: 503 });
  expect(db.select().from(writeReceipts).get()?.pendingId).toBeString();
  blocked = undefined;
  const recovered = await create();
  expect(recovered.bots?.filter(({ slug }) => slug === member.slug)).toMatchObject([member]);
  expect(missing.size).toBe(0);
  expect(db.select().from(writeReceipts).get()?.pendingId).toBeNull();
  expect(await create()).toEqual(recovered);
  expect(sessions).toHaveBeenCalledTimes(2);
});

test("a rejected memory version can retry the same intent without a second append", async () => {
  const { api, key, space } = await fixture("agent");
  const write = space.files.write;
  const add = () => api.addMemory({ text: "A rule" }, undefined, key("rule"));
  space.files.write = async () => {
    throw new HttpError("rejected", 409, null);
  };
  await expect(add()).rejects.toMatchObject({ status: 409 });
  space.files.write = write;
  expect((await add()).memory).toMatchObject([{ text: "A rule" }]);
  expect((await add()).memory).toHaveLength(1);
});

test("lost role and trigger write acknowledgements recover the same member and hook", async () => {
  const { api, key, consent, space } = await fixture("agent");
  const sessions = spyOn(space, "createSession");
  const write = space.files.write;
  const lost: string[] = [];
  space.files.write = async (input) => {
    await write(input);
    if (input.path === "bots/writer/ROLE.md" || input.path.startsWith(".cohub/hooks/trigger-")) {
      lost.push(input.path);
      throw new Error("lost ACK");
    }
  };
  const create = () => api.createBot(member, key("writer"));
  await expect(create()).rejects.toMatchObject({ status: 503 });
  expect((await create()).bots?.find((bot) => bot.slug === member.slug)).toMatchObject(member);
  const loop = () =>
    api.createLoop(
      { title: "Files", trigger: { kind: "change", source: "memory" } },
      consent,
      key("files"),
    );
  await expect(loop()).rejects.toMatchObject({ status: 503 });
  const state = await loop();
  expect(state.loops).toHaveLength(1);
  expect(lost).toEqual(["bots/writer/ROLE.md", `.cohub/hooks/trigger-${state.loops[0].id}.yml`]);
  expect(sessions).toHaveBeenCalledTimes(2);
});

test("ambiguous remote creation and submission failures are not executed again or reported as success", async () => {
  const { api, key, space } = await fixture("full");
  const { createSession, createCronJob, submit } = space;
  const sessions = spyOn(space, "createSession").mockImplementation(async (role) => {
    await createSession(role);
    throw new Error("lost session response");
  });
  const cron = spyOn(space, "createCronJob").mockImplementation(async (input) => {
    await createCronJob(input);
    throw new Error("lost cron response");
  });
  const submissions = spyOn(space, "submit").mockImplementation(async (input) => {
    await submit(input);
    throw new Error("lost submission response");
  });
  const hooks = () =>
    api.createLoop(
      { title: "Files", trigger: { kind: "change", source: "memory" } },
      undefined,
      key("hook"),
    );
  const [first, second] = await Promise.all([hooks(), hooks()]);
  expect(first.loops).toHaveLength(1);
  expect(second).toEqual(first);
  for (const send of [
    () => api.createBot(member, key("lost_member")),
    () => api.createLoop(schedule, undefined, key("lost_schedule")),
    () => api.runLoop(first.loops[0].id, undefined, key("lost_run")),
  ]) {
    await expect(send()).rejects.toMatchObject({ status: 503 });
    await expect(send()).rejects.toMatchObject({ status: 503 });
  }
  expect(sessions).toHaveBeenCalledTimes(1);
  expect(cron).toHaveBeenCalledTimes(1);
  expect(submissions).toHaveBeenCalledTimes(1);
});
