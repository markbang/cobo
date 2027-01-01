import { afterEach, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { WorkbenchSnapshot } from "@cobo/protocol";
import { createCohubClient } from "@neta-art/cohub";
import { eq } from "drizzle-orm";
import * as memory from "./agent-pass";
import { findUser, registerUser } from "./auth/users";
import { assistants, bots, messages, workers } from "./db";
import type { Feed } from "./feed";
import { Service } from "./service";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function fixture() {
  const requests: string[] = [];
  const observed = Promise.withResolvers<void>();
  const remote = Promise.withResolvers<void>();
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      requests.push(`${req.method} ${pathname}`);
      const match = /^\/api\/sessions\/main\/turns\/(wakeup|silent|late|stopped|T[012])$/.exec(
        pathname,
      );
      if (match && req.headers.get("authorization") === "Bearer browser") {
        const id = match[1];
        observed.resolve();
        if (id !== "wakeup") await remote.promise;
        return Response.json({
          session: { id: "main", spaceId: "personal", userUuid: "alice" },
          turn: {
            id,
            sessionId: "main",
            userUuid: "alice",
            executionKind: "agent",
            userText: `source-${id}`,
            intent: id === "T1" || id === "T2" ? "steer" : "followup",
            status: id === "stopped" ? "failed" : "completed",
            ...(id === "T0" && {
              status: "interrupted",
              summary: { reason: "steer", continuedByTurnId: "T1" },
            }),
            ...(id === "T1" && {
              status: "merged",
              summary: { reason: "merge", mergedIntoTurnId: "T2" },
            }),
            assistantText: "never import private notes",
          },
        });
      }
      return pathname === "/api/spaces/personal" && req.method === "GET"
        ? Response.json({ id: "personal", userUuid: "alice" })
        : new Response(null, { status: 404 });
    },
  });
  const service = new Service({
    NODE_ENV: "test",
    COBO_INTEGRATION: "agent",
    COBO_DB_PATH: ":memory:",
    COBO_ORIGIN: "https://cobo.invalid",
    COHUB_SPACE_ID: "deployment",
    COBO_PLATFORM_MOD_SPACE_ID: "extension",
    COHUB_BASE_URL: upstream.url.origin,
    LOGTO_APP_ID: "fixture",
    LOGTO_APP_SECRET: randomBytes(32).toString("hex"),
    LOGTO_COOKIE_SECRET: randomBytes(32).toString("hex"),
  });
  cleanups.push(async () => {
    remote.resolve();
    await service.close();
    await upstream.stop(true);
  });
  const { db } = service;
  const profile = {
    logtoSub: "alice",
    cohubUserId: "alice",
    displayName: "Alice",
    avatarUrl: null,
    email: null,
  };
  registerUser(db, profile);
  const owner = findUser(db, profile)!;
  const binding = {
    userId: owner.userId,
    cohubSpaceId: "personal",
    mainSessionId: "main",
    memorySessionId: "memory",
    spaceState: "ready",
    setupVersion: -1,
  } as const;
  function execution() {
    const iat = Math.floor(Date.now() / 1000);
    return {
      ...owner,
      grant: {
        actorUserId: owner.cohubUserId,
        spaceId: binding.cohubSpaceId,
        sessionId: binding.mainSessionId,
        turnId: "active",
        source: "turn",
        scopes: ["space.view", "file.view", "session.view", "session.prompt.fullaccess"],
        iat,
        exp: iat + 300,
      },
      client: createCohubClient({ baseUrl: upstream.url.origin, getAccessToken: () => "fixture" }),
    };
  }
  const browser = { ...owner, accessToken: "browser" };
  return {
    service,
    db,
    requests,
    execution,
    binding,
    browser,
    observed: observed.promise,
    release: remote.resolve,
  };
}

async function settled(feed: Feed) {
  const stream = feed.subscribe(
    new Request("https://cobo.invalid/api/events", { signal: AbortSignal.timeout(3000) }),
    () => true,
  );
  for await (const bytes of stream.body!) {
    const data = new TextDecoder().decode(bytes).split("data: ")[1];
    if (!data) continue;
    const state: WorkbenchSnapshot = JSON.parse(data).snapshot;
    if (!state.thread.some(({ status }) => status === "streaming")) return state.thread;
  }
  throw new Error("Missing terminal snapshot");
}

const existingOnly = { existingOnly: true };

test("agent execution cannot provision, repair, or open an unrelated workspace", async () => {
  const { service, db, requests, execution, binding } = fixture();
  const open = () => service.run(execution(), () => true, existingOnly);
  await expect(open()).rejects.toThrow("forbidden");
  expect(db.select().from(assistants).all()).toBeEmpty();
  db.insert(assistants)
    .values({ ...binding, spaceState: "provisioning" })
    .run();
  await expect(open()).rejects.toThrow("forbidden");
  db.update(assistants).set({ spaceState: "ready", setupVersion: 0 }).run();
  await expect(open()).rejects.toThrow("forbidden");
  db.update(assistants).set({ setupVersion: -1, cohubSpaceId: "other" }).run();
  await expect(open()).rejects.toThrow("forbidden");
  db.update(assistants).set({ cohubSpaceId: binding.cohubSpaceId }).run();
  await expect(service.run(execution(), () => true)).rejects.toThrow("forbidden");
  const stale = execution();
  stale.grant.exp = stale.grant.iat;
  const dispose = spyOn(stale.client, "dispose");
  await expect(service.run(stale, () => true, existingOnly)).rejects.toThrow("unauthorized");
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(requests).toEqual([]);
});

test("only first workbench access recovers interrupted turns and respects already delivered replies", async () => {
  const { service, db, requests, execution, binding, browser, observed, release } = fixture();
  db.insert(assistants).values(binding).run();
  db.update(bots)
    .set({ mainSessionId: "pm-main", memorySessionId: "pm-memory" })
    .where(eq(bots.slug, "pm"))
    .run();
  const add = (id: string, turn: string | null, role: "user" | "assistant", session = "main") => {
    db.insert(messages)
      .values({
        id,
        userId: binding.userId,
        cohubSessionId: session,
        cohubTurnId: turn,
        agentPromptHash: id === "legacy" ? "old-hash" : null,
        itemJson: {
          id,
          role,
          createdAt: 1,
          parts: [{ type: "markdown", text: id }],
          status: role === "user" || id === "legacy" ? "streaming" : "complete",
        },
      })
      .run();
  };
  add("answered", "first", "user");
  add("delivery", "first", "assistant");
  add("interrupted", "second", "user");
  add("unrelated", "second", "assistant", "other-main");
  add("legacy", "old", "assistant");
  add("no-turn", null, "user");
  add("not-owner", "wrong", "user", "pm-main");
  add("pending", "late", "user");
  add("silent", "silent", "user");
  add("stopped", "stopped", "user");
  const feed = await service.run(execution(), ({ feed }) => feed, existingOnly);
  feed.setMemory([]);
  expect(feed.snapshot().thread[0].status).toBe("streaming");
  const open = () => service.run(browser, ({ feed }) => feed.snapshot().thread);
  const initial = await open();
  expect(initial.find(({ id }) => id === "pending")?.status).toBe("streaming");
  expect(initial.find(({ id }) => id === "no-turn")?.status).toBe("failed");
  expect(initial.find(({ id }) => id === "not-owner")?.status).toBe("failed");
  await observed;
  await service.run(
    execution(),
    ({ feed }) => {
      add("late-delivery", "late", "assistant");
      feed.publish();
    },
    existingOnly,
  );
  expect((await open()).find(({ id }) => id === "pending")?.status).toBe("streaming");
  release();
  const thread = await settled(feed);
  expect(thread.find(({ id }) => id === "pending")?.status).toBe("complete");
  expect(thread.find(({ id }) => id === "silent")?.status).toBe("complete");
  expect(thread.find(({ id }) => id === "stopped")?.status).toBe("failed");
  expect(JSON.stringify(thread)).not.toContain("private notes");
  expect(thread.filter(({ id }) => id === "late-delivery")).toHaveLength(1);
  expect(requests.filter((path) => path.endsWith("/turns/late"))).toHaveLength(1);
  expect(
    requests.some((path) => path.includes("/turns/wrong") || path.startsWith("POST")),
  ).toBeFalse();
  expect(thread.find(({ id }) => id === "answered")?.status).toBe("complete");
  expect(thread.find(({ id }) => id === "interrupted")).toMatchObject({
    status: "failed",
    parts: [{ type: "markdown", text: "interrupted" }],
  });
  expect(thread.find(({ id }) => id === "legacy")).toMatchObject({
    status: "failed",
    parts: [],
    canRecheck: true,
  });
  add("working", "third", "user");
  expect((await open()).at(-1)?.status).toBe("streaming");
});

test.each([false, true])(
  "restart binds the whole steer chain once (partly settled: %s)",
  async (partial) => {
    const { service, db, binding, execution, browser, release, requests } = fixture();
    db.insert(assistants).values(binding).run();
    db.update(bots)
      .set({ mainSessionId: "pm-main", memorySessionId: "pm-memory" })
      .where(eq(bots.slug, "pm"))
      .run();
    const tasks = ["First request", "Follow-up", "Final change"];
    tasks.forEach((text, index) => {
      const id = `question-${index}`;
      const completed = partial && index === 0;
      db.insert(messages)
        .values({
          id,
          userId: binding.userId,
          cohubSessionId: "main",
          cohubTurnId: completed ? "T2" : `T${index}`,
          itemJson: {
            id,
            role: "user",
            parts: [{ type: "markdown", text }],
            status: completed ? "complete" : "streaming",
            createdAt: 1,
          },
          createdAt: 1,
        })
        .run();
    });
    const pass = spyOn(memory, "afterAgentTurn").mockResolvedValue(undefined);
    try {
      await service.run(execution(), ({ feed }) => feed.setMemory([]), existingOnly);
      const feed = await service.run(browser, ({ feed }) => feed);
      release();
      const thread = await settled(feed);
      expect(thread.map((item) => item.status)).toEqual(Array(3).fill("complete"));
      expect(
        db
          .select()
          .from(messages)
          .all()
          .map((row) => row.cohubTurnId),
      ).toEqual(["T2", "T2", "T2"]);
      await service.run(browser, () => {});
      expect(pass).toHaveBeenCalledTimes(1);
      expect(pass.mock.calls[0].slice(1, 3)).toEqual(["T2", tasks]);
      expect(requests.every((request) => request.startsWith("GET"))).toBeTrue();
      expect(JSON.stringify(thread)).not.toMatch(/private notes|source-T/);
    } finally {
      pass.mockRestore();
    }
  },
);

test("only a verified workbench visit resumes an unfinished collaboration after a restart", async () => {
  const { service, db, requests, execution, binding, browser, observed } = fixture();
  db.insert(assistants).values(binding).run();
  db.update(bots)
    .set({ mainSessionId: "pm-main", memorySessionId: "pm-memory" })
    .where(eq(bots.slug, "pm"))
    .run();
  db.insert(workers)
    .values({
      userId: binding.userId,
      botId: "cos",
      cohubSpaceId: binding.cohubSpaceId,
      ownerSessionId: binding.mainSessionId,
      id: "job",
      sessionId: "private-worker",
      spawnKey: "job-key",
      turnId: "worker-turn",
      status: "reported",
      wakeTurnId: "wakeup",
    })
    .run();
  await service.run(execution(), ({ feed }) => feed.setMemory([]), existingOnly);
  await service.run(browser, () => {}, existingOnly);
  expect(requests).toEqual(Array(2).fill("GET /api/spaces/personal"));
  const open = () => service.run(browser, ({ feed }) => feed.snapshot());
  await open();
  await observed;
  expect((await open()).thread).toBeEmpty();
  expect(requests.filter((path) => path.endsWith("/turns/wakeup"))).toHaveLength(1);
});

test("callbacks share the live feed and keep their own adapter until every job settles", async () => {
  const { service, db, requests, execution, binding } = fixture();
  db.insert(assistants).values(binding).run();
  db.insert(messages)
    .values({
      userId: binding.userId,
      id: "question",
      cohubSessionId: binding.mainSessionId,
      cohubTurnId: "active",
      itemJson: {
        id: "question",
        role: "user",
        parts: [{ type: "markdown", text: "What changed?" }],
        status: "streaming",
        createdAt: 1,
      },
    })
    .run();
  const caller = execution();
  const dispose = spyOn(caller.client, "dispose");
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const child = Promise.withResolvers<void>();
  try {
    const feed = await service.run(
      caller,
      ({ feed, background }) => {
        background(first.promise);
        background(second.promise.then(() => background(child.promise)));
        return feed;
      },
      existingOnly,
    );
    first.reject(new Error("failed observer"));
    const next = () => service.run(execution(), ({ feed }) => feed, existingOnly);
    expect(await next()).toBe(feed);
    expect(dispose).not.toHaveBeenCalled();
    second.resolve();
    await service.exclusive(binding.userId, async (current) => {
      expect(current).toBe(feed);
    });
    expect(dispose).not.toHaveBeenCalled();
    child.resolve();
    expect(await next()).toBe(feed);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(db.select().from(messages).get()?.itemJson.status).toBe("streaming");
    expect(requests).toEqual(Array(3).fill("GET /api/spaces/personal"));
  } finally {
    first.resolve();
    second.resolve();
    child.resolve();
  }
});
