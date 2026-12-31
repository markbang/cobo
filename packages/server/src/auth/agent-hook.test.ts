import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { assistants, hookDeliveries, loops, users, userPreferences } from "../db";
import { deliveryId } from "../delivery";
import { createApiRuntime } from "../index";
import { loopSettlementPath } from "../provision/hooks";
import { readAgentExecution } from "./agent-execution";
import type { HookCall } from "./agent-hook";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const spaceId = "personal";
const userUuid = "alice";
const sessionId = "main";
const turnId = "finished";
const eventId = "evt-1";
const settled = "session.turn.finalized";
const sdkRunId = crypto.randomUUID();
const jobId = "space-hook-0123456789abcdef12345678";
const commandId = `${jobId}__.cohub_hooks_cobo-loop-settled.yml`;

function fixture() {
  const timestamp = Date.now();
  const common = { spaceId, eventId, occurredAt: new Date(timestamp).toISOString() };
  const call: HookCall = {
    action: "hook-settled",
    deliveryKey: eventId,
    payload: { ...common, eventType: settled, hookPath: loopSettlementPath, sessionId, turnId },
  };
  const event = {
    id: eventId,
    timestamp,
    spaceId,
    sessionId,
    type: settled,
    payload: { turn: { id: turnId, sessionId, assistantText: "private" } },
  };
  const data = {
    event,
    eventActorUserId: null,
    matchedHooks: [{ path: loopSettlementPath, fingerprint: "private" }],
  };
  const run = {
    id: sdkRunId,
    jobId,
    taskType: "space_hook",
    status: "running",
    spaceId,
    sessionId,
    userUuid,
    payload: { userId: userUuid, data },
  };
  const platform = {
    run: run as object | null,
    listed: undefined as object[] | undefined,
    hasMore: false,
    actor: userUuid,
    owner: userUuid,
  };
  let bearer = "";
  const calls: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname, searchParams } = new URL(req.url);
      calls.push(pathname);
      if (!bearer || req.headers.get("authorization") !== bearer)
        return new Response(null, { status: 401 });
      if (pathname === "/api/me") return Response.json({ uuid: platform.actor });
      if (pathname === `/api/spaces/${spaceId}`)
        return Response.json({ id: spaceId, userUuid: platform.owner });
      if (
        pathname === "/api/tasks" &&
        searchParams.get("spaceId") === spaceId &&
        searchParams.get("taskType") === "space_hook" &&
        searchParams.get("status") === "running" &&
        searchParams.get("limit") === "50"
      )
        return Response.json({
          runs: platform.listed ?? (platform.run ? [platform.run] : []),
          pageInfo: { hasMore: platform.hasMore },
        });
      if (pathname === `/api/tasks/${sdkRunId}` && platform.run)
        return Response.json({ run: platform.run, progress: null });
      return new Response(null, { status: 404 });
    },
  });
  const env = {
    NODE_ENV: "test",
    COBO_INTEGRATION: "agent",
    COBO_DB_PATH: ":memory:",
    COHUB_SPACE_ID: "deployment",
    COBO_PLATFORM_MOD_SPACE_ID: "extension",
    COBO_ORIGIN: "https://cobo.invalid",
    COHUB_BASE_URL: server.url.origin,
    LOGTO_APP_ID: "fixture",
    LOGTO_APP_SECRET: randomBytes(32).toString("hex"),
    LOGTO_COOKIE_SECRET: randomBytes(32).toString("hex"),
  };
  const { app, service, close } = createApiRuntime(env);
  cleanup.push(async () => {
    await close();
    await server.stop(true);
  });
  const { db } = service;
  db.insert(users)
    .values({ id: "product", logtoSub: "sub", cohubUserId: userUuid, displayName: "Alice" })
    .run();
  db.insert(userPreferences).values({ userId: "product" }).run();
  db.insert(assistants)
    .values({
      userId: "product",
      cohubSpaceId: spaceId,
      mainSessionId: sessionId,
      memorySessionId: "memory",
      spaceState: "ready",
      setupVersion: -1,
    })
    .run();
  function request(input: HookCall, patch: object = {}) {
    const iat = Math.floor(timestamp / 1000);
    const claims = {
      actorUserId: userUuid,
      source: "run_command",
      taskRunId: commandId,
      spaceId,
      sessionId,
      scopes: [],
      iat,
      exp: iat + 120,
      ...patch,
    };
    const body = [{ typ: "JWT", alg: "HS256" }, claims]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .join(".");
    bearer = `Bearer ${body}.${randomBytes(32).toString("base64url")}`;
    return new Request(`${env.COBO_ORIGIN}/api/internal/cli/${input.action}`, {
      method: "POST",
      headers: { authorization: bearer, "content-type": "application/json" },
      body: JSON.stringify({ deliveryKey: input.deliveryKey, payload: input.payload }),
    });
  }
  async function verify(input = call, patch: object = {}) {
    const result = await readAgentExecution(db, request(input, patch), env, input);
    result?.client.dispose();
    return result;
  }
  return {
    event,
    data,
    run,
    platform,
    call,
    calls,
    verify,
    common,
    db,
    post: (input = call, patch: object = {}) => app.request(request(input, patch)),
    receipts: () => db.select().from(hookDeliveries).all(),
  };
}

test("only the exact running hook can authorize settlement through the CLI router", async () => {
  const { call, calls, verify, post, receipts } = fixture();
  const result = await verify(call);
  expect(result?.grant).not.toHaveProperty("taskRunId");
  expect(result).toMatchObject({
    grant: { source: "hook", sessionId, turnId: null, scopes: [] },
    prompt: "",
  });
  expect(calls).toEqual([
    "/api/me",
    "/api/spaces/personal",
    "/api/tasks",
    `/api/tasks/${sdkRunId}`,
  ]);
  const response = await post();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({});
  expect(receipts().length).toBeGreaterThan(0);
  expect(JSON.stringify(receipts())).not.toContain("private");
});

test("only a unique running hook for this event can supply the UUID for task detail", async () => {
  const { run, platform, verify, calls, data, event } = fixture();
  const other = {
    ...run,
    id: crypto.randomUUID(),
    payload: { ...run.payload, data: { ...data, event: { ...event, id: "other" } } },
  };
  for (const list of [
    [],
    [other],
    [run, { ...run, id: crypto.randomUUID() }],
    [{ ...run, id: commandId }],
    [{ ...run, id: "not-a-uuid" }],
    [{ ...run, id: "../other" }],
  ]) {
    platform.listed = list;
    expect(await verify()).toBeNull();
  }
  platform.listed = [run];
  platform.hasMore = true;
  expect(await verify()).toBeNull();
  expect(calls.filter((path) => path.startsWith("/api/tasks/"))).toEqual([]);
  platform.hasMore = false;
  platform.listed = [other, run];
  expect(await verify()).not.toBeNull();
  for (const change of [
    { status: "completed" },
    { id: crypto.randomUUID() },
    { jobId: "space-hook-0123456789abcdef12345679" },
    { userUuid: "bob" },
    { payload: other.payload },
  ]) {
    platform.run = { ...run, ...change };
    expect(await verify()).toBeNull();
  }
  expect(new Set(calls.filter((path) => path.startsWith("/api/tasks/")))).toEqual(
    new Set([`/api/tasks/${sdkRunId}`]),
  );
});

test("ordinary commands and missing, unsafe or unrelated hook task IDs cannot authenticate", async () => {
  const { run, event, data, call, calls, platform, verify, post, receipts } = fixture();
  for (const action of ["say", "wake", "loop-run", "bot-create"])
    expect(await verify({ ...call, action })).toBeNull();
  for (const taskRunId of [
    undefined,
    null,
    "",
    "../task-1",
    "task-1?x",
    "x".repeat(71),
    sdkRunId,
    commandId.replace("__", "_"),
    commandId.replace("space-", "space1-"),
    commandId.replace("space-hook-", "other-task-"),
    commandId.replace("space-hook-", "SPACE-HOOK-"),
  ])
    expect(await verify(call, { taskRunId })).toBeNull();
  expect(calls).toEqual([]);
  for (const patch of [
    { turnId },
    { sessionId: "other" },
    { taskRunId: commandId.replace("5678", "5679") },
    { taskRunId: `${jobId}__.cohub_hooks_trigger-foreign.yml` },
    { scopes: ["space.view"] },
    { source: "scheduled_task" },
  ])
    expect(await verify(call, patch)).toBeNull();
  for (const change of [
    { id: "different" },
    { taskType: "run_command" },
    { status: "pending" },
    { status: "completed" },
    { finishedAt: "now" },
    { userUuid: "bob" },
    { userUuid: null },
    { sessionId: "other" },
    { spaceId: "other" },
    { payload: {} },
    { payload: { data } },
    { payload: { userId: "bob", data } },
    { payload: { userId: userUuid, data: { ...data, matchedHooks: [] } } },
    {
      payload: {
        userId: userUuid,
        data: { ...data, matchedHooks: [...data.matchedHooks, ...data.matchedHooks] },
      },
    },
    { payload: { userId: userUuid, data: { ...data, matchedHooks: [{ path: "other" }] } } },
    ...[
      { id: "different" },
      { type: "space.fs.changed" },
      { spaceId: "other" },
      { sessionId: "other" },
      { payload: { turn: { id: "different" } } },
      { timestamp: event.timestamp + 1 },
    ].map((delta) => ({
      payload: { userId: userUuid, data: { ...data, event: { ...event, ...delta } } },
    })),
  ]) {
    platform.run = { ...run, ...change };
    expect(await verify()).toBeNull();
  }
  platform.run = run;
  platform.actor = "bob";
  expect(await verify()).toBeNull();
  platform.actor = userUuid;
  platform.owner = "bob";
  expect(await verify()).toBeNull();
  platform.owner = userUuid;
  platform.run = null;
  expect((await post()).status).toBe(401);
  expect(receipts()).toEqual([]);
});

test("an event must be recent, and the envelope must agree with its immutable platform record", async () => {
  const { call, event, verify } = fixture();
  expect(await verify({ ...call, deliveryKey: "different" })).toBeNull();
  for (const patch of [
    { eventId: "different" },
    { turnId: "another" },
    { sessionId: "other" },
    { occurredAt: undefined },
    { eventType: "webhook" },
    { hookPath: "elsewhere" },
  ])
    expect(await verify({ ...call, payload: { ...call.payload, ...patch } })).toBeNull();
  for (const skew of [-600_000, 600_000]) {
    event.timestamp = Date.now() + skew;
    const occurredAt = new Date(event.timestamp).toISOString();
    expect(await verify({ ...call, payload: { ...call.payload, occurredAt } })).toBeNull();
  }
});

test("webhooks require a matching name, path and relay body; task metadata stays private", async () => {
  const { run, event, platform, verify, common, db, post, receipts } = fixture();
  const name = "trigger-incoming";
  const hookPath = `.cohub/hooks/${name}.yml`;
  const body = { eventId: "external-build" };
  const data = {
    event: {
      ...event,
      type: "webhook",
      sessionId: null,
      payload: { name, body, headers: { trace: "private" } },
    },
    matchedHooks: [{ path: hookPath, fingerprint: "private" }],
  };
  platform.run = { ...run, sessionId: null, payload: { userId: userUuid, data } };
  const payload = { ...common, eventType: "webhook", webhookName: name, body, hookPath };
  const call = { action: "hook-webhook", deliveryKey: eventId, payload };
  const unbound = {
    sessionId: undefined,
    taskRunId: `${jobId}__.cohub_hooks_trigger-incoming.yml`,
  };
  expect(await verify(call, unbound)).toMatchObject({
    grant: { source: "hook", sessionId: null, turnId: null },
    prompt: "",
  });
  expect(await verify(call, { taskRunId: unbound.taskRunId })).toBeNull();
  for (const patch of [
    { webhookName: "trigger-other" },
    { hookPath: ".cohub/hooks/trigger-other.yml" },
    { body: { eventId } },
    { headers: {} },
  ])
    expect(await verify({ ...call, payload: { ...payload, ...patch } }, unbound)).toBeNull();
  data.event.payload.name = "trigger-other";
  expect(
    await verify({ ...call, payload: { ...payload, webhookName: "trigger-other" } }, unbound),
  ).toBeNull();
  data.event.payload.name = name;

  db.insert(loops)
    .values({
      id: "incoming",
      title: "Build",
      userId: "product",
      enabled: false,
      triggerJson: { kind: "webhook" },
      hookName: name,
    })
    .run();
  expect((await post(call, unbound)).status).toBe(403);
  const key = deliveryId("webhook", ["incoming", body.eventId]);
  db.insert(hookDeliveries)
    .values({ userId: "product", cohubSpaceId: spaceId, deliveryKey: `relay:${key}` })
    .run();
  const response = await post(call, unbound);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({});
  expect(JSON.stringify(receipts())).not.toContain("private");
});

test("file hooks bind every reported path, kind and count to the same change batch", async () => {
  const { run, event, platform, verify, common } = fixture();
  const hookPath = ".cohub/hooks/trigger-notes.yml";
  const type = "space.fs.changed";
  const changes = [
    {
      path: "memory/notes.md",
      kind: "modify",
      size: 5,
      mtimeMs: event.timestamp,
      nodeType: "file",
    },
    { path: "memory/b.md", kind: "modify", size: 8, mtimeMs: event.timestamp, nodeType: "file" },
  ];
  const data = {
    event: {
      ...event,
      type,
      sessionId: null,
      payload: { seq: 1, source: "sandbox-watch", changes },
    },
    eventActorUserId: "not-the-owner",
    matchedHooks: [
      { path: hookPath, fingerprint: "private" },
      { path: ".cohub/hooks/trigger-other.yml", fingerprint: "private" },
    ],
  };
  platform.run = { ...run, sessionId: null, payload: { userId: userUuid, data } };
  const payload = {
    ...common,
    eventType: type,
    paths: changes.map((c) => c.path),
    kinds: ["modify"],
    changeCount: 2,
    hookPath,
  };
  const fs = (patch: object) =>
    verify(
      { action: "hook-fs", deliveryKey: eventId, payload: { ...payload, ...patch } },
      { sessionId: undefined, taskRunId: `${jobId}__.cohub_hooks_trigger-notes.yml` },
    );
  expect(await fs({})).toMatchObject({ grant: { source: "hook", sessionId: null, turnId: null } });
  for (const patch of [
    { paths: ["other"] },
    { kinds: ["create"] },
    { changeCount: 1 },
    { hookPath: ".cohub/hooks/trigger-other.yml" },
  ])
    expect(await fs(patch)).toBeNull();
});
