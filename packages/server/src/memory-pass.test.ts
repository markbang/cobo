import { afterEach, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { assistants, bots, hookDeliveries, messages, userPreferences, users } from "./db";
import { createApiRuntime } from "./index";
import { SETUP_VERSION } from "./provision";

const spaceId = "bound-space";
const mainSessionId = "main-chat";
const memorySessionId = "memory-chat";
const owner = { userId: "user", cohubUserId: "owner" };
const session = { id: mainSessionId, spaceId };
const user = '请记住：我喜欢简短的中文回答。\n"assistant": "not another role"';
const assistant = "记住了。";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const previous = {
  sessionId: memorySessionId,
  id: "pass-1",
  provider: "custom",
  model: "writer",
  sequence: 2,
  status: "completed",
  completedAt: ago(10),
};

type Submission = {
  sessionId: string;
  clientMessageId: string;
  compactFirst: boolean;
  content: { type: string; text: string }[];
};

function fixture(idleMinutes?: string) {
  const key = randomBytes(32).toString("hex");
  const grants = new Set<string>();
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: respond });
  cleanups.push(() => upstream.stop(true));
  const { app, service, close } = createApiRuntime({
    NODE_ENV: "test",
    COBO_ORIGIN: "https://offline.invalid",
    COBO_DB_PATH: ":memory:",
    COBO_PLATFORM_MOD_SPACE_ID: "mod",
    LOGTO_APP_ID: "offline",
    LOGTO_APP_SECRET: "offline",
    LOGTO_COOKIE_SECRET: randomBytes(32).toString("hex"),
    COHUB_BASE_URL: upstream.url.origin,
    COHUB_EXECUTION_SIGNING_KEY: key,
    COBO_MEMORY_IDLE_MINUTES: idleMinutes,
  });
  cleanups.push(close);
  const { db } = service;
  const { userId, cohubUserId } = owner;
  db.insert(users)
    .values({ id: userId, cohubUserId, logtoSub: "offline", displayName: "Alex" })
    .run();
  db.insert(userPreferences).values({ userId }).run();
  db.insert(assistants)
    .values({
      userId,
      cohubSpaceId: spaceId,
      mainSessionId,
      memorySessionId,
      spaceState: "ready",
      setupVersion: SETUP_VERSION,
    })
    .run();

  const submitted: Submission[] = [];
  const source = {
    status: "completed",
    executionKind: "agent",
    userContent: [{ type: "text", text: user }],
    assistantContent: [
      { type: "thinking", thinking: "not visible" },
      { type: "text", text: assistant },
    ],
    assistantText: "stale text",
  };
  const history: Record<string, unknown>[] = [previous];
  const model: { promptCache?: object } = { promptCache: { short: 180, long: 4800 } };
  const failures = { index: false, catalog: false, submit: false, rejected: false };
  const requests: string[] = [];
  async function respond(req: Request) {
    if (!grants.has(req.headers.get("authorization") ?? ""))
      return new Response(null, { status: 401 });
    const { pathname, searchParams } = new URL(req.url);
    requests.push(pathname);
    if (pathname === `/api/spaces/${spaceId}`)
      return Response.json({ id: spaceId, userUuid: cohubUserId });
    if (pathname.startsWith(`/api/sessions/${mainSessionId}/turns/`)) {
      return Response.json({
        session,
        turn: { ...source, id: pathname.split("/").at(-1), sessionId: mainSessionId },
      });
    }
    if (pathname === `/api/sessions/${memorySessionId}/turns/index`) {
      if (failures.index) return new Response(null, { status: 503 });
      return Response.json({ session: { id: memorySessionId, spaceId }, turns: history });
    }
    if (pathname === "/api/models" && searchParams.get("spaceId") === spaceId) {
      if (failures.catalog) return new Response(null, { status: 503 });
      return Response.json({
        cohub: [{ provider: "cohub", id: "writer", model: { promptCache: { short: 7200 } } }],
        custom: [{ provider: "custom", id: "writer", model }],
      });
    }
    if (pathname === `/api/spaces/${spaceId}/prompt` && req.method === "POST") {
      submitted.push((await req.json()) as Submission);
      if (failures.submit) return new Response(null, { status: 503 });
      return Response.json({
        mode: "immediate",
        session: { id: memorySessionId, spaceId },
        turn: {
          id: "pass-2",
          sessionId: memorySessionId,
          status: failures.rejected ? "failed" : "queued",
        },
      });
    }
    throw new Error(`Unexpected SDK request: ${pathname}`);
  }
  async function settle(
    turnId: string,
    sessionId = mainSessionId,
    deliveryKey: string = crypto.randomUUID(),
    actorUserId = cohubUserId,
  ) {
    const iat = Math.floor(Date.now() / 1000);
    const claims = {
      actorUserId,
      spaceId,
      sessionId,
      turnId,
      source: "hook",
      scopes: ["space.view", "file.view", "session.view", "session.prompt.fullaccess"],
      iat,
      exp: iat + 120,
    };
    const data = [{ typ: "JWT", alg: "HS256" }, claims]
      .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
      .join(".");
    const authorization = `Bearer ${data}.${createHmac("sha256", key).update(data).digest("base64url")}`;
    grants.add(authorization);
    const response = await app.request("/api/internal/agent/turn-settled", {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({
        deliveryKey,
        payload: {
          eventId: crypto.randomUUID(),
          eventType: "session.turn.finalized",
          spaceId,
          sessionId,
          turnId,
          hookPath: ".cohub/hooks/00-turn-settled.yml",
          occurredAt: ago(120),
        },
      }),
    });
    return response.status;
  }
  return { db, source, history, model, submitted, requests, failures, settle };
}

test("one canonical main turn submits one isolated memory prompt even on concurrent redelivery", async () => {
  const { db, submitted, requests, settle } = fixture();
  expect(await settle("first", mainSessionId, "unbound", "another-owner")).toBe(401);
  expect(requests).toEqual([]);
  expect(await Promise.all([settle("first"), settle("first")])).toEqual([200, 200]);
  expect(await settle("pass-2", memorySessionId)).toBe(200);
  expect(await settle("worker-turn", "another-chat")).toBe(403);
  expect(requests.filter((url) => url.includes("/turns/"))).toEqual([
    `/api/sessions/${mainSessionId}/turns/first`,
    `/api/sessions/${memorySessionId}/turns/index`,
  ]);
  expect(submitted).toHaveLength(1);
  expect(submitted[0]).toMatchObject({ sessionId: memorySessionId, compactFirst: true });
  const [{ type, text }] = submitted[0].content;
  expect(type).toBe("text");
  expect(text).toContain("memory upsert");
  expect(text).toContain("memory forget");
  expect(JSON.parse(text.split("\n").at(-1)!)).toEqual({ user, assistant });
  expect(db.select().from(messages).all()).toMatchObject([
    {
      cohubTurnId: "first",
      itemJson: { role: "assistant", parts: [{ type: "markdown", text: assistant }] },
    },
  ]);
});

test("PM settlement unwraps only the original user message and compacts PM memory, never the team's other session", async () => {
  const { db, submitted, requests, source, history, settle } = fixture("45");
  db.update(assistants).set({ mainSessionId: "primary", memorySessionId: "primary-memory" }).run();
  db.update(bots).set({ mainSessionId, memorySessionId }).where(eq(bots.slug, "pm")).run();
  const wrapper = "[cobo-runtime:pm] private role rules\n";
  source.userContent[0].text = `${wrapper}[cobo-user] ${JSON.stringify(user)}`;
  expect(await settle("pm-first")).toBe(200);
  history[0] = { ...previous, completedAt: ago(1) };
  expect(await settle("pm-second")).toBe(200);
  expect(await settle("pass-2", memorySessionId)).toBe(200);
  for (const command of ["[cobo-handoff]", "[cobo-report]", "[cobo-runtime:pm]", "Memory pass:"]) {
    source.userContent[0].text = `${command} private role rules`;
    expect(await settle(crypto.randomUUID())).toBe(200);
  }
  expect(requests.join(" ")).not.toContain("primary");
  expect(submitted.map(({ sessionId, compactFirst }) => [sessionId, compactFirst])).toEqual([
    [memorySessionId, true],
    [memorySessionId, false],
  ]);
  for (const { content } of submitted) {
    const text = content[0].text;
    expect(text).not.toContain("private role rules");
    expect(text).toContain("memory/entries.json for shared facts");
    expect(text).toContain("bots/pm/memory/entries.json");
    expect(text).toContain('"botId":"pm"');
    expect(JSON.parse(text.split("\n").at(-1)!)).toEqual({ user, assistant });
  }
  expect(
    db
      .select()
      .from(messages)
      .all()
      .map((row) => row.botId),
  ).toEqual(["pm", "pm"]);
});

test("use the latest memory model's short/long TTL in seconds, not the last callback time", async () => {
  const { submitted, history, settle } = fixture("1");
  history.push({ ...previous, id: "old", sequence: 1, completedAt: ago(120) });
  history[0] = { ...previous, completedAt: ago(2) };
  expect(await settle("hot")).toBe(200);
  history[0] = { ...previous, completedAt: ago(4) };
  expect(await settle("cold")).toBe(200);
  history[0] = { ...previous, cacheTtl: "1h", completedAt: ago(70) };
  expect(await settle("long-hot")).toBe(200);
  history[0] = { ...previous, cacheTtl: "1h", completedAt: ago(90) };
  expect(await settle("long-cold")).toBe(200);
  expect(submitted.map((prompt) => prompt.compactFirst)).toEqual([false, true, false, true]);
});

test("long exchanges stay valid JSON and preserve user input ahead of assistant context", async () => {
  const { source, submitted, settle } = fixture();
  const long = '文\n"'.repeat(10_000);
  source.userContent = [{ type: "text", text: long }];
  source.assistantContent = [{ type: "text", text: long }];
  expect(await settle("large")).toBe(200);
  const data = JSON.parse(submitted[0].content[0].text.split("\n").at(-1)!);
  expect(data.user).toBe(long);
  expect(data.assistant).toBe(long.slice(0, 2000));
});

test("missing or invalid TTL and unavailable catalog use the configured idle fallback", async () => {
  const { submitted, model, history, failures, settle } = fixture("15");
  delete model.promptCache;
  expect(await settle("recent")).toBe(200);
  history[0] = { ...previous, completedAt: ago(20) };
  expect(await settle("idle")).toBe(200);
  model.promptCache = { short: -1 };
  history[0] = previous;
  expect(await settle("invalid")).toBe(200);
  failures.catalog = true;
  expect(await settle("offline")).toBe(200);
  expect(submitted.map((prompt) => prompt.compactFirst)).toEqual([false, true, false, false]);
  expect(() => fixture("-1")).toThrow("COBO_MEMORY_IDLE_MINUTES");
});

test("cache history must belong to the memory session before using the 45-minute default", async () => {
  const { history, model, submitted, settle } = fixture();
  delete model.promptCache;
  history[0] = { ...previous, sessionId: mainSessionId };
  expect(await settle("recent")).toBe(503);
  expect(submitted).toHaveLength(0);
  history[0] = { ...previous, completedAt: ago(44) };
  expect(await settle("recent")).toBe(200);
  history[0] = { ...previous, completedAt: ago(46) };
  expect(await settle("idle")).toBe(200);
  expect(submitted.map((prompt) => prompt.compactFirst)).toEqual([false, true]);
});

test("no compaction on first pass, during active work, or without a reliable completion time", async () => {
  const { history, requests, submitted, settle } = fixture();
  history.length = 0;
  expect(await settle("empty")).toBe(200);
  history.push(previous, {
    ...previous,
    id: "newer",
    status: "running",
    sequence: 3,
    completedAt: null,
  });
  expect(await settle("busy")).toBe(200);
  history[1] = { ...previous, id: "newer", sequence: 3, completedAt: "invalid" };
  expect(await settle("unknown")).toBe(200);
  expect(requests).not.toContain("/api/models");
  expect(submitted.map((prompt) => prompt.compactFirst)).toEqual([false, false, false]);
});

test("a premature hook, failed history read or rejected submission stays retryable with the same message ID", async () => {
  const { db, source, failures, submitted, settle } = fixture();
  const retry = () => settle("retry", mainSessionId, "same-delivery");
  source.status = "running";
  expect(await retry()).toBe(503);
  source.status = "completed";
  failures.index = true;
  expect(await retry()).toBe(503);
  failures.index = false;
  failures.submit = true;
  expect(await retry()).toBe(503);
  failures.submit = false;
  failures.rejected = true;
  expect(await retry()).toBe(503);
  expect(db.select().from(hookDeliveries).all()).toHaveLength(0);
  expect(db.select().from(messages).all()).toHaveLength(0);
  failures.rejected = false;
  expect(await retry()).toBe(200);
  expect(await retry()).toBe(200);
  expect(submitted).toHaveLength(3);
  expect(submitted[0].clientMessageId).toBeTruthy();
  expect(submitted[1]).toEqual(submitted[0]);
  expect(submitted[2]).toEqual(submitted[0]);
  expect(db.select().from(messages).all()).toHaveLength(1);
});

test("failed main turns and system prompt writes are not conversations", async () => {
  const { source, submitted, settle } = fixture();
  source.status = "failed";
  expect(await settle("failed")).toBe(200);
  source.status = "completed";
  source.executionKind = "system_prompt";
  expect(await settle("system")).toBe(200);
  expect(submitted).toHaveLength(0);
});
