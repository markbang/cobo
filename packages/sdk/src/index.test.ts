import { expect, test } from "bun:test";
import { type WorkbenchSnapshot } from "@cobo/protocol";
import { CoboError, createCoboClient } from "./index";

const initial: WorkbenchSnapshot = {
  cursor: 10,
  viewer: {
    id: "u",
    displayName: "Lin",
    preferences: { locale: "en", theme: "system", notifications: true },
  },
  thread: [{ id: "m", role: "assistant", status: "streaming", createdAt: 1, parts: [] }],
  decisions: [],
  notifications: [],
  memory: [],
  loops: [],
  artifacts: [],
};

const origin = { messageId: "m", blockId: "b1" };

test("same-origin HTTP actions submit only product data and return validated snapshots", async () => {
  const calls: unknown[] = [];
  const client = createCoboClient({
    async fetch(url, request) {
      calls.push([
        request.method ?? "GET",
        url,
        request.body ? JSON.parse(String(request.body)) : null,
      ]);
      expect(request.credentials).toBe("same-origin");
      expect(request.redirect).toBe("error");
      return url.endsWith("logout") ? new Response(null, { status: 204 }) : Response.json(initial);
    },
  });
  expect(client.loginUrl).toBe("/api/auth/login");
  expect(await client.workbench()).toEqual(initial);
  expect(await client.sendMessage({ text: " hi " })).toEqual(initial);
  const action = { type: "decision.resolve", ...origin, optionId: "yes" } as const;
  await client.interact(action);
  expect(client.artifactUrl({ type: "artifact.open", ...origin, artifactId: "doc" })).toBe(
    "/api/artifacts/doc?messageId=m&blockId=b1",
  );
  const preferences = { locale: "zh-CN", theme: "dark", notifications: false } as const;
  await client.updatePreferences(preferences);
  await client.markRead("n");
  await client.addMemory({ text: "hello" });
  await client.editMemory("a", { text: "world" });
  await client.forgetMemory("a");
  const loop = {
    title: "摘要",
    trigger: { kind: "schedule", cron: "0 8 * * *", timezone: "Asia/Shanghai" },
  } as const;
  await client.createLoop(loop);
  await client.updateLoop("l", { enabled: false });
  await client.logout();
  const extra = { text: "hi", sessionId: "private" };
  await expect(client.sendMessage(extra)).rejects.toMatchObject({ code: "invalid_request" });
  await expect(client.forgetMemory("../private")).rejects.toMatchObject({
    code: "invalid_request",
  });
  expect(calls).toEqual([
    ["GET", "/api/workbench", null],
    ["POST", "/api/messages", { text: "hi" }],
    ["POST", "/api/interactions", action],
    ["PATCH", "/api/preferences", preferences],
    ["POST", "/api/notifications/n/read", null],
    ["POST", "/api/memory", { text: "hello" }],
    ["PUT", "/api/memory/a", { text: "world" }],
    ["DELETE", "/api/memory/a", null],
    ["POST", "/api/loops", loop],
    ["PATCH", "/api/loops/l", { enabled: false }],
    ["POST", "/api/auth/logout", null],
  ]);
});

test("malformed, nested private data, HTTP errors and network failures never surface raw details", async () => {
  const cases: [Response | Error, string][] = [
    [Response.json({ error: "conflict" }, { status: 409 }), "conflict"],
    [new Response("private", { status: 401 }), "unauthorized"],
    [Response.json({ error: "internal", message: "private" }, { status: 500 }), "invalid_response"],
    [new Response("private"), "invalid_response"],
    [
      Response.json({ ...initial, viewer: { ...initial.viewer, accessToken: "private" } }),
      "invalid_response",
    ],
    [
      Response.json({ ...initial, thread: [{ ...initial.thread[0], turnId: "private" }] }),
      "invalid_response",
    ],
    [
      Response.json({
        ...initial,
        artifacts: [{ id: "a", name: "report", mime: "text/plain", path: "private" }],
      }),
      "invalid_response",
    ],
    [new Error("private"), "network"],
  ];
  for (const [response, code] of cases) {
    const client = createCoboClient({
      async fetch() {
        if (response instanceof Error) throw response;
        return response;
      },
    });
    const error = await client.workbench().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(CoboError);
    expect(error).toMatchObject({ code });
    expect(String(error) + JSON.stringify(error)).not.toContain("private");
  }
});

const headers = { "Content-Type": "text/event-stream; charset=utf-8" };
const delta = (text: string) => ({
  type: "message.delta",
  messageId: "m",
  parts: [{ type: "markdown", text }],
});
const frame = (id: number | string, event: unknown) =>
  `id: ${id}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`;
const end = () => new Response(null, { status: 204 });

test("live HTTP resumes from the last complete event only, ignores replays and accepts a fresh snapshot", async () => {
  const ids: (string | null)[] = [];
  const fresh = {
    ...initial,
    cursor: 20,
    memory: [{ id: "a", text: "updated elsewhere", updatedAt: 1 }],
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== "/api/events")
        return new Response(null, { status: 404 });
      ids.push(request.headers.get("Last-Event-ID"));
      switch (ids.length) {
        case 1:
          return new Response(
            ": keepalive\n\n" + frame(11, delta("你")) + frame(12, delta("lost")).slice(0, -2),
            { headers },
          );
        case 2:
          return new Response(null, { status: 503 });
        case 3:
          return new Response(
            frame(11, delta("你")) +
              frame(12, delta("好")) +
              frame(20, { type: "snapshot", snapshot: fresh }),
            { headers },
          );
        default:
          return end();
      }
    },
  });
  try {
    const client = createCoboClient({ origin: server.url.origin, retryMs: 1 });
    const updates: WorkbenchSnapshot[] = [];
    for await (const state of client.watch(initial, AbortSignal.timeout(2000))) updates.push(state);
    expect(ids).toEqual(["10", "11", "11", "20"]);
    expect(updates.map((state) => state.cursor)).toEqual([11, 12, 20]);
    expect(updates[0].thread[0].parts).toEqual([{ type: "markdown", text: "你" }]);
    expect(updates[1].thread[0].parts).toEqual([{ type: "markdown", text: "你好" }]);
    expect(updates[2]).toEqual(fresh);
    expect(initial.thread[0].parts).toEqual([]);
  } finally {
    await server.stop(true);
  }
});

test("network retry and byte-split multiline SSE deliver an intact card with a bound origin", async () => {
  const part = {
    type: "interaction",
    blockId: "b1",
    spec: {
      version: 1,
      fallback: "继续",
      component: {
        kind: "options",
        title: "继续？",
        options: [{ id: "yes", label: "好" }],
      },
    },
  } as const;
  const data = `id: 11\r\ndata: {"type":"message.delta",\r\ndata: "messageId":"m","parts":[${JSON.stringify(part)}]}\r\n\r\n`;
  let requests = 0;
  const client = createCoboClient({
    retryMs: 1,
    async fetch() {
      if (++requests === 1) throw new TypeError("offline");
      if (requests > 2) return end();
      return new Response(
        new ReadableStream({
          start(controller) {
            for (const byte of new TextEncoder().encode(data))
              controller.enqueue(Uint8Array.of(byte));
            controller.close();
          },
        }),
        { headers },
      );
    },
  });
  const updates: WorkbenchSnapshot[] = [];
  for await (const state of client.watch(initial, AbortSignal.timeout(2000))) updates.push(state);
  expect(requests).toBe(3);
  expect(updates).toHaveLength(1);
  expect(updates[0].thread[0]).toMatchObject({ id: "m", parts: [part] });
});

test("bad SSE framing, data, origins, cursors or authorization are terminal, not retried or echoed", async () => {
  for (const bad of [
    "id: 11\ndata: private\n\n",
    `data: ${JSON.stringify(delta("no id"))}\n\n`,
    frame("11x", delta("invalid")),
    frame(11, delta("<interaction-json>{")),
    frame(11, { ...delta("invalid"), spaceId: "private" }),
    frame(11, { ...delta("invalid"), messageId: "other" }),
    frame(11, { type: "snapshot", snapshot: initial }),
    frame(11, {
      type: "snapshot",
      snapshot: { ...initial, cursor: 11, viewer: { ...initial.viewer, id: "other" } },
    }),
    new Response("private"),
    new Response("private", { status: 401 }),
  ]) {
    let calls = 0;
    const client = createCoboClient({
      retryMs: 1,
      async fetch() {
        if (++calls > 1) return end();
        return typeof bad === "string" ? new Response(bad, { headers }) : bad;
      },
    });
    const stream = client.watch(initial, AbortSignal.timeout(1000));
    const code =
      bad instanceof Response && bad.status === 401 ? "unauthorized" : "invalid_response";
    await expect(stream.next()).rejects.toMatchObject({ code, message: code });
    expect(calls).toBe(1);
  }
});

test("abort releases the open stream rather than reconnecting", async () => {
  const controller = new AbortController();
  let cancelled = false;
  const client = createCoboClient({
    async fetch() {
      return new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(new TextEncoder().encode(frame(11, delta("live"))));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers },
      );
    },
  });
  const stream = client.watch(initial, controller.signal);
  expect((await stream.next()).done).toBe(false);
  controller.abort();
  expect((await stream.next()).done).toBe(true);
  expect(cancelled).toBe(true);
});

test("abort stops a pending reconnect", async () => {
  const controller = new AbortController();
  let calls = 0;
  const client = createCoboClient({
    async fetch() {
      calls++;
      setTimeout(() => controller.abort(), 5);
      throw new Error("offline");
    },
  });
  expect((await client.watch(initial, controller.signal).next()).done).toBe(true);
  expect(calls).toBe(1);
});
