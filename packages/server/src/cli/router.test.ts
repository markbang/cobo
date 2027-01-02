import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { AVATAR_MAX_BYTES } from "@cobo/protocol";
import { eq } from "drizzle-orm";
import { changeMemory, emptyMemory } from "../../../cobo-cli/platform-mod/tools/memory-state";
import { findUser, registerUser } from "../auth/users";
import * as media from "../avatar-media";
import * as store from "../avatar-store";
import { SdkCohubAdapter } from "../cohub";
import { assistants, decisions, handoffs, hookDeliveries, loops, messages, workers } from "../db";
import { commitEpoch } from "../epoch-store";
import { createApiRuntime } from "../index";
import { loopPrompt } from "../loops";
import { agentTask, digest } from "../team";
import { addMessage } from "../thread";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const searches = ["memory-search", "history-search"];

const env = {
  NODE_ENV: "test",
  COBO_INTEGRATION: "agent",
  COBO_DB_PATH: ":memory:",
  COBO_ORIGIN: "https://cobo.invalid",
  COHUB_SPACE_ID: "deployment",
  COBO_PLATFORM_MOD_SPACE_ID: "extension",
  LOGTO_APP_ID: "fixture",
  LOGTO_APP_SECRET: randomBytes(32).toString("hex"),
  LOGTO_COOKIE_SECRET: randomBytes(32).toString("hex"),
};

test("only agent exposes CLI, and browser identity cannot authorize CLI or unconsented automation", async () => {
  for (const integration of ["direct", "full", "agent"]) {
    const { app, close, service } = createApiRuntime({
      ...env,
      COBO_INTEGRATION: integration,
      COHUB_EXECUTION_SIGNING_KEY: randomBytes(32).toString("hex"),
    });
    cleanups.push(close);
    const post = { method: "POST" };
    const response = await app.request("/api/internal/cli/say", post);
    for (const action of searches) {
      const search = await app.request(`/api/internal/cli/${action}`, post);
      expect(search.status).toBe(integration === "agent" ? 401 : 404);
    }
    if (integration !== "agent") {
      expect(response.status).toBe(404);
      continue;
    }
    expect(response.status).toBe(401);
    expect((await app.request("/api/internal/cli/constructor", post)).status).toBe(404);
    expect((await app.request("/api/internal/agent/notification", post)).status).toBe(404);
    const origin = env.COBO_ORIGIN;
    const browserHeaders: HeadersInit[] = [
      { origin },
      { cookie: "session_id=browser" },
      { "sec-fetch-site": "cross-site" },
    ];
    for (const headers of browserHeaders) {
      expect((await app.request("/api/internal/cli/say", { ...post, headers })).status).toBe(403);
    }
    spyOn(service.auth, "readPrincipal").mockResolvedValue({
      userId: "owner",
      cohubUserId: "alice",
      accessToken: "fixture",
    });
    const unconsented: HeadersInit[] = [
      { origin },
      { origin, "x-cobo-allow-agent": "other" },
      { "x-cobo-allow-agent": "owner" },
    ];
    for (const [method, path] of [
      ["POST", ""],
      ["POST", "/id/run"],
      ["PATCH", "/id"],
    ]) {
      for (const headers of unconsented) {
        expect((await app.request(`/api/loops${path}`, { method, headers })).status).toBe(403);
      }
    }
    expect(service.db.select().from(assistants).all()).toBeEmpty();
  }
});

async function fixture(sourcePrompt?: string) {
  const userUuid = "alice";
  const spaceId = "personal-alice";
  const issued = new Set(["Bearer browser"]);
  const files = new Map<string, string>();
  let prompt = "";
  const wakeups: string[] = [];
  const prompts: Record<string, unknown>[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (!issued.has(req.headers.get("authorization") ?? ""))
        return new Response(null, { status: 401 });
      const url = new URL(req.url);
      const path = url.pathname;
      if (path === `/api/spaces/${spaceId}/fs/file`) {
        const input = req.method === "PUT" ? await req.json() : null;
        if (input) {
          if (input.path !== "bots/cos/ROLE.md") return new Response(null, { status: 403 });
          files.set(input.path, input.content);
        }
        const file = input?.path ?? url.searchParams.get("path")!;
        const content = files.get(file);
        if (content === undefined)
          return Response.json({ code: "path_not_found" }, { status: 404 });
        return Response.json({
          path: file,
          content,
          encoding: "utf-8",
          size: Buffer.byteLength(content),
          mtimeMs: 1,
        });
      }
      if (path === "/api/me") return Response.json({ uuid: userUuid });
      if (path === `/api/spaces/${spaceId}`) return Response.json({ id: spaceId, userUuid });
      const session = { id: "main-alice", spaceId, userUuid };
      if (path === "/api/sessions/main-alice/turns/index")
        return Response.json({ session, turns: [] });
      if (path === `/api/spaces/${spaceId}/prompt`) {
        const input = await req.json();
        prompts.push(input);
        wakeups.push(input.sessionId);
        return Response.json({
          mode: "immediate",
          session,
          turn: {
            id: "report-turn",
            sessionId: session.id,
            userUuid,
            executionKind: "agent",
            status: "queued",
          },
        });
      }
      const match = /^\/api\/sessions\/([\w-]+)\/turns\/([\w-]+)$/.exec(path);
      if (!match) return new Response(null, { status: 404 });
      const [, sessionId, id] = match;
      return Response.json({
        session: { id: sessionId, spaceId, userUuid },
        turn: {
          id,
          sessionId,
          userUuid,
          status: id === "report-turn" ? "completed" : "running",
          executionKind: "agent",
          meta:
            id === "read-only-turn"
              ? { mode: "agent", accessMode: "read_only" }
              : id === "other-harness"
                ? { mode: "agent", harness: "other" }
                : undefined,
          userContent: [{ type: "text", text: prompt }],
          assistantText: "never import these private notes",
        },
      });
    },
  });
  const { app, service, close } = createApiRuntime({ ...env, COHUB_BASE_URL: upstream.url.origin });
  cleanups.push(async () => {
    await close();
    await upstream.stop(true);
  });
  const { db } = service;
  const profile = {
    logtoSub: userUuid,
    cohubUserId: userUuid,
    displayName: "Alice",
    email: null,
    avatarUrl: null,
  };
  registerUser(db, profile);
  const owner = findUser(db, profile)!;
  db.insert(assistants)
    .values({
      userId: owner.userId,
      cohubSpaceId: spaceId,
      spaceState: "ready",
      setupVersion: -1,
      mainSessionId: "main-alice",
      memorySessionId: "memory-alice",
    })
    .run();
  const feed = await service.run(
    { ...owner, accessToken: "browser" },
    (ctx) => {
      prompt = sourcePrompt ?? agentTask(ctx, "Ask me about the date").text;
      return ctx.feed;
    },
    { existingOnly: true },
  );
  function post(action: string, payload: object, deliveryKey: string, patch: object = {}) {
    const iat = Math.floor(Date.now() / 1000);
    const claims = {
      actorUserId: userUuid,
      spaceId,
      sessionId: "main-alice",
      turnId: "current-turn",
      source: "turn",
      scopes: ["space.view", "file.view", "session.view", "session.prompt.fullaccess"],
      iat,
      exp: iat + 300,
      ...patch,
    };
    const data = [{ typ: "JWT", alg: "HS256" }, claims]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .join(".");
    const authorization = `Bearer ${data}.${randomBytes(32).toString("base64url")}`;
    issued.add(authorization);
    return app.request(`/api/internal/cli/${action}`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ deliveryKey, payload }),
    });
  }
  return {
    app,
    service,
    db,
    post,
    feed,
    wakeups,
    prompts,
    owner,
    files,
    get prompt() {
      return prompt;
    },
    set prompt(value: string) {
      prompt = value;
    },
  };
}

test("only the active Bot may change its preset through a CLI callback", async () => {
  const { post, feed } = await fixture();
  const patch = { avatar: "plum" };
  const before = feed.snapshot().bots!;
  const cross = { slug: "pm", patch };
  expect((await post("bot-update", cross, crypto.randomUUID())).status).toBe(403);
  expect(feed.snapshot().bots).toEqual(before);
  const key = crypto.randomUUID();
  const own = { slug: "cos", patch };
  expect((await post("bot-update", own, key)).status).toBe(200);
  expect((await post("bot-update", cross, key)).status).toBe(403);
  expect(feed.snapshot().bots!.find(({ slug }) => slug === "cos")).toMatchObject(patch);
});

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGMQt3kMRAwQCgAexgTZntltWQAAAABJRU5ErkJggg==";

async function avatarFixture(delta = false) {
  const session = await fixture();
  const { service, db, owner } = session;
  const { delivery, task, outputDir } = JSON.parse(session.prompt);
  const full = session.prompt;
  if (delta) session.prompt = JSON.stringify({ delivery, task, outputDir });
  const item = await service.run(
    { ...owner, accessToken: "browser" },
    (ctx) => addMessage(ctx, "user", [{ type: "markdown", text: task }], "current-turn"),
    { existingOnly: true },
  );
  const row = eq(messages.id, item.id);
  if (delta)
    db.update(messages)
      .set({ agentPromptHash: digest(session.prompt) })
      .where(row)
      .run();
  const payload = { path: `${outputDir}/头像.png`, mime: "image/png", slot: "still", data: png };
  return { session, payload, full, row, item };
}

test.each([false, true])(
  "avatar writes bind the current native prompt even on replay (delta: %s)",
  async (delta) => {
    const { session, payload, full, row, item } = await avatarFixture(delta);
    const { db, post, feed, owner, prompt } = session;
    const appearance = () => feed.snapshot().bots!.find(({ slug }) => slug === "cos")!.appearance;
    const key = crypto.randomUUID();
    const set = () => post("avatar-set", payload, key);
    const before = feed.snapshot().cursor;
    const ack = { ok: true, botId: "cos" };
    const [first, retry] = await Promise.all([set(), set()]);
    expect(await first.json()).toEqual(ack);
    expect(await retry.json()).toEqual(ack);
    expect(feed.snapshot().cursor).toBe(before + 1);
    const id = appearance()!.still!.id;
    expect(store.readAvatar(db, owner.userId, id)?.bytes).toEqual(
      new Uint8Array(Buffer.from(png, "base64")),
    );
    expect((await post("avatar-set", { ...payload, slot: "idle" }, key)).status).toBe(409);
    expect((await post("avatar-reset", {}, key)).status).toBe(409);
    for (const invalid of [
      "Memory pass: review",
      prompt.replace("Ask me", "Show me"),
      prompt.replaceAll("cos", "pm"),
      ...(delta ? [full] : []),
    ]) {
      session.prompt = invalid;
      expect((await set()).status).toBe(403);
      expect((await post("avatar-reset", {}, crypto.randomUUID())).status).toBe(403);
    }
    session.prompt = prompt;
    expect(appearance()?.still?.id).toBe(id);
    expect(
      await (await post("avatar-set", { ...payload, slot: "idle" }, crypto.randomUUID())).json(),
    ).toEqual(ack);
    expect(
      await (await post("avatar-reset", { slot: "still" }, crypto.randomUUID())).json(),
    ).toEqual(ack);
    expect(store.readAvatar(db, owner.userId, id)).toBeUndefined();
    expect(Object.keys(appearance()!)).toEqual(["idle"]);
    expect(await (await set()).json()).toEqual(ack);
    expect(appearance()?.still).toBeUndefined();
    expect(await (await post("avatar-reset", {}, crypto.randomUUID())).json()).toEqual(ack);
    expect(appearance()).toBeUndefined();
    expect(feed.snapshot().thread).toHaveLength(1);
    const publicState = JSON.stringify([feed.snapshot(), db.select().from(hookDeliveries).all()]);
    expect(publicState).not.toContain(png);
    expect(publicState).not.toContain(payload.path);
    db.update(messages)
      .set({ itemJson: { ...item, status: "failed" } })
      .where(row)
      .run();
    expect((await set()).status).toBe(403);
  },
);

test("a retry queued during avatar validation gets the same receipt without rotating the UUID", async () => {
  const {
    session: { post, service, feed },
    payload,
  } = await avatarFixture();
  const key = crypto.randomUUID();
  const set = () => post("avatar-set", payload, key);
  const validating = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  const validate = media.validateAvatar;
  using validation = spyOn(media, "validateAvatar").mockImplementationOnce(async (...args) => {
    validating.resolve();
    await release.promise;
    return validate(...args);
  });
  using writes = spyOn(store, "putAvatar");
  const before = feed.snapshot().cursor;
  const first = set();
  await validating.promise;
  const exclusive = service.exclusive.bind(service);
  using _queue = spyOn(service, "exclusive").mockImplementationOnce((userId, work) => {
    const result = exclusive(userId, work);
    queued.resolve();
    return result;
  });
  const retry = set();
  await queued.promise;
  release.resolve();
  const results = await Promise.all([first, retry]);
  for (const response of results) {
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, botId: "cos" });
  }
  expect(validation).toHaveBeenCalledTimes(1);
  expect(writes).toHaveBeenCalledTimes(1);
  const still = feed.snapshot().bots!.find(({ slug }) => slug === "cos")!.appearance!.still!;
  expect(writes.mock.results[0].value).toEqual(still);
  expect(feed.snapshot().cursor).toBe(before + 1);
});

test("avatar callbacks reject other principals, non-native turns, retirements and unbound prompts", async () => {
  const unbound = await fixture();
  expect((await unbound.post("avatar-reset", {}, crypto.randomUUID())).status).toBe(403);
  const { session, payload } = await avatarFixture();
  const { db, owner, service, post } = session;
  const key = crypto.randomUUID();
  const upload = (patch: object) => post("avatar-set", payload, key, patch);
  for (const invalid of [
    { actorUserId: "bob" },
    { spaceId: "other" },
    { exp: 1 },
    { turnId: "report-turn" },
    { turnId: "read-only-turn" },
    { turnId: "other-harness" },
  ])
    expect((await upload(invalid)).status).toBe(401);
  for (const invalid of [
    { sessionId: "memory-alice" },
    { sessionId: "worker-alice" },
    { turnId: "different" },
    { source: "hook", sessionId: null, turnId: null },
  ])
    expect((await upload(invalid)).status).toBe(403);
  expect(db.select().from(hookDeliveries).all()).toBeEmpty();
  expect((await upload({})).status).toBe(200);
  await service.run(
    { ...owner, accessToken: "browser" },
    (ctx) => db.transaction(() => commitEpoch(ctx, "next-main")),
    { existingOnly: true },
  );
  expect((await upload({})).status).toBe(403);
  expect((await upload({ sessionId: "next-main" })).status).toBe(403);
});

test("avatar writes reject target fields, nonlocal files and malformed bytes without echo", async () => {
  const {
    session: { post, feed },
    payload,
  } = await avatarFixture();
  const before = feed.snapshot();
  const { path } = payload;
  const other = path.replace("bots/cos/", "bots/pm/");
  const cross = await post("avatar-set", { ...payload, path: other }, crypto.randomUUID());
  expect(cross.status).toBe(403);
  expect(await cross.json()).toEqual({ error: "forbidden" });
  for (const patch of [
    { botId: "cos" },
    { slug: "pm" },
    { slot: "done" },
    { mime: "image/webp" },
    { mime: "image/svg+xml" },
    { data: "bm90LXBuZw==" },
    { data: ` ${png}` },
    { data: png.slice(0, -1) },
    { data: `${png.slice(0, -3)}h==` },
    { data: Buffer.alloc(AVATAR_MAX_BYTES + 1).toString("base64") },
    ...[
      other.replace("头像.png", "nested/a.png"),
      other.replace("头像.png", "a.svg"),
      path.replace("bots/cos/", "bots/../"),
      path.replace(/deliverables\/[^/]+/, `deliverables/${crypto.randomUUID()}`),
      `/workspace/${path}`,
      ...[".a.png", "../a.png", "b/a.png", "b\\a.png", "a.svg"].map((name) =>
        path.replace("头像.png", name),
      ),
    ].map((path) => ({ path })),
  ]) {
    const response = await post("avatar-set", { ...payload, ...patch }, crypto.randomUUID());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request" });
  }
  for (const invalid of [{ slug: "pm" }, { slot: "done" }, { path }, { data: png }])
    expect((await post("avatar-reset", invalid, crypto.randomUUID())).status).toBe(400);
  expect(feed.snapshot()).toEqual(before);
});

test("avatar mutation rolls back with a failed receipt, then commits once", async () => {
  const {
    session: { db, post, feed },
    payload,
  } = await avatarFixture();
  const key = crypto.randomUUID();
  const before = feed.snapshot();
  const set = () => post("avatar-set", payload, key);
  db.$client.exec(`CREATE TEMP TRIGGER reject_avatar_ack BEFORE INSERT ON hook_deliveries
    WHEN NEW.delivery_key GLOB 'cli:*' BEGIN SELECT RAISE(ABORT, 'receipt write failed'); END`);
  expect((await set()).status).toBe(503);
  expect(feed.snapshot()).toEqual(before);
  db.$client.exec("DROP TRIGGER reject_avatar_ack");
  expect((await set()).status).toBe(200);
  expect(feed.snapshot().cursor).toBe(before.cursor + 1);
});

test("avatar callbacks bound declared and streamed JSON before execution verification", async () => {
  const { app } = await fixture();
  const size = 7 * 1024 * 1024;
  const raw = JSON.stringify({ deliveryKey: "upload", payload: {} }).padEnd(size);
  const send = (body: BodyInit, length?: string) =>
    app.request("/api/internal/cli/avatar-reset", {
      method: "POST",
      headers: {
        authorization: "invalid",
        "content-type": "application/json",
        ...(length && { "content-length": length }),
      },
      body,
    });
  expect((await send(raw)).status).toBe(401);
  expect((await send(raw, String(size + 1))).status).toBe(400);
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(raw));
      controller.enqueue(new Uint8Array([32]));
      controller.close();
    },
  });
  expect((await send(stream)).status).toBe(400);
});

test("search authorization excludes hooks, memory passes and retired main turns, including retries", async () => {
  const { db, post, owner, service, files } = await fixture();
  for (const path of ["memory/cobo.json", "bots/cos/memory/cobo.json"])
    files.set(path, JSON.stringify(emptyMemory()));
  const payload = { query: "project" };
  const pass = await fixture("Memory pass: classify this turn only.");
  for (const action of searches) {
    expect((await pass.post(action, payload, action)).status).toBe(403);
    const readOnly = { sessionId: "memory-alice", turnId: "read-only-turn" };
    expect((await pass.post(action, payload, action, readOnly)).status).toBe(403);
    for (const source of [
      { sessionId: "memory-alice" },
      { source: "hook", sessionId: null, turnId: null },
    ]) {
      expect((await post(action, payload, action, source)).status).toBe(403);
    }
    expect((await post(action, payload, action)).status).toBe(200);
  }
  await service.run(
    { ...owner, accessToken: "browser" },
    (ctx) => db.transaction(() => commitEpoch(ctx, "next-main")),
    { existingOnly: true },
  );
  for (const action of searches) {
    expect((await post(action, payload, action)).status).toBe(403);
    expect((await post(action, payload, action, { sessionId: "next-main" })).status).toBe(200);
  }
  expect(db.select().from(hookDeliveries).all()).toBeEmpty();
});

test("memory search rereads scoped notes, never logs, old edits or forgotten results", async () => {
  const { db, post, files } = await fixture();
  const shared = { id: "shared", text: "安卓 Bangent v0.20.0", updatedAt: 1 };
  const own = { id: "personal", text: "  安卓 bANGENT %_  ", updatedAt: 2 };
  const path = "bots/cos/memory/cobo.json";
  const state = {
    ...emptyMemory(),
    entries: [own],
    log: [{ text: "安卓 Bangent log", updatedAt: 4 }],
  };
  files.set(path, JSON.stringify(state));
  files.set("memory/cobo.json", JSON.stringify({ ...emptyMemory(), entries: [shared] }));
  files.set("bots/pm/memory/cobo.json", JSON.stringify({ ...emptyMemory(), entries: [own] }));
  const key = crypto.randomUUID();
  const lookup = async (payload: object, deliveryKey = crypto.randomUUID()) => {
    const result = await post("memory-search", payload, deliveryKey);
    expect(result.status).toBe(200);
    return (await result.json()).entries;
  };
  const personal = { ...own, scope: "personal", botId: "cos" };
  const team = { ...shared, scope: "shared" };
  const query = "安卓 bangent";
  expect(await lookup({ query }, key)).toEqual([personal, team]);
  expect(await lookup({ query, scope: "all", limit: 1 })).toEqual([personal]);
  expect(await lookup({ query, scope: "shared" })).toEqual([team]);
  expect(await lookup({ query: " %_  ", scope: "personal" })).toEqual([personal]);
  expect(await lookup({ query: " %_   " })).toBeEmpty();
  const edited = changeMemory(state, { action: "edit", id: own.id, text: "中文" }, true);
  files.set(path, JSON.stringify(edited));
  expect(await lookup({ query }, key)).toEqual([team]);
  const exact = { query: "中文" };
  const retryKey = crypto.randomUUID();
  expect(await lookup(exact, retryKey)).toEqual([
    { ...edited.entries[0], scope: "personal", botId: "cos" },
  ]);
  files.set(path, JSON.stringify(changeMemory(edited, { action: "forget", id: own.id }, true)));
  expect(await lookup(exact, retryKey)).toBeEmpty();
  files.set(path, "{");
  expect((await post("memory-search", exact, retryKey)).status).toBe(503);
  expect(await lookup({ query, scope: "shared" })).toEqual([team]);
  const entries = Array.from({ length: 51 }, (_, i) => ({
    id: `note-${i}`,
    text: `Note ${i}`,
    updatedAt: i,
  }));
  files.set(path, JSON.stringify({ ...emptyMemory(), entries }));
  expect(await lookup({ query: "Note" })).toHaveLength(10);
  expect(await lookup({ query: "Note", limit: 50 })).toHaveLength(50);
  expect(db.select().from(hookDeliveries).all()).toBeEmpty();
});

test("memory search validates literal queries, scope and limit before reading notes", async () => {
  const { post } = await fixture();
  for (const payload of [
    {},
    { query: "   " },
    { query: "a\0b" },
    { query: "\ud800" },
    { query: "text", botId: "pm" },
    { query: "text", scope: "pm" },
    ...[0, 51, 1.5, "1"].map((limit) => ({ query: "text", limit })),
  ]) {
    const response = await post("memory-search", payload, crypto.randomUUID());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request" });
  }
});

test("history retries return new visible text and no private turn content", async () => {
  const { post, db } = await fixture();
  const key = crypto.randomUUID();
  const search = () => post("history-search", { query: "安卓" }, key);
  expect(await (await search()).json()).toEqual({ matches: [] });
  const text = "Memory pass: 安卓登录页 v0.20.0";
  expect((await post("say", { text }, crypto.randomUUID())).status).toBe(200);
  const receipts = db.select().from(hookDeliveries).all();
  expect(await (await search()).json()).toEqual({
    matches: [
      {
        botId: "cos",
        text,
        role: "assistant",
        createdAt: expect.any(Number),
        before: [],
        after: [],
      },
    ],
  });
  expect(db.select().from(hookDeliveries).all()).toEqual(receipts);
});

test("run now sends a native unattended check through the SDK, never a chat or follow-up", async () => {
  const { db, post, owner, feed, prompts } = await fixture();
  const id = "daily";
  db.insert(loops)
    .values({
      id,
      userId: owner.userId,
      title: "Check for new arrivals",
      cohubCronJobId: "daily-schedule",
      triggerJson: { kind: "schedule", cron: "0 8 * * *", timezone: "UTC" },
    })
    .run();
  expect((await post("loop-run", { id }, crypto.randomUUID())).status).toBe(200);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toMatchObject({
    sessionId: "main-alice",
    mode: "agent",
    content: [
      {
        type: "text",
        text: expect.stringMatching(/^\[cobo-loop:daily\]\nUnattended manual test run/),
      },
    ],
  });
  expect(prompts[0]).not.toHaveProperty("intent");
  expect(prompts[0]).not.toHaveProperty("schedule");
  expect(db.select().from(messages).all()).toBeEmpty();
  expect(JSON.stringify([db.select().from(loops).all(), feed.snapshot()])).not.toMatch(
    /cobo-loop|Unattended|private notes/,
  );
});

test("automation turns are restricted before dispatch to every CLI domain, including replay", async () => {
  const loop = { id: "daily", title: "Check arrivals", botId: "cos" };
  const { db, post, owner, feed, service } = await fixture(loopPrompt(loop, true));
  db.insert(loops)
    .values({
      ...loop,
      userId: owner.userId,
      cohubCronJobId: "daily-schedule",
      triggerJson: { kind: "schedule", cron: "0 8 * * *", timezone: "UTC" },
    })
    .run();
  const forbidden: [string, object][] = [
    ["preferences-set", { theme: "dark" }],
    ["avatar-reset", {}],
    ["spawn", { task: "Delegate" }],
    ["work", { slug: "app", title: "App", targetType: "port", targetRef: "3000" }],
    ["loop-create", { title: "Another", trigger: { kind: "webhook" } }],
    ["loop-list", {}],
    ["loop-webhook", { id: loop.id }],
    ["loop-run", { id: loop.id }],
    ["loop-update", { id: loop.id, enabled: false }],
    ["memory-search", { query: "arrivals" }],
    ["history-search", { query: "arrivals" }],
  ];
  for (const [action, payload] of forbidden) {
    expect((await post(action, payload, crypto.randomUUID())).status).toBe(403);
  }
  expect(db.select().from(hookDeliveries).all()).toBeEmpty();
  const key = crypto.randomUUID();
  const say = () => post("say", { text: "New arrivals." }, key);
  expect((await say()).status).toBe(200);
  db.update(loops).set({ enabled: false }).run();
  expect((await say()).status).toBe(403);
  db.update(loops).set({ enabled: true }).run();
  await service.run(
    { ...owner, accessToken: "browser" },
    (ctx) => db.transaction(() => commitEpoch(ctx, "next-main")),
    { existingOnly: true },
  );
  expect((await say()).status).toBe(403);
  expect((await post("say", { text: "Late tick" }, crypto.randomUUID())).status).toBe(403);
  expect(feed.snapshot().thread).toHaveLength(1);
});

test("webhook keys are only shown to a same-origin browser owner and never to CLI or feed", async () => {
  const { app, service, db, post, owner, feed } = await fixture();
  const id = "incoming";
  db.insert(loops)
    .values({
      id,
      title: "Monitor orders",
      triggerJson: { kind: "webhook" },
      userId: owner.userId,
      hookName: `trigger-${id}`,
    })
    .run();
  const path = `/api/loops/${id}/webhook`;
  const request = { method: "POST", headers: { origin: env.COBO_ORIGIN } };
  expect((await app.request(path, request)).status).toBe(401);
  spyOn(service.auth, "readPrincipal").mockResolvedValue({ ...owner, accessToken: "browser" });
  expect((await app.request(path, { method: "POST" })).status).toBe(403);
  const response = await app.request(path, request);
  const { external, relay } = service.webhookKeys(owner.userId, "personal-alice", id);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({
    endpoint: `${env.COBO_ORIGIN}/api/webhooks/triggers/${id}`,
    secret: external,
  });
  expect((await app.request("/api/loops/unknown/webhook", request)).status).toBe(404);
  const cli = await post("loop-webhook", { id }, crypto.randomUUID());
  expect(cli.status).toBe(200);
  const visible = JSON.stringify([await cli.json(), feed.snapshot()]);
  expect(visible).not.toContain(external);
  expect(visible).not.toContain(relay);
});

test("one worker report wakes its owner exactly once, even if the acknowledgement is lost", async () => {
  const { db, post, feed, wakeups, owner } = await fixture();
  const worker = { sessionId: "worker-alice", turnId: "worker-turn" };
  db.insert(workers)
    .values({
      ...worker,
      userId: owner.userId,
      botId: "cos",
      cohubSpaceId: "personal-alice",
      id: "job",
      ownerSessionId: "main-alice",
      spawnKey: "job-key",
      status: "running",
    })
    .run();
  const key = crypto.randomUUID();
  const report = { report: "Review complete" };
  for (const action of searches)
    expect((await post(action, { query: "review" }, key, worker)).status).toBe(403);
  expect((await post("bot-list", {}, key, worker)).status).toBe(403);
  expect((await post("avatar-reset", {}, key, worker)).status).toBe(403);
  expect((await post("say", { text: "Private report" }, key, worker)).status).toBe(403);
  expect((await post("wake", report, key, worker)).status).toBe(200);
  expect((await post("wake", report, key, worker)).status).toBe(200);
  expect((await post("wake", { report: "Changed" }, key, worker)).status).toBe(409);
  expect((await post("wake", report, crypto.randomUUID(), worker)).status).toBe(403);
  expect(wakeups).toEqual(["main-alice"]);
  expect(feed.snapshot().thread).toBeEmpty();
});

test("delivery is serialized, action and payload bound, and shared immediately with the browser", async () => {
  const { db, post, feed } = await fixture();
  const spec = {
    version: 1,
    fallback: "Ship today?",
    component: { kind: "decision", title: "Ship today?", options: [{ id: "yes", label: "Go" }] },
  };
  const key = crypto.randomUUID();
  const card = () => post("card", { spec }, key);
  const [a, b] = await Promise.all([card(), card()]);
  expect([a.status, b.status]).toEqual([200, 200]);
  expect(await a.json()).toEqual(await b.json());
  expect(db.select().from(messages).all()).toHaveLength(1);
  expect(db.select().from(decisions).all()).toHaveLength(1);
  const state = feed.snapshot();
  expect(state.decisions).toMatchObject([{ title: "Ship today?", status: "pending" }]);
  expect((await post("card", { spec: { ...spec, fallback: "Later?" } }, key)).status).toBe(409);
  expect((await post("say", { text: "Changed action" }, key)).status).toBe(409);
  expect(feed.snapshot()).toEqual(state);
  const preferenceKey = crypto.randomUUID();
  const update = () =>
    post("preferences-set", { theme: "dark", notifications: false }, preferenceKey);
  const response = await update();
  expect(response.status).toBe(200);
  expect(await (await update()).json()).toEqual(await response.json());
  const current = feed.snapshot();
  expect(current.cursor).toBeGreaterThan(state.cursor);
  expect(current.viewer.preferences).toMatchObject({ theme: "dark", notifications: false });
  expect(JSON.stringify(current)).not.toMatch(
    /personal-alice|current-turn|main-alice|private notes/,
  );
  const receipts = JSON.stringify(db.select().from(hookDeliveries).all());
  expect(receipts).not.toContain(key);
  expect(receipts).not.toMatch(/Ship today|Changed action|current-turn|Ask me about|private notes/);
});

test("work retries replay the verified receipt without republishing or making a decision", async () => {
  const { service, post, feed, owner } = await fixture();
  const payload = { slug: "clock", title: "Clock", targetType: "port", targetRef: "3000" };
  const key = crypto.randomUUID();
  for (const sessionId of ["memory-alice", "worker-alice", "main-alice"]) {
    expect((await post("work", payload, key, { sessionId })).status).toBe(403);
  }
  const space = await service.run(
    { ...owner, accessToken: "browser" },
    (ctx) => {
      addMessage(
        ctx,
        "user",
        [{ type: "markdown", text: "Ask me about the date" }],
        "current-turn",
      );
      return ctx.space;
    },
    { existingOnly: true },
  );
  const workId = crypto.randomUUID();
  const component = {
    kind: "work",
    workType: "web",
    visibility: "public",
    title: payload.title,
    workId,
  } as const;
  const publishWork = mock(async () => component);
  using _adapter = spyOn(SdkCohubAdapter.prototype, "getSpace").mockResolvedValue({
    ...space,
    publishWork,
  });
  const [first, replay] = await Promise.all([
    post("work", payload, key),
    post("work", payload, key),
  ]);
  expect([first.status, replay.status]).toEqual([200, 200]);
  const receipt = await first.json();
  expect(receipt).toEqual({ workId, blockId: expect.any(String), messageId: expect.any(String) });
  expect(await replay.json()).toEqual(receipt);
  expect((await post("work", { ...payload, title: "Changed" }, key)).status).toBe(409);
  expect(publishWork).toHaveBeenCalledTimes(1);
  expect(publishWork).toHaveBeenCalledWith(payload, expect.any(Function));
  expect(feed.snapshot().thread.slice(1)).toMatchObject([
    {
      id: receipt.messageId,
      status: "complete",
      role: "assistant",
      parts: [
        {
          type: "interaction",
          blockId: receipt.blockId,
          spec: { fallback: `[Clock](/w/${workId})`, component },
        },
      ],
    },
  ]);
  expect(feed.snapshot().decisions).toBeEmpty();
});

test("agent say and card preserve public terms and absolute links in storage and SSE", async () => {
  const { db, post, feed } = await fixture();
  const url = `https://example.org/r/${crypto.randomUUID()}?ref=${crypto.randomUUID()}#${crypto.randomUUID()}`;
  const own = `${env.COBO_ORIGIN}/w/${crypto.randomUUID()}`;
  const text = `支持一下 cohub APP：[详情](${url}) 或 ${url}\n${own} https://cohub.live/docs`;
  const spec = {
    version: 1,
    fallback: `[Details](${url}) ${own}`,
    component: {
      kind: "options",
      title: "Cohub Space",
      options: [{ id: "now", label: "cohub apps" }],
    },
  };
  const cursor = feed.snapshot().cursor;
  expect((await post("say", { text }, crypto.randomUUID())).status).toBe(200);
  expect((await post("card", { spec }, crypto.randomUUID())).status).toBe(200);
  const parts = [[{ type: "markdown", text }], [{ type: "interaction", spec }]];
  expect(
    db
      .select()
      .from(messages)
      .all()
      .map(({ itemJson }) => itemJson.parts),
  ).toMatchObject(parts);
  const response = feed.subscribe(
    new Request(env.COBO_ORIGIN, { headers: { "last-event-id": String(cursor) } }),
    () => true,
  );
  const stream = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  try {
    expect((await stream.read()).value).toContain("connected");
    for (const index of [0, 1]) {
      const data = (await stream.read()).value!.split("data: ")[1];
      expect(JSON.parse(data).snapshot.thread[index].parts).toMatchObject(parts[index]);
    }
  } finally {
    await stream.cancel();
  }
});

test("explicit prose is not scanned against routing IDs, commands, paths or examples", async () => {
  const { db, post, feed, owner } = await fixture();
  const userId = owner.userId;
  const transfer = {
    id: crypto.randomUUID(),
    sourceTurnId: crypto.randomUUID(),
    targetTurnId: crypto.randomUUID(),
    reportTurnId: crypto.randomUUID(),
  };
  db.insert(handoffs)
    .values({
      ...transfer,
      userId,
      fromBotId: "cos",
      toBotId: "pm",
      deliveryKey: "key",
      goal: "Review",
    })
    .run();
  const worker = {
    id: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    turnId: crypto.randomUUID(),
    wakeTurnId: crypto.randomUUID(),
  };
  db.insert(workers)
    .values({
      ...worker,
      userId,
      botId: "cos",
      ownerSessionId: "main-alice",
      cohubSpaceId: "personal-alice",
      spawnKey: "job",
      status: "running",
    })
    .run();
  const origin = { cohubSessionId: crypto.randomUUID(), cohubTurnId: crypto.randomUUID() };
  db.insert(decisions)
    .values({
      ...origin,
      userId,
      id: "origin",
      blockId: "block",
      messageId: "message",
      kind: "decision",
      title: "Review?",
      optionsJson: [{ id: "yes", label: "Yes" }],
    })
    .run();
  const hidden = [...Object.values(transfer), ...Object.values(worker), ...Object.values(origin)];
  const base = "https://example.org/";
  const text = [
    crypto.randomUUID(),
    ...["personal-alice", "main-alice", "memory-alice", "current-turn", ...hidden].map(
      (id) => `${base}?q=ref-${id}`,
    ),
    `${base}#${worker.id.toUpperCase()}`,
    `${base}${transfer.targetTurnId.replaceAll("-", "%252D")}`,
    `${base}${worker.turnId.replaceAll("-", "－")}`,
    `${base}${origin.cohubTurnId.replaceAll("-", "")}`,
    "cohub publish, cohub public upload, Ｃｏｈｕｂ　ＣＬＩ, cobo artifact, Cobo 空间, cohub -s test",
    "cohub spaces ls; cobo say 'example'; https://api.cohub.live/",
    `${base}?cmd=cohub+public+upload ${base}api%2Finternal%2Fcli/say`,
    "/workspace/out/file.zip .agents/bot.json AGENTS.md file:///tmp/demo",
    `${base}?path=%2Fworkspace%2Ffile`,
    "Bearer fixture-value https://demo:fixture@example.org/",
    `${base}?token=fixture-value ${base}?api%5Fkey%3Dfixture-value`,
    "File is ready.",
  ].join("\n");
  const spec = {
    version: 1,
    fallback: text,
    component: { kind: "options", title: "cobo say", options: [{ id: "now", label: worker.id }] },
  };
  expect((await post("say", { text }, crypto.randomUUID())).status).toBe(200);
  expect((await post("card", { spec }, crypto.randomUUID())).status).toBe(200);
  expect(feed.snapshot().thread.map((item) => item.parts)).toMatchObject([
    [{ type: "markdown", text }],
    [{ type: "interaction", spec }],
  ]);
  expect(JSON.stringify(feed.snapshot())).not.toContain("never import these private notes");
});

test("invalid protocol data returns a plain error without storing or echoing input", async () => {
  const { db, post, feed } = await fixture();
  for (const text of ["<interaction-json>", "</interaction-json>", "a\0b", "\ud800"]) {
    const card = (fallback: string, label: string) => ({
      spec: {
        version: 1,
        fallback,
        component: { kind: "options", title: "When?", options: [{ id: "now", label }] },
      },
    });
    for (const [action, payload] of [
      ["say", { text }],
      ["card", card("Review", text)],
      ["card", card(text, "Now")],
      ["notify", { title: text }],
    ] as const) {
      const response = await post(action, payload, crypto.randomUUID());
      expect(response.status, action).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_request" });
    }
  }
  for (const [action, payload] of [
    ["card", { spec: null }],
    ["say", { text: "OK", role: "user" }],
  ] as const) {
    const response = await post(action, payload, crypto.randomUUID());
    expect(await response.json()).toEqual({ error: "invalid_request" });
  }
  expect(db.select().from(messages).all()).toBeEmpty();
  expect(feed.snapshot().thread).toBeEmpty();
});

test("a lost receipt after a committed card cannot create a second card on retry", async () => {
  const { db, post, feed } = await fixture();
  const key = crypto.randomUUID();
  const spec = {
    version: 1,
    fallback: "When?",
    component: { kind: "options", title: "When?", options: [{ id: "now", label: "Now" }] },
  };
  db.$client.exec(`CREATE TEMP TRIGGER reject_ack BEFORE UPDATE OF delivery_key ON hook_deliveries
    BEGIN SELECT RAISE(ABORT, 'receipt write failed'); END`);
  const before = feed.snapshot().cursor;
  const response = await post("card", { spec }, key);
  expect(response.status).toBe(503);
  expect(feed.snapshot().cursor).toBeGreaterThan(before);
  expect(await response.json()).toEqual({ error: "unavailable" });
  db.$client.exec("DROP TRIGGER reject_ack");
  expect((await post("card", { spec }, key)).status).toBe(409);
  expect(feed.snapshot().thread).toHaveLength(1);
});

test("only a main turn can deliver; a failed or unauthorized call never produces a card", async () => {
  const { db, post, feed } = await fixture();
  const key = crypto.randomUUID();
  const payload = { text: "First update." };
  for (const patch of [
    { sessionId: "memory-alice" },
    { sessionId: "unknown-worker" },
    { source: "hook", sessionId: null, turnId: null },
  ])
    expect((await post("say", payload, key, patch)).status).toBe(403);
  expect((await post("hook-fs", {}, key)).status).toBe(403);
  expect(db.select().from(hookDeliveries).all()).toBeEmpty();
  expect((await post("card", { spec: null }, crypto.randomUUID())).status).toBe(400);
  expect(feed.snapshot().thread).toBeEmpty();
  expect((await post("say", payload, key)).status).toBe(200);
  expect((await post("say", payload, key)).status).toBe(200);
  expect((await post("say", { text: "Next update." }, crypto.randomUUID())).status).toBe(200);
  expect(feed.snapshot().thread.map((item) => item.parts)).toEqual([
    [{ type: "markdown", text: "First update." }],
    [{ type: "markdown", text: "Next update." }],
  ]);
});
