import { expect, setSystemTime, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { assistants, hookDeliveries, loops, notifications, userPreferences, users } from "./db";
import { createApiRuntime } from "./index";
import { SETUP_VERSION } from "./provision";

test.each([-120, 0, 120])("production relay retries at %is skew and settles once", async (skew) => {
  const signingKey = randomBytes(32).toString("hex");
  const spaceId = "space-one";
  const sessionId = "main-chat";
  const turnId = "turn-one";
  const id = "release";
  const name = `trigger-${id}`;
  const hookPath = `.cohub/hooks/${name}.yml`;
  const eventId = "build-1";
  const owner = { id: "alice", cohubUserId: "actor", logtoSub: "test", displayName: "Alice" };
  const session = { id: sessionId, spaceId };
  const relays: Request[] = [];
  const commands: { sessionId: string; content: { text: string }[] }[] = [];
  let wrongHook = true;
  let completed = false;
  let authorized = true;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === `/api/spaces/${spaceId}/webhooks/${name}` && req.method === "POST") {
        relays.push(req.clone());
        await req.text();
        return Response.json({
          taskRunId: "task",
          hook: wrongHook ? "wrong" : hookPath,
          eventId: "job-event",
        });
      }
      if (req.headers.get("authorization") !== `Bearer ${token}`) authorized = false;
      if (path === `/api/spaces/${spaceId}`)
        return Response.json({ id: spaceId, userUuid: owner.cohubUserId });
      if (path === `/api/spaces/${spaceId}/prompt` && req.method === "POST") {
        commands.push(await req.json());
        return Response.json({
          mode: "immediate",
          session,
          turn: { id: turnId, sessionId, status: "queued" },
        });
      }
      if (path === `/api/sessions/${sessionId}/turns/${turnId}`) {
        return Response.json({
          session,
          turn: {
            id: turnId,
            sessionId,
            executionKind: "agent",
            status: completed ? "completed" : "running",
            userContent: commands[0].content,
            assistantContent: [
              { type: "thinking", thinking: "private" },
              { type: "text", text: "Release ready." },
            ],
            assistantText: "stale text",
          },
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  const { app, service, close } = createApiRuntime({
    NODE_ENV: "production",
    COBO_ORIGIN: "https://cobo.invalid",
    COBO_DB_PATH: ":memory:",
    COBO_PLATFORM_MOD_SPACE_ID: "mod",
    LOGTO_APP_ID: "test",
    LOGTO_APP_SECRET: "test",
    LOGTO_COOKIE_SECRET: randomBytes(32).toString("hex"),
    COHUB_EXECUTION_SIGNING_KEY: signingKey,
    COHUB_BASE_URL: upstream.url.origin,
  });
  const now = Math.floor(Date.now() / 1000);
  const claims = [
    { alg: "HS256", typ: "JWT" },
    {
      actorUserId: owner.cohubUserId,
      spaceId,
      source: "hook",
      iat: now,
      exp: now + 90,
      scopes: ["space.view", "file.view", "session.view", "session.prompt.fullaccess"],
    },
  ]
    .map((v) => Buffer.from(JSON.stringify(v)).toString("base64url"))
    .join(".");
  const token = `${claims}.${createHmac("sha256", signingKey).update(claims).digest("base64url")}`;
  try {
    setSystemTime(now * 1000);
    const { db } = service;
    db.insert(users).values(owner).run();
    db.insert(userPreferences).values({ userId: owner.id }).run();
    db.insert(assistants)
      .values({
        userId: owner.id,
        mainSessionId: sessionId,
        memorySessionId: "memory-chat",
        cohubSpaceId: spaceId,
        spaceState: "ready",
        setupVersion: SETUP_VERSION,
      })
      .run();
    db.insert(loops)
      .values({
        id,
        userId: owner.id,
        title: "Check release",
        triggerJson: { kind: "webhook" },
        hookName: name,
      })
      .run();
    const { external, relay } = service.webhookKeys(owner.id, spaceId, id);
    const body = JSON.stringify({ eventId, extra: "untrusted input" });
    const signedAt = now + skew;
    const post = (timestamp = signedAt) => {
      const signature = createHmac("sha256", external).update(`${timestamp}.${body}`).digest("hex");
      return app.request(`/api/webhooks/triggers/${id}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-cobo-timestamp": `${timestamp}`,
          "x-cobo-signature": `sha256=${signature}`,
        },
        body,
      });
    };
    const hook = (route: string, payload: object) =>
      app.request(`/api/internal/agent/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          deliveryKey: crypto.randomUUID(),
          payload: { spaceId, eventId: crypto.randomUUID(), ...payload },
        }),
      });
    const status = () => db.select().from(loops).get()?.runJson?.status;
    db.update(assistants)
      .set({ setupVersion: SETUP_VERSION - 1 })
      .run();
    expect((await post()).status).toBe(503);
    expect(relays).toBeEmpty();
    expect(status()).toBeUndefined();
    db.update(assistants).set({ setupVersion: SETUP_VERSION }).run();
    expect((await post()).status).toBe(503);
    expect(status()).toBe("failed");
    expect(db.select().from(hookDeliveries).all()).toBeEmpty();
    wrongHook = false;
    expect((await Promise.all([post(), post(), post()])).map((res) => res.status)).toEqual([
      202, 202, 202,
    ]);
    expect(status()).toBe("received");
    expect(relays).toHaveLength(2);
    for (const req of relays) {
      expect(req.headers.has("authorization") || req.headers.has("cookie")).toBeFalse();
      expect(req.headers.get("x-cohub-webhook-secret") === relay).toBeTrue();
      expect(req.url.includes(relay) || req.url.includes(external)).toBeFalse();
      expect(await req.json()).toEqual({ eventId });
    }
    setSystemTime(now * 1000 + 29_999);
    expect((await post(signedAt + 30)).status).toBe(202);
    expect(relays.length).toBe(2);
    setSystemTime(now * 1000 + 30_000);
    expect((await post()).status).toBe(202);
    expect((await post(signedAt - 1)).status).toBe(202);
    expect(relays.length).toBe(2);
    expect((await post(signedAt + 30)).status).toBe(202);
    expect(relays.length).toBe(3);
    setSystemTime(now * 1000 + 59_999);
    expect((await post(signedAt + 60)).status).toBe(202);
    expect(relays.length).toBe(3);
    setSystemTime(now * 1000 + 60_000);
    expect((await post(signedAt + 30)).status).toBe(202);
    expect((await post(signedAt + 29)).status).toBe(202);
    expect(relays.length).toBe(3);
    expect(commands).toBeEmpty();
    const data = { eventType: "webhook", webhookName: name, hookPath, body: { eventId } };
    expect((await hook("webhook", { ...data, webhookName: "other" })).status).toBe(403);
    expect((await hook("webhook", data)).status).toBe(200);
    expect((await hook("webhook", data)).status).toBe(200);
    expect(status()).toBe("submitted");
    expect(commands).toHaveLength(1);
    expect(commands[0].sessionId).toBe(sessionId);
    expect(commands[0].content[0].text).not.toContain("untrusted input");
    expect(db.select().from(notifications).all()).toBeEmpty();
    const finish = () =>
      hook("turn-settled", {
        sessionId,
        turnId,
        eventType: "session.turn.finalized",
        hookPath: ".cohub/hooks/00-turn-settled.yml",
      });
    expect((await finish()).status).toBe(503);
    expect(status()).toBe("submitted");
    completed = true;
    expect((await finish()).status).toBe(200);
    expect((await finish()).status).toBe(200);
    expect(status()).toBe("completed");
    expect(db.select().from(notifications).all()).toMatchObject([
      { title: "Release ready.", delivery: "silent", collapseKey: `loop:${id}` },
    ]);
    expect(commands).toHaveLength(1);
    expect(authorized).toBeTrue();
    expect((await post()).status).toBe(202);
    expect((await post(signedAt + 60)).status).toBe(202);
    expect(relays.length).toBe(3);
    expect(commands).toHaveLength(1);
  } finally {
    setSystemTime();
    await close();
    await upstream.stop(true);
  }
});
