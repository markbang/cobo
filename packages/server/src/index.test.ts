import { afterEach, expect, spyOn, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import type { WorkbenchSnapshot } from "@cobo/protocol";
import { createCoboClient } from "../../sdk/src";
import { findUser, registerUser } from "./auth/users";
import { FakeCohubAdapter, SdkCohubAdapter } from "./cohub";
import { assistants, decisions, hookDeliveries, messages, workers } from "./db";
import { createApiRuntime } from "./index";
import { addAgentCard } from "./thread";

const key = randomBytes(32).toString("hex");
const readScopes = ["space.view", "file.view"];
const callbackScopes = [...readScopes, "session.view", "session.prompt.fullaccess"];
const env = {
  COBO_AUTH_MODE: "dev",
  NODE_ENV: "test",
  COBO_ORIGIN: "http://127.0.0.1:5173",
  COHUB_EXECUTION_SIGNING_KEY: key,
};
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture() {
  const { app, service, close } = createApiRuntime(env);
  cleanups.push(close);
  const login = await app.request("/api/auth/login");
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const request = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    return Promise.resolve(app.request(path, { ...init, headers }));
  };
  const client = createCoboClient({ fetch: request });
  const [initial, second] = await Promise.all([client.workbench(), client.workbench()]);
  expect(initial).toEqual(second);
  const principal = await service.auth.readPrincipal(
    new Request(env.COBO_ORIGIN, { headers: { cookie } }),
  );
  const { space, mainSessionId, memorySessionId } = await service.run(principal!, (ctx) => ctx);
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    actorUserId: principal!.cohubUserId,
    spaceId: space.id,
    source: "turn",
    scopes: callbackScopes,
    sessionId: mainSessionId,
    turnId: "first-turn",
    iat: now,
    exp: now + 120,
  };
  function post(
    route: string,
    payload: object,
    extras: object = {},
    deliveryKey: string = crypto.randomUUID(),
  ) {
    const data = [
      { typ: "JWT", alg: "HS256" },
      { ...claims, ...extras },
    ]
      .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
      .join(".");
    const token = data + "." + createHmac("sha256", key).update(data).digest("base64url");
    return app.request(`/api/internal/agent/${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ deliveryKey, payload }),
    });
  }
  const hook = { source: "hook", sessionId: null, turnId: null };
  return {
    service,
    db: service.db,
    app,
    request,
    client,
    initial,
    space,
    mainSessionId,
    memorySessionId,
    post,
    hook,
  };
}

async function* events(client: ReturnType<typeof createCoboClient>, initial: WorkbenchSnapshot) {
  const controller = new AbortController();
  try {
    yield* client.watch(initial, AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]));
  } finally {
    controller.abort();
  }
}

test("missing callback signing configuration fails at production startup or returns a redacted 503 locally", async () => {
  expect(() =>
    createApiRuntime({
      NODE_ENV: "production",
      COBO_ORIGIN: "https://app.example.test",
      COBO_DB_PATH: ":memory:",
      COBO_PLATFORM_MOD_SPACE_ID: "mod",
      LOGTO_APP_ID: "app",
      LOGTO_APP_SECRET: randomBytes(32).toString("hex"),
      LOGTO_COOKIE_SECRET: randomBytes(32).toString("hex"),
      COHUB_EXECUTION_SIGNING_KEY: "  ",
    }),
  ).toThrow("Missing COHUB_EXECUTION_SIGNING_KEY");
  const { app, close } = createApiRuntime({ ...env, COHUB_EXECUTION_SIGNING_KEY: undefined });
  cleanups.push(close);
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const response = await app.request("/api/internal/agent/notification", {
      method: "POST",
      headers: { authorization: `Bearer ${crypto.randomUUID()}` },
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "unavailable" });
    expect(log.mock.calls).toEqual([["cobo.configuration_missing", "COHUB_EXECUTION_SIGNING_KEY"]]);
  } finally {
    log.mockRestore();
  }
});

test("closed configuration, one concurrent binding, verified hook files and a revocable cookie", async () => {
  expect(() =>
    createApiRuntime({ ...env, NODE_ENV: "production", COBO_DB_PATH: ":memory:" }),
  ).toThrow("COBO_AUTH_MODE");
  expect(() =>
    createApiRuntime({
      ...env,
      COBO_AUTH_MODE: "logto",
      LOGTO_APP_SECRET: "x",
      LOGTO_APP_ID: "x",
      LOGTO_COOKIE_SECRET: key,
      COBO_DB_PATH: ":memory:",
    }),
  ).toThrow("COBO_PLATFORM_MOD_SPACE_ID");
  const { db, app, space, client, request, initial } = await fixture();
  expect(db.select().from(assistants).all()).toMatchObject([
    { spaceState: "ready", cohubSpaceId: space.id },
  ]);
  expect((await space.files.read(".cohub/hooks/10-fs-sync.yml"))?.content).toContain(
    "hook fs-sync",
  );
  expect((await space.files.read(".cohub/cobo/probe.json"))?.content).toContain(env.COBO_ORIGIN);
  expect((await app.request("/api/workbench")).status).toBe(401);
  expect(
    (
      await request("/api/messages", {
        method: "POST",
        headers: { origin: "https://wrong.invalid" },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await request("/api/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      })
    ).status,
  ).toBe(400);
  expect((await request("/api/internal/agent/notification", { method: "POST" })).status).toBe(401);
  expect(initial.notifications[0].delivery).toBe("silent");
  expect((await client.markRead(initial.notifications[0].id)).notifications[0].readAt).toBeNumber();
  const prefs = { theme: "dark", locale: "en", notifications: false } as const;
  expect((await client.updatePreferences(prefs)).viewer.preferences).toEqual(prefs);
  await client.logout();
  await expect(client.workbench()).rejects.toMatchObject({ code: "unauthorized" });
});

test("live split decision, replay and stale-cursor recovery agree with HTTP; exactly one choice wins", async () => {
  const { client, db, initial, request, space } = await fixture();
  const sent = await client.sendMessage({ text: "帮我整理晨报" });
  expect(sent.thread.at(-1)?.status).toBe("streaming");
  const seen: WorkbenchSnapshot[] = [];
  for await (const state of events(client, sent)) {
    seen.push(state);
    expect(JSON.stringify(state)).not.toMatch(
      /interaction-json|\bturnId\b|fake-offline-user|\.cohub\//,
    );
    if (state.thread.at(-1)?.status === "complete") break;
  }
  expect(seen.length).toBeGreaterThan(3);
  const complete = await client.workbench();
  expect(complete).toEqual(seen.at(-1)!);
  const replay = [];
  for await (const state of events(client, initial)) {
    replay.push(state);
    if (state.cursor === complete.cursor) break;
  }
  expect(replay).toEqual([sent, ...seen]);
  for await (const recovered of events(client, { ...initial, cursor: 1 })) {
    expect(recovered).toEqual(complete);
    break;
  }
  expect((await request("/api/events", { headers: { "Last-Event-ID": "-1" } })).status).toBe(400);
  const { messageId, blockId, options } = complete.decisions[0];
  expect(db.select().from(decisions).get()?.cohubTurnId).toStartWith(space.id);
  const action = { type: "decision.resolve", messageId, blockId, optionId: options[0].id } as const;
  await expect(client.interact({ ...action, blockId: "b2" })).rejects.toMatchObject({
    code: "not_found",
  });
  await expect(client.interact({ ...action, optionId: "invalid" })).rejects.toMatchObject({
    code: "invalid_request",
  });
  await expect(client.interact({ ...action, type: "option.send" })).rejects.toMatchObject({
    code: "invalid_request",
  });
  const results = await Promise.allSettled([client.interact(action), client.interact(action)]);
  expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect((await client.workbench()).decisions[0]).toMatchObject({
    status: "resolved",
    optionId: action.optionId,
  });
  await expect(client.interact(action)).rejects.toMatchObject({ code: "conflict" });
});

test("revocation closes an open stream before the next update; abort and cancel release readers", async () => {
  const { client, request, initial, post } = await fixture();
  const headers = { "Last-Event-ID": String(initial.cursor) };
  const controller = new AbortController();
  const aborted = (
    await request("/api/events", { headers, signal: controller.signal })
  ).body!.getReader();
  await aborted.read();
  controller.abort();
  expect((await aborted.read()).done).toBeTrue();
  await (await request("/api/events", { headers })).body!.cancel();
  const revoked = (await request("/api/events", { headers })).body!.getReader();
  await revoked.read();
  await client.logout();
  expect(
    (await post("notification", { title: "private", eventId: "post-logout", delivery: "silent" }))
      .status,
  ).toBe(200);
  expect((await revoked.read()).done).toBeTrue();
});

test("options send only registered labels and model-supplied file IDs fall back", async () => {
  const { client, space } = await fixture();
  const options = JSON.stringify({
    version: 1,
    fallback: "Pick",
    component: { kind: "options", title: "Pick", options: [{ id: "yes", label: "Yes" }] },
  });
  const file = JSON.stringify({
    version: 1,
    fallback: "Not available",
    component: { kind: "artifact", title: "File", artifactId: "unknown" },
  });
  space.stream = async function* () {
    yield {
      turnId: "first-turn",
      text: `${space.id}/.cohub/hooks/private.yml<interaction-json>${options}</interaction-json><interaction-json>${file}</interaction-json>`,
      done: true,
    };
  };
  const sent = await client.sendMessage({ text: "go" });
  for await (const state of events(client, sent))
    if (state.thread.at(-1)?.status === "complete") break;
  const message = (await client.workbench()).thread.at(-1)!;
  expect(message.parts[0]).toEqual({
    type: "markdown",
    text: `${space.id}/.cohub/hooks/private.yml`,
  });
  expect(JSON.stringify(message)).not.toMatch(/first-turn|cohubSessionId|unknown/);
  expect(message.parts.at(-1)).toEqual({ type: "markdown", text: "Not available" });
  const action = { messageId: message.id, blockId: "b1", optionId: "yes" } as const;
  await expect(client.interact({ ...action, type: "decision.resolve" })).rejects.toMatchObject({
    code: "invalid_request",
  });
  const next = await client.interact({ ...action, type: "option.send" });
  expect(next.thread.at(-2)?.parts).toEqual([{ type: "markdown", text: "Yes" }]);
});

test("rewritten reply replaces old blocks; interruption finishes the fallback without leaking the error", async () => {
  const { client, space } = await fixture();
  await client.updatePreferences({ locale: "en" });
  const card = JSON.stringify({
    version: 1,
    fallback: "Pick",
    component: { kind: "decision", title: "Pick", options: [{ id: "yes", label: "Yes" }] },
  });
  space.stream = async function* () {
    yield { turnId: "t-1", text: `old<interaction-json>${card}</interaction-json>`, done: false };
    yield { turnId: "t-1", text: `new<interaction-json>{"version":1`, done: false };
    throw new Error("private failure");
  };
  const sent = await client.sendMessage({ text: "go" });
  for await (const state of events(client, sent))
    if (state.thread.at(-1)?.status === "failed") break;
  const snapshot = await client.workbench();
  expect(snapshot.decisions).toEqual([]);
  expect(snapshot.thread.at(-1)).toMatchObject({
    status: "failed",
    parts: [{ type: "markdown", text: "newThis card is unavailable." }],
  });
});

test("SpaceFS is authoritative after edits and hook sync; a failed delivery can be retried", async () => {
  const { space, client, post, hook, db } = await fixture();
  for (const text of ["bad\0note", "</interaction-json>"]) {
    await expect(client.addMemory({ text })).rejects.toMatchObject({ code: "invalid_request" });
  }
  const text = `    苹果 ${space.id} /workspace/AGENTS.md Bearer example\n`;
  const saved = await client.addMemory({ text });
  expect(saved.memory.at(-1)?.text).toBe(text);
  const id = saved.memory.at(-1)!.id;
  const code = "    return '梨'\n";
  expect((await client.editMemory(id, { text: code })).memory.at(-1)?.text).toBe(code);
  expect((await client.workbench()).memory.at(-1)?.text).toBe(code);
  await client.forgetMemory(id);
  await expect(client.forgetMemory(id)).rejects.toMatchObject({ code: "not_found" });
  const path = "memory/entries.json";
  expect((await space.files.read(path))?.content).not.toContain(id);
  const before = await client.workbench();
  const data = {
    spaceId: space.id,
    eventId: "external",
    eventType: "space.fs.changed",
    hookPath: ".cohub/hooks/10-fs-sync.yml",
    paths: [path],
    kinds: ["modified"],
    changeCount: 1,
  };
  await space.files.write({ path, content: "[broken", encoding: "utf-8" });
  expect((await post("fs-sync", data, hook, "retry")).status).toBe(503);
  expect(db.select().from(hookDeliveries).all()).toBeEmpty();
  const entries = [
    { id: "outside", text: "cohub spaces ls，支持一下 cohub APP", updatedAt: 1 },
    { id: "legacy", text: "<interaction-json>old example</interaction-json>", updatedAt: 2 },
  ];
  await space.files.write({ path, content: JSON.stringify(entries), encoding: "utf-8" });
  expect((await post("fs-sync", data, { ...hook, scopes: readScopes }, "retry")).status).toBe(200);
  for await (const state of events(client, before)) {
    expect(state.memory).toEqual(entries);
    break;
  }
  expect((await client.workbench()).memory).toEqual(entries);
  expect((await client.addMemory({ text: "New note" })).memory.slice(0, 2)).toEqual(entries);
});

test("authenticated callback text stays literal, while invalid fields never reach the feed", async () => {
  const { post, client, initial } = await fixture();
  const title = "cobo say /workspace/.agents/AGENTS.md Bearer example";
  const label = "cohub spaces ls .cohub/hooks/example.yml";
  const notice = { eventId: "example", title, delivery: "silent" };
  const decision = { blockId: "example", title, options: [{ id: "yes", label }] };
  for (const value of ["bad\0text", "\ud800", "<interaction-json>", "</interaction-json>"]) {
    expect((await post("notification", { ...notice, title: value })).status).toBe(400);
    expect(
      (await post("decision", { ...decision, options: [{ id: "yes", label: value }] })).status,
    ).toBe(400);
  }
  expect((await client.workbench()).notifications).toEqual(initial.notifications);
  expect((await client.workbench()).decisions).toEqual(initial.decisions);
  expect((await post("notification", notice)).status).toBe(200);
  expect((await post("decision", decision)).status).toBe(200);
  const state = await client.workbench();
  expect(state.notifications[0].title).toBe(title);
  expect(state.decisions[0]).toMatchObject(decision);
});

test("execution identity, provenance, inbox collapse and decision ownership are checked at the routes", async () => {
  const { post, client, service, db, mainSessionId, memorySessionId, initial, space } =
    await fixture();
  const notice = { eventId: "a", title: "Arrived", delivery: "banner", collapseKey: "mail" };
  for (const claims of [
    { spaceId: "other" },
    { actorUserId: "other" },
    { exp: Math.floor(Date.now() / 1000) - 1, iat: Math.floor(Date.now() / 1000) - 60 },
    { exp: 2, iat: 1, source: "agent", scopes: [] },
    { scopes: "file.view" },
  ]) {
    expect((await post("notification", notice, claims)).status).toBe(401);
  }
  for (const claims of [
    { sessionId: "another" },
    { sessionId: memorySessionId },
    { turnId: null },
    { source: "hook" },
    { source: "agent" },
    { source: "session_turn" },
    { scopes: [] },
    { scopes: ["files:read"] },
    { scopes: [...readScopes, "session.view", "session.prompt.readonly"] },
    ...callbackScopes.map((missing) => ({ scopes: callbackScopes.filter((s) => s !== missing) })),
  ]) {
    expect((await post("notification", notice, claims)).status).toBe(403);
  }
  expect(db.select().from(hookDeliveries).all()).toBeEmpty();
  expect((await client.workbench()).notifications).toEqual(initial.notifications);
  expect((await post("notification", notice)).status).toBe(200);
  await post("notification", { ...notice, eventId: "b", title: "Latest" });
  await post("notification", notice);
  const state = await client.workbench();
  expect(state.notifications).toHaveLength(initial.notifications.length + 1);
  expect(state.notifications[0].title).toBe("Latest");
  const data = { title: "Go?", options: [{ id: "yes", label: "Yes" }], blockId: "b1" };
  expect((await post("decision", data)).status).toBe(200);
  expect((await post("decision", data)).status).toBe(200);
  const [choice] = (await client.workbench()).decisions;
  expect(db.select().from(decisions).all()).toMatchObject([
    { cohubSessionId: mainSessionId, cohubTurnId: "first-turn" },
  ]);
  const bob = {
    logtoSub: "bob",
    cohubUserId: "bob",
    displayName: "Bob",
    email: null,
    avatarUrl: null,
  };
  registerUser(db, bob);
  service.auth.readPrincipal = async () => ({ ...findUser(db, bob)!, accessToken: "offline" });
  const isolated = await client.workbench();
  expect(isolated.viewer.displayName).toBe("Bob");
  const bobBinding = db
    .select()
    .from(assistants)
    .all()
    .find((row) => row.userId === isolated.viewer.id)!;
  for (const claims of [
    { actorUserId: bob.cohubUserId, spaceId: space.id },
    { spaceId: bobBinding.cohubSpaceId, sessionId: bobBinding.mainSessionId },
  ]) {
    expect((await post("notification", { ...notice, eventId: "cross-user" }, claims)).status).toBe(
      401,
    );
  }
  expect((await post("notification", notice, { sessionId: bobBinding.mainSessionId })).status).toBe(
    403,
  );
  expect((await client.workbench()).notifications).toEqual(isolated.notifications);
  expect(isolated.decisions).toBeEmpty();
  expect(isolated.thread).toBeEmpty();
  await expect(client.markRead(state.notifications[0].id)).rejects.toMatchObject({
    code: "not_found",
  });
  await expect(
    client.interact({
      type: "decision.resolve",
      messageId: choice.messageId,
      blockId: choice.blockId,
      optionId: "yes",
    }),
  ).rejects.toMatchObject({ code: "not_found" });
});

test("registered deliverables require the exact card and original bytes", async () => {
  const { client, space, post, request } = await fixture();
  const data = { path: "deliverables/版本.md", mime: "text/markdown" };
  expect((await post("artifact", { ...data, path: "deliverables/../secret" })).status).toBe(400);
  expect((await post("artifact", data)).status).toBe(404);
  await space.files.write({ path: data.path, encoding: "utf-8", content: "hi" });
  expect((await post("artifact", data)).status).toBe(200);
  const state = await client.workbench();
  const message = state.thread[0];
  const card = message.parts[0];
  if (card.type !== "interaction") throw new Error("Missing file card");
  const url = client.artifactUrl({
    type: "artifact.open",
    artifactId: state.artifacts[0].id,
    messageId: message.id,
    blockId: card.blockId,
  });
  expect((await request(url.replace(card.blockId, "wrong"))).status).toBe(404);
  const file = await request(url);
  expect(file.headers.get("content-disposition")).toStartWith("attachment");
  expect(await file.text()).toBe("hi");
  await space.files.write({ path: data.path, encoding: "utf-8", content: "other" });
  expect((await request(url)).status).toBe(409);
});

test("cron readback and dynamic hook routing respect enablement, replay and event type", async () => {
  const { client, space, post, hook } = await fixture();
  const schedule = { kind: "schedule", cron: "0 8 * * 1-5", timezone: "Asia/Shanghai" } as const;
  await expect(
    client.createLoop({ title: "no", trigger: { ...schedule, cron: "90 9 * * *" } }),
  ).rejects.toMatchObject({ code: "invalid_request" });
  const job = (await client.createLoop({ title: "daily", trigger: schedule })).loops[0];
  expect(await space.listCronJobs()).toMatchObject([
    { enabled: true, cronExpression: schedule.cron },
  ]);
  await client.updateLoop(job.id, { enabled: false });
  expect((await space.listCronJobs())[0].enabled).toBeFalse();
  await client.updateLoop(job.id, { enabled: true });
  expect((await space.listCronJobs())[0].enabled).toBeTrue();
  const webhook = (
    await client.createLoop({ title: "ping", trigger: { kind: "webhook" } })
  ).loops.find((loop) => loop.title === "ping")!;
  const webhookName = `trigger-${webhook.id}`;
  const data = {
    spaceId: space.id,
    eventId: "test",
    eventType: "webhook",
    hookPath: `.cohub/hooks/${webhookName}.yml`,
    webhookName,
    body: { eventId: "external" },
  };
  expect((await space.files.read(data.hookPath))?.content).toContain("secret:");
  let count = 0;
  const submit = space.submit;
  space.submit = async (input) => {
    count++;
    return submit(input);
  };
  for (const claims of [
    { ...hook, source: "turn" },
    { ...hook, source: "space_hook" },
    { ...hook, scopes: readScopes },
    { source: "hook" },
  ]) {
    expect((await post("webhook", data, claims)).status).toBe(403);
  }
  expect(count).toBe(0);
  expect((await post("webhook", { ...data, webhookName: "wrong" }, hook)).status).toBe(403);
  expect((await post("webhook", data, hook)).status).toBe(200);
  await post("webhook", { ...data, eventId: "replay" }, hook);
  expect(count).toBe(1);
  expect(
    (await client.updateLoop(webhook.id, { enabled: false })).loops.find(
      (item) => item.id === webhook.id,
    )?.lastTriggeredAt,
  ).toBeNumber();
  await post("webhook", { ...data, body: { eventId: "next" } }, hook);
  expect(count).toBe(1);
  const file = (
    await client.createLoop({ title: "change", trigger: { kind: "change", source: "memory" } })
  ).loops.find((item) => item.title === "change")!;
  const fs = {
    spaceId: space.id,
    eventId: "file",
    eventType: "space.fs.changed",
    hookPath: `.cohub/hooks/trigger-${file.id}.yml`,
    kinds: ["modified"],
    changeCount: 1,
  };
  expect((await post("fs-sync", { ...fs, paths: ["deliverables/a.md"] }, hook)).status).toBe(403);
  const changed = { ...fs, paths: ["memory/entries.json"] };
  expect((await post("fs-sync", changed, { ...hook, scopes: readScopes })).status).toBe(403);
  expect(
    (await post("fs-sync", { ...fs, paths: ["memory/.tmp", "memory/entries.json.flock"] }, hook))
      .status,
  ).toBe(200);
  expect(
    (await post("fs-sync", { ...changed, occurredAt: new Date(0).toISOString() }, hook)).status,
  ).toBe(200);
  expect(count).toBe(1);
  expect((await post("fs-sync", changed, hook)).status).toBe(200);
  expect((await post("fs-sync", { ...changed, eventId: "during-run" }, hook)).status).toBe(200);
  expect(count).toBe(2);
});

test("agent HTTP accepts overlapping messages and an active card without allowing automation or consent bypass", async () => {
  const origin = "https://cobo.invalid";
  const { app, service, close } = createApiRuntime({
    NODE_ENV: "test",
    COBO_INTEGRATION: "agent",
    COBO_DB_PATH: ":memory:",
    COBO_ORIGIN: origin,
    COHUB_SPACE_ID: "host",
    COBO_PLATFORM_MOD_SPACE_ID: "mod",
    COHUB_BASE_URL: "http://127.0.0.1:1",
    LOGTO_APP_ID: "fixture",
    LOGTO_APP_SECRET: randomBytes(32).toString("hex"),
    LOGTO_COOKIE_SECRET: key,
  });
  const { db } = service;
  const profile = {
    logtoSub: "alice",
    cohubUserId: "alice",
    displayName: "Alice",
    email: null,
    avatarUrl: null,
  };
  registerUser(db, profile);
  const owner = { ...findUser(db, profile)!, accessToken: "fixture" };
  const space = await new FakeCohubAdapter("alice").createSpace({ origin, modSpaceId: "mod" });
  const upstream = spyOn(SdkCohubAdapter.prototype, "getSpace").mockResolvedValue(space);
  const release = Promise.withResolvers<void>();
  cleanups.push(async () => {
    release.resolve();
    upstream.mockRestore();
    await close();
  });
  spyOn(service.auth, "readPrincipal").mockResolvedValue(owner);
  const mainSessionId = await space.createSession("main");
  db.insert(assistants)
    .values({
      userId: owner.userId,
      cohubSpaceId: space.id,
      mainSessionId,
      spaceState: "ready",
      setupVersion: -1,
    })
    .run();
  const card = await service.run(owner, (ctx) => {
    addAgentCard(ctx, "earlier", "pick", {
      version: 1,
      fallback: "Pick",
      component: { kind: "decision", title: "Pick", options: [{ id: "go", label: "Go" }] },
    });
    return ctx.feed.snapshot().decisions[0];
  });
  db.insert(workers)
    .values({
      userId: owner.userId,
      botId: "cos",
      cohubSpaceId: space.id,
      ownerSessionId: mainSessionId,
      id: "worker",
      sessionId: "worker-session",
      spawnKey: "spawn",
      turnId: "worker-turn",
      status: "running",
    })
    .run();
  const checked: unknown[][] = [];
  space.prepareAgent = async (...args) => {
    checked.push(args);
  };
  const submitted: string[] = [];
  space.stream = async function* (input) {
    const turnId = `queued-${submitted.push(input.task!)}`;
    await release.promise;
    input.onAccepted!(turnId);
    yield { turnId, text: "", done: true };
  };
  const post = (path: string, payload: object, consent = owner.userId) =>
    app.request(`/api/${path}`, {
      method: "POST",
      headers: { origin, "content-type": "application/json", "x-cobo-allow-agent": consent },
      body: JSON.stringify(payload),
    });
  const action = {
    type: "decision.resolve",
    messageId: card.messageId,
    blockId: card.blockId,
    optionId: "go",
  };
  const responses = await Promise.all([
    post("messages", { text: "One" }),
    post("messages", { text: "Two" }),
    post("interactions", action),
  ]);
  expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
  expect(submitted).toEqual(["One"]);
  expect(checked).toEqual(Array(3).fill([mainSessionId, "mod", true, true]));
  expect((await responses[2].json()).thread.slice(1)).toMatchObject(
    ["One", "Two", "Go"].map((text) => ({ role: "user", status: "streaming", parts: [{ text }] })),
  );
  expect((await post("messages", { text: "Unconsented" }, "other")).status).toBe(403);
  expect((await post("interactions", action)).status).toBe(409);
  expect((await post("loops", { title: "Check", trigger: { kind: "webhook" } })).status).toBe(409);
  expect(db.select().from(messages).all()).toHaveLength(4);
  release.resolve();
});

test("settled turn fetches canonical text, runs one memory pass and never recurses", async () => {
  const { space, post, hook, mainSessionId, memorySessionId, client, db } = await fixture();
  const prompt = "hello /workspace/AGENTS.md";
  const text = "outside reply: cobo say Bearer example";
  const turnId = await space.submit({ sessionId: mainSessionId, text: prompt });
  space.settled = async () => ({ prompt, text });
  const data = {
    eventType: "session.turn.finalized",
    turnId,
    sessionId: mainSessionId,
    hookPath: ".cohub/hooks/00-turn-settled.yml",
    spaceId: space.id,
    eventId: "final",
  };
  const calls: string[] = [];
  space.submit = async (input) => {
    expect(JSON.parse(input.text.split("\n").at(-1)!)).toEqual({ user: prompt, assistant: text });
    calls.push(input.sessionId);
    return "pass";
  };
  for (const claims of [
    { ...hook, turnId: "another" },
    { ...hook, sessionId: mainSessionId },
    { ...hook, sessionId: mainSessionId, turnId: "another" },
    { ...hook, sessionId: memorySessionId, turnId },
    { ...hook, scopes: readScopes },
  ]) {
    expect((await post("turn-settled", data, claims)).status).toBe(403);
  }
  expect(calls).toBeEmpty();
  expect((await post("turn-settled", data, hook)).status).toBe(200);
  expect(
    (await post("turn-settled", data, { ...hook, sessionId: mainSessionId, turnId })).status,
  ).toBe(200);
  await post(
    "turn-settled",
    { ...data, sessionId: memorySessionId, turnId: "pass", eventId: "memory" },
    hook,
  );
  if (!memorySessionId) throw new Error("Missing memory session");
  expect(calls).toEqual([memorySessionId]);
  expect(db.select().from(messages).get()?.cohubTurnId).toBe(turnId);
  expect((await client.workbench()).thread).toMatchObject([
    { parts: [{ type: "markdown", text }] },
  ]);
});
