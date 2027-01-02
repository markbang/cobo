import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createCohubClient, HttpError } from "@neta-art/cohub";
import { findUser, registerUser } from "./auth/users";
import { setupAutomation } from "./cli/automation";
import { FakeCohubAdapter, SdkCohubAdapter } from "./cohub";
import { assistants, loops, messages } from "./db";
import { prepareMain } from "./epoch";
import { createApiRuntime } from "./index";
import { loopSettlementPath } from "./provision/hooks";
import { syncRole } from "./team";
import { addAgentCard } from "./thread";

const origin = "https://cobo.invalid";
const role = "bots/cos/ROLE.md";
const shared = "memory/cobo.json";
const trigger = ".cohub/hooks/trigger-watch.yml";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  jest.useRealTimers();
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture() {
  const { app, service, close } = createApiRuntime({
    NODE_ENV: "test",
    COBO_INTEGRATION: "agent",
    COBO_ORIGIN: origin,
    COBO_DB_PATH: ":memory:",
    COBO_PLATFORM_MOD_SPACE_ID: "mod",
    COHUB_SPACE_ID: "host",
    COHUB_BASE_URL: "https://offline.invalid",
    LOGTO_APP_ID: "fixture",
    LOGTO_APP_SECRET: randomBytes(32).toString("hex"),
    LOGTO_COOKIE_SECRET: randomBytes(32).toString("hex"),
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
  const owner = { ...findUser(db, profile)!, accessToken: "fixture" };
  spyOn(service.auth, "readPrincipal").mockResolvedValue(owner);
  const local = await new FakeCohubAdapter("alice").createSpace({ origin, modSpaceId: "mod" });
  const getSpace = SdkCohubAdapter.prototype.getSpace;
  const adapter = spyOn(SdkCohubAdapter.prototype, "getSpace").mockResolvedValue(local);
  cleanups.push(async () => {
    adapter.mockRestore();
    await close();
  });
  const spaceId = local.id;
  const mainSessionId = await local.createSession("main");
  db.insert(assistants)
    .values({
      userId: owner.userId,
      cohubSpaceId: spaceId,
      mainSessionId,
      setupVersion: -1,
      spaceState: "ready",
    })
    .run();
  const ctx = await service.run(owner, (ctx) => ctx);
  await syncRole(ctx);
  db.insert(loops)
    .values({
      userId: ctx.userId,
      botId: "cos",
      id: "watch",
      title: "Watch",
      hookName: "trigger-watch",
      triggerJson: { kind: "change", source: "memory" },
    })
    .run();
  await setupAutomation(ctx);

  const root = `/api/spaces/${spaceId}`;
  const polls: number[] = [];
  const batches: string[][] = [];
  const states = ["running", "completed"];
  const requests: string[] = [];
  let receive: ((event: MessageEvent) => void) | undefined;
  function notify(id = "setup", target = spaceId) {
    const data = JSON.stringify({
      id: "notification",
      timestamp: Date.now(),
      domain: "space",
      type: "task.updated",
      spaceId: target,
      payload: { task: { id, status: "completed" }, changed: ["status"] },
    });
    receive?.(new MessageEvent("message", { data }));
  }
  const client = createCohubClient({
    baseUrl: "https://offline.invalid",
    getAccessToken: () => "fixture",
    websocket: {
      autoReconnect: false,
      connectTimeoutMs: 65_000,
      WebSocketImpl: class {
        constructor() {
          receive = (event) => this.onmessage?.(event);
        }
        readyState = 0;
        onopen = null;
        onmessage: ((event: MessageEvent) => void) | null = null;
        onerror = null;
        onclose = null;
        send() {}
        close() {}
      },
    },
    fetch: (async (url: string, init: RequestInit) => {
      const { pathname, searchParams } = new URL(url);
      const json = Response.json;
      requests.push(pathname);
      if (pathname === root) return json({ id: spaceId, userUuid: "alice" });
      if (pathname === `/api/sessions/${mainSessionId}`)
        return json({ session: { id: mainSessionId, spaceId, userUuid: "alice" } });
      if (pathname === `${root}/mods`)
        return json({
          items: [
            {
              spaceId,
              enabled: true,
              mountSlug: "cobo",
              mountPath: "/mods/cobo",
              modSpaceId: "mod",
            },
          ],
        });
      if (pathname === `${root}/commands`) return json({ taskRunId: "setup" });
      if (pathname === "/api/tasks/setup") {
        polls.push(Date.now());
        const status = states.shift() ?? "running";
        if (status === "denied") return new Response(null, { status: 403 });
        return json({ run: { id: "setup", spaceId, status, result: { exitCode: 0 } } });
      }
      if (pathname === `${root}/fs/files` || (pathname === `${root}/fs/file` && !init.body)) {
        const paths: string[] = init.body
          ? JSON.parse(String(init.body)).paths
          : [searchParams.get("path")];
        batches.push(paths.sort());
        const files = await Promise.all(
          paths.map(async (path) => ({
            path,
            encoding: "utf-8",
            ...(await local.files.read(path)),
          })),
        );
        return json(init.body ? { files, errors: [] } : files[0]);
      }
      throw new Error(`Unexpected SDK call: ${pathname}`);
    }) as typeof fetch,
  });
  cleanups.push(async () => {
    await client.disconnect();
    client.dispose();
  });
  const sdk = new SdkCohubAdapter("alice", client);
  adapter.mockImplementation(async (id) => {
    const space = await getSpace.call(sdk, id);
    space.stream = async function* (input) {
      await new Promise((resolve) =>
        input.signal!.addEventListener("abort", resolve, { once: true }),
      );
      yield* local.stream(input);
    };
    return space;
  });
  const send = (kind: string) => {
    if (kind === "interactions")
      addAgentCard(ctx, "previous", "question", {
        version: 1,
        fallback: "Next?",
        component: { kind: "options", title: "Next?", options: [{ id: "go", label: "Go" }] },
      });
    return app.request(`/api/${kind}`, {
      method: "POST",
      headers: { origin, "content-type": "application/json", "x-cobo-allow-agent": owner.userId },
      body: JSON.stringify(
        kind === "messages"
          ? { text: "Go" }
          : {
              type: "option.send",
              messageId: ctx.feed.snapshot().thread[0].id,
              blockId: "question",
              optionId: "go",
            },
      ),
    });
  };
  return { ctx, send, states, polls, batches, requests, adapter, notify };
}

test.each(["messages", "interactions"])(
  "idle %s reaches the thinking snapshot in one file batch",
  async (kind) => {
    const { ctx, send, polls, batches, requests } = await fixture();
    const reader = ctx.feed.subscribe(new Request(origin), () => true).body!.getReader();
    await reader.read();
    await reader.read();
    jest.useFakeTimers();
    const start = Date.now();
    const frame = reader
      .read()
      .then(({ value }) => ({ text: new TextDecoder().decode(value), at: Date.now() - start }));
    const sent = Promise.resolve(send(kind)).then(async (response) => ({
      status: response.status,
      elapsed: Date.now() - start,
      snapshot: await response.json(),
    }));
    await jest.advanceTimersByTimeAsync(2500);
    const { status, elapsed, snapshot } = await sent;
    expect(status).toBe(200);
    expect(snapshot.bots[0].status).toBe("thinking");
    const published = await frame;
    expect(published.text).toContain('"status":"thinking"');
    await reader.cancel();
    const rows = ctx.db.select().from(messages).all();
    expect(rows.filter((row) => row.itemJson.role === "user")).toHaveLength(1);
    expect({
      elapsed,
      sse: published.at,
      polls: polls.map((t) => t - start),
      batches,
      calls: requests.length,
    }).toEqual({
      elapsed: expect.any(Number),
      sse: expect.any(Number),
      polls: [0, 200],
      batches: [
        [
          role,
          trigger,
          loopSettlementPath,
          shared,
          "bots/cos/memory/cobo.json",
          "bots/pm/memory/cobo.json",
        ].sort(),
      ],
      calls: 7,
    });
    expect(published.at).toBeLessThanOrEqual(elapsed);
    expect(elapsed).toBeLessThan(1000);
  },
);

test.each(["completed", "denied"])(
  "SDK task updates wake a single authoritative read (%s)",
  async (status) => {
    const { ctx, states, send, polls, batches, notify } = await fixture();
    states[1] = status;
    jest.useFakeTimers();
    const start = Date.now();
    const sent = send("messages");
    await jest.advanceTimersByTimeAsync(20);
    notify("another");
    notify("setup", "another");
    await jest.advanceTimersByTimeAsync(145);
    expect(polls).toHaveLength(1);
    notify();
    notify();
    await jest.advanceTimersByTimeAsync(500);
    expect((await sent).status).toBe(status === "completed" ? 200 : 403);
    expect(polls.map((t) => t - start)).toEqual([0, 165]);
    if (status === "denied") {
      expect(batches).toBeEmpty();
      expect(ctx.db.select().from(messages).all()).toBeEmpty();
    }
  },
);

test("an interaction probe still wakes from a longer backoff", async () => {
  const { send, states, notify, polls } = await fixture();
  states.unshift("pending", "running", "running");
  jest.useFakeTimers();
  const start = Date.now();
  const sent = send("interactions");
  await jest.advanceTimersByTimeAsync(870);
  notify();
  await jest.advanceTimersByTimeAsync(1000);
  expect((await sent).status).toBe(200);
  expect(polls.map((t) => t - start)).toEqual([0, 200, 400, 800, 870]);
});

test.each(["failed", "denied", "timeout"])(
  "probe %s never proceeds to workspace reads or a user row",
  async (fault) => {
    const { ctx, states, send, polls, batches } = await fixture();
    states.splice(0, 2, "pending", "running");
    if (fault !== "timeout") states.push(fault);
    jest.useFakeTimers();
    const start = Date.now();
    const sent = Promise.resolve(send("messages")).then((response) => [
      response.status,
      Date.now() - start,
    ]);
    await jest.advanceTimersByTimeAsync(61_000);
    if (fault === "timeout") {
      expect(await sent).toEqual([503, 60_000]);
      expect(polls.map((t) => t - start)).toEqual([
        0,
        200,
        400,
        800,
        1600,
        ...Array.from({ length: 29 }, (_, i) => 3200 + 2000 * i),
      ]);
    } else {
      expect(await sent).toEqual([fault === "denied" ? 403 : 503, 400]);
      expect(polls).toHaveLength(3);
    }
    expect(batches).toBeEmpty();
    expect(ctx.db.select().from(messages).all()).toBeEmpty();
  },
);

test.each(["messages", "interactions"])(
  "a denied hook drains %s reads before returning, without repairs or publication",
  async (kind) => {
    const { ctx, send, adapter } = await fixture();
    ctx.space.prepareAgent = async () => {};
    adapter.mockResolvedValue(ctx.space);
    const read = ctx.space.files.read.bind(ctx.space.files);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const writes = spyOn(ctx.space.files, "write");
    const publish = spyOn(ctx.feed, "setMemory");
    spyOn(ctx.space.files, "read").mockImplementation(async (path) => {
      if (path === trigger) throw new HttpError("denied", 403, null);
      if (path === loopSettlementPath) throw new HttpError("unavailable", 503, null);
      if (path === role) return null;
      if (path === shared) {
        started.resolve();
        await release.promise;
        return null;
      }
      return read(path);
    });
    let settled = false;
    const sent = Promise.resolve(send(kind)).finally(() => {
      settled = true;
    });
    await Promise.race([started.promise, sent]);
    await new Promise((resolve) => setImmediate(resolve));
    release.resolve();
    expect(settled).toBeFalse();
    expect((await sent).status).toBe(403);
    expect(writes).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(ctx.feed.snapshot().thread.filter((item) => item.role === "user")).toBeEmpty();
  },
);

test("hook repairs wait for all batches and refresh memory after readback", async () => {
  const { ctx } = await fixture();
  ctx.space.prepareAgent = async () => {};
  const loop = ctx.db.select().from(loops).get()!;
  for (const id of ["second", "third", "fourth"])
    ctx.db
      .insert(loops)
      .values({ ...loop, id, hookName: `trigger-${id}` })
      .run();
  const { files } = ctx.space;
  const read = files.read.bind(files);
  const write = files.write.bind(files);
  const before = JSON.parse((await read(shared))!.content);
  const entries = [{ id: "entry", text: "After repair", updatedAt: 1 }];
  let deny = true;
  let hookReads = 0;
  spyOn(files, "read").mockImplementation(async (path) => {
    if (path.startsWith(".cohub/hooks/") && ++hookReads === 5 && deny)
      throw new HttpError("denied", 403, null);
    return read(path);
  });
  const repairs = spyOn(files, "write").mockImplementation(async (input) => {
    await write(input);
    await write({
      path: shared,
      encoding: "utf-8",
      content: JSON.stringify({ ...before, entries }),
    });
  });
  await expect(prepareMain(ctx, true)).rejects.toMatchObject({ status: 403 });
  expect(repairs).not.toHaveBeenCalled();
  deny = false;
  await prepareMain(ctx, true);
  expect(repairs).toHaveBeenCalledTimes(3);
  expect(ctx.feed.memoryEntries).toEqual(entries);
});
