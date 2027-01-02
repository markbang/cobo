import { expect, test } from "bun:test";
import {
  AVATAR_MAX_BYTES,
  type CreateBot,
  type ThreadItem,
  type WorkbenchSnapshot,
} from "@cobo/protocol";
import { CoboError, createCoboClient, type WriteKey } from "./index";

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
const specialist = {
  slug: "design-2",
  name: "Design",
  role: "Design products",
  instructions: "Draft wireframes.",
  antiJobs: "Do not implement.",
  avatar: "indigo",
} satisfies CreateBot;
const botId = specialist.slug;
const team = {
  ...initial,
  cursor: 11,
  bots: [
    {
      ...specialist,
      slug: "cos",
      name: "CoS",
      avatar: "cos",
      isPrimary: true,
      starters: [],
      status: "thinking",
      pendingCount: 0,
    },
    { ...specialist, isPrimary: false, starters: ["Draft"], status: "working", pendingCount: 1 },
  ],
  handoffs: [
    {
      id: "h",
      fromBotId: "cos",
      toBotId: botId,
      goal: "Wireframes",
      status: "completed",
      report: "Draft ready",
      artifactIds: ["doc"],
      createdAt: 1,
      updatedAt: 2,
    },
  ],
  thread: [
    { ...initial.thread[0], botId: "cos" },
    { ...initial.thread[0], id: "m2", botId },
  ],
  decisions: [
    {
      id: "d",
      botId,
      messageId: "m2",
      blockId: "b1",
      status: "pending",
      title: "Ship?",
      options: [{ id: "yes", label: "Yes" }],
      optionId: null,
    },
  ],
  notifications: [
    { id: "n", botId, title: "Ready", delivery: "silent", createdAt: 2, readAt: null },
  ],
  memory: [
    { id: "a", text: "shared", updatedAt: 1 },
    { id: "b", botId, text: "scoped", updatedAt: 2 },
  ],
  loops: [
    {
      id: "l",
      botId,
      title: "Review",
      trigger: { kind: "webhook" },
      enabled: true,
      lastTriggeredAt: null,
    },
  ],
  artifacts: [{ id: "doc", botId, name: "Draft.md", mime: "text/markdown" }],
} satisfies WorkbenchSnapshot;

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
    ["POST", "/api/messages", { text: " hi " }],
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

test("write keys travel as a header pair independent of task consent and payload", async () => {
  const calls: unknown[] = [];
  const client = createCoboClient({
    async fetch(url, request) {
      const headers = new Headers(request.headers);
      calls.push([
        url,
        headers.get("Idempotency-Key"),
        headers.get("X-Cobo-Viewer"),
        headers.get("X-Cobo-Allow-Agent"),
        request.body && JSON.parse(String(request.body)),
      ]);
      return Response.json(initial);
    },
  });
  const key = (clientRequestId: string): WriteKey => ({ clientRequestId, viewerId: "u" });
  const message = { text: "  hi\n", botId };
  const action = { type: "decision.resolve", ...origin, optionId: "yes" } as const;
  const loop = { title: "Review", trigger: { kind: "webhook" } } as const;
  await client.sendMessage(message, "u", key("r1"));
  await client.sendMessage(message, undefined, key("r2"));
  await client.interact(action, "u", key("r3"));
  await client.createLoop(loop, "u", key("r4"));
  await client.runLoop("l", "u", key("r5"));
  await client.addMemory({ text: "memo" }, botId, key("r6"));
  await client.createBot(specialist, key("r7"));
  await client.sendMessage(message, "u");
  for (const invalid of [key(""), key("a".repeat(129)), { ...key("r8"), viewerId: "bad/id" }])
    await expect(client.sendMessage(message, undefined, invalid)).rejects.toMatchObject({
      code: "invalid_request",
    });
  expect(calls).toEqual([
    ["/api/messages", "r1", "u", "u", message],
    ["/api/messages", "r2", "u", null, message],
    ["/api/interactions", "r3", "u", "u", action],
    ["/api/loops", "r4", "u", "u", loop],
    ["/api/loops/l/run", "r5", "u", "u", undefined],
    ["/api/bots/design-2/memory", "r6", "u", null, { text: "memo" }],
    ["/api/bots", "r7", "u", null, specialist],
    ["/api/messages", null, null, "u", message],
  ]);
});

test("message and memory requests and snapshots preserve indentation and final newlines", async () => {
  const text = "    if ready:\n        print('好')  \n\n";
  const bodies: unknown[] = [];
  const client = createCoboClient({
    async fetch(_, request) {
      bodies.push(JSON.parse(String(request.body)));
      return Response.json({ ...initial, memory: [{ id: "a", text, updatedAt: 1 }] });
    },
  });
  await client.sendMessage({ text });
  await client.addMemory({ text });
  const snapshot = await client.editMemory("a", { text });
  expect(snapshot.memory[0].text).toBe(text);
  const blank = { text: " \n\t" };
  await expect(client.sendMessage(blank)).rejects.toMatchObject({ code: "invalid_request" });
  await expect(client.addMemory(blank)).rejects.toMatchObject({ code: "invalid_request" });
  await expect(client.editMemory("a", blank)).rejects.toMatchObject({ code: "invalid_request" });
  expect(bodies).toEqual([{ text }, { text }, { text }]);
});

test("legacy protocol examples remain inert in history without invalidating a snapshot", async () => {
  const text = "<interaction-json>{}</interaction-json>";
  const example: ThreadItem = {
    ...initial.thread[0],
    id: "legacy",
    role: "user",
    status: "complete",
    parts: [{ type: "markdown", text }],
  };
  const history = {
    ...team,
    bots: [{ ...team.bots[0], instructions: text, antiJobs: text }, team.bots[1]],
    memory: [{ ...team.memory[0], text }],
    thread: [example, ...team.thread],
  };
  const client = createCoboClient({
    async fetch() {
      return Response.json(history);
    },
  });
  expect(await client.workbench()).toEqual(history);
  example.role = "assistant";
  await expect(client.workbench()).rejects.toMatchObject({ code: "invalid_response" });
  await expect(client.sendMessage({ text })).rejects.toMatchObject({ code: "invalid_request" });
  await expect(client.addMemory({ text })).rejects.toMatchObject({ code: "invalid_request" });
  await expect(client.updateBot(botId, { instructions: text })).rejects.toMatchObject({
    code: "invalid_request",
  });
});

test("loop consent is scoped to the requesting viewer, including bodyless trial runs", async () => {
  const calls: unknown[] = [];
  const client = createCoboClient({
    async fetch(url, request) {
      const headers = new Headers(request.headers);
      expect(request.mode).toBe("same-origin");
      expect(request.credentials).toBe("same-origin");
      expect(headers.has("origin")).toBe(false);
      calls.push([
        request.method,
        url,
        headers.get("x-cobo-allow-agent"),
        headers.get("content-type"),
        request.body && JSON.parse(String(request.body)),
      ]);
      return Response.json(initial);
    },
  });
  const loop = { title: "Review", trigger: { kind: "webhook" } } as const;
  await client.createLoop(loop, "alice");
  await client.updateLoop("l", { enabled: false }, "alice");
  await client.updateLoop("l", { enabled: true }, "alice");
  await client.runLoop("l", "alice");
  await client.runLoop("l");
  await client.createLoop(loop);
  await client.updateLoop("l", { enabled: false });
  await expect(client.runLoop("l", "")).rejects.toMatchObject({ code: "invalid_request" });
  await expect(client.createLoop(loop, "bad/id")).rejects.toMatchObject({
    code: "invalid_request",
  });
  const json = "application/json";
  expect(calls).toEqual([
    ["POST", "/api/loops", "alice", json, loop],
    ["PATCH", "/api/loops/l", "alice", json, { enabled: false }],
    ["PATCH", "/api/loops/l", "alice", json, { enabled: true }],
    ["POST", "/api/loops/l/run", "alice", null, undefined],
    ["POST", "/api/loops/l/run", null, null, undefined],
    ["POST", "/api/loops", null, json, loop],
    ["PATCH", "/api/loops/l", null, json, { enabled: false }],
  ]);
});

test("team mutations validate snapshots, scoping memory by route and new work by body", async () => {
  const calls: unknown[] = [];
  const client = createCoboClient({
    async fetch(url, request) {
      calls.push([request.method, url, request.body ? JSON.parse(String(request.body)) : null]);
      return Response.json(team);
    },
  });
  expect(await client.createBot({ ...specialist, name: " Design " })).toEqual(team);
  expect(await client.updateBot(botId, { role: " Review UX " })).toEqual(team);
  await client.addMemory({ text: " memo " }, botId);
  await client.editMemory("b", { text: "revise" }, botId);
  await client.forgetMemory("b", botId);
  await client.addMemory({ text: "personal" }, "cos");
  await client.sendMessage({ text: " hi ", botId });
  const loop = { botId, title: "Review", trigger: { kind: "webhook" } } as const;
  await client.createLoop(loop);
  expect(calls).toEqual([
    ["POST", "/api/bots", specialist],
    ["PATCH", "/api/bots/design-2", { role: "Review UX" }],
    ["POST", "/api/bots/design-2/memory", { text: " memo " }],
    ["PUT", "/api/bots/design-2/memory/b", { text: "revise" }],
    ["DELETE", "/api/bots/design-2/memory/b", null],
    ["POST", "/api/bots/cos/memory", { text: "personal" }],
    ["POST", "/api/messages", { text: " hi ", botId }],
    ["POST", "/api/loops", loop],
  ]);
});

test("avatar uploads send raw bytes and resets send no body, without agent consent", async () => {
  const owner = team.viewer.id;
  const working = { id: crypto.randomUUID(), mime: "video/webm" } as const;
  const next = { ...team, bots: [team.bots[0], { ...team.bots[1], appearance: { working } }] };
  const bytes = Uint8Array.of(0, 1, 128, 255);
  const file = new Blob([bytes], { type: working.mime });
  const calls: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { method, headers, url } = request;
      calls.push([
        method,
        new URL(url).pathname,
        headers.get("X-Cobo-Avatar-Owner"),
        headers.get("X-Cobo-Allow-Agent"),
        headers.get("Content-Type"),
        await request.bytes(),
      ]);
      return Response.json(method === "PUT" ? next : team);
    },
  });
  try {
    const client = createCoboClient({ origin: server.url.origin });
    const path = `/api/avatars/${working.id}`;
    expect(createCoboClient().avatarUrl(working.id)).toBe(path);
    expect(client.avatarUrl(working.id)).toBe(`${server.url.origin}${path}`);
    expect(await client.setAvatar(botId, "working", file, owner)).toEqual(next);
    expect(await client.resetAvatar(botId, owner, "working")).toEqual(team);
    expect(await client.resetAvatar(botId, owner)).toEqual(team);
    const route = `/api/bots/${botId}/avatar`;
    expect(calls).toEqual([
      ["PUT", `${route}/working`, owner, null, working.mime, bytes],
      ["DELETE", `${route}/working`, owner, null, null, new Uint8Array()],
      ["DELETE", route, owner, null, null, new Uint8Array()],
    ]);
  } finally {
    await server.stop(true);
  }
});

test("avatar requests enforce size, MIME and scope before dispatch and validate the response", async () => {
  const calls: RequestInit[] = [];
  const client = createCoboClient({
    async fetch(_, request) {
      calls.push(request);
      return Response.json({ ...team, bots: [{ ...team.bots[0], appearance: { done: {} } }] });
    },
  });
  const upload = (type: string, size = 1) => new Blob([new Uint8Array(size)], { type });
  const file = upload("image/png");
  expect(() => client.avatarUrl("../bots")).toThrow(CoboError);
  for (const send of [
    () => client.setAvatar("../cos", "idle", file, "u"),
    () => client.setAvatar(botId, "idle", file, ""),
    () => client.setAvatar(botId, "../reset-context" as never, file, "u"),
    () => client.setAvatar(botId, "idle", upload("image/png", 0), "u"),
    () => client.setAvatar(botId, "idle", upload("image/png", AVATAR_MAX_BYTES + 1), "u"),
    () => client.resetAvatar("../cos", "u"),
    () => client.resetAvatar(botId, "bad/id"),
    () => client.resetAvatar(botId, "u", "" as never),
  ])
    await expect(send()).rejects.toMatchObject({ code: "invalid_request" });
  for (const type of ["", "application/octet-stream", "image/svg+xml", "video/mp4;codecs=avc1"])
    await expect(client.setAvatar(botId, "idle", upload(type), "u")).rejects.toMatchObject({
      code: "invalid_request",
    });
  expect(calls).toHaveLength(0);
  expect(AVATAR_MAX_BYTES).toBe(5 * 1024 * 1024);
  const limit = upload("image/png", AVATAR_MAX_BYTES);
  await expect(client.setAvatar(botId, "idle", limit, "u")).rejects.toMatchObject({
    code: "invalid_response",
  });
  await expect(client.resetAvatar(botId, "u")).rejects.toMatchObject({ code: "invalid_response" });
  expect(calls).toHaveLength(2);
  for (const request of calls)
    expect(request).toMatchObject({
      mode: "same-origin",
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
    });
});

test("reset context targets only the selected teammate with the viewer's task grant", async () => {
  const calls: unknown[] = [];
  const next = { ...team, agent: true } as const;
  const client = createCoboClient({
    async fetch(url, request) {
      const headers = new Headers(request.headers);
      calls.push([
        request.method,
        url,
        request.mode,
        request.credentials,
        headers.get("x-cobo-allow-agent"),
        headers.get("content-type"),
        request.body,
      ]);
      return Response.json(next);
    },
  });
  expect(await client.resetContext(botId, next.viewer.id)).toEqual(next);
  expect(calls).toEqual([
    [
      "POST",
      "/api/bots/design-2/reset-context",
      "same-origin",
      "same-origin",
      next.viewer.id,
      "application/json",
      "{}",
    ],
  ]);
});

test("invalid scopes never fall back to shared routes or send a request", async () => {
  let calls = 0;
  const client = createCoboClient({
    async fetch() {
      calls++;
      return Response.json(team);
    },
  });
  const forged = { text: "hi", botId };
  for (const send of [
    () => client.createBot(team.bots[0]),
    () => client.updateBot(botId, specialist),
    () => client.updateBot("pm/..", { name: "Other" }),
    () => client.resetContext("../pm", "alice"),
    () => client.resetContext("pm", ""),
    () => client.resetContext("pm", "bad/id"),
    () => client.sendMessage({ text: "hi", botId: "pm?" }),
    () => client.createLoop({ title: "Review", trigger: { kind: "webhook" }, botId: "PM" }),
    () => client.addMemory(forged, "cos"),
    () => client.addMemory({ text: "hi" }, ""),
    () => client.editMemory("b", { text: "hi" }, "../cos"),
    () => client.forgetMemory("b", "prototype"),
  ])
    await expect(send()).rejects.toMatchObject({ code: "invalid_request" });
  expect(calls).toBe(0);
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
    [
      Response.json({ ...team, bots: [{ ...team.bots[0], mainSessionId: "private" }] }),
      "invalid_response",
    ],
    [
      Response.json({ ...team, handoffs: [{ ...team.handoffs[0], context: "private" }] }),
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

test("a stalled transport is aborted without retrying writes, even if it ignores its signal", async () => {
  const attempts: RequestInit[] = [];
  const client = createCoboClient({
    timeoutMs: 10,
    fetch(_, request) {
      attempts.push(request);
      return new Promise(() => {});
    },
  });
  const key = { clientRequestId: "r1", viewerId: "u" };
  await expect(client.sendMessage({ text: "hi" }, "u", key)).rejects.toMatchObject({
    code: "network",
    status: 0,
  });
  expect(attempts).toHaveLength(1);
  expect(attempts[0].signal?.aborted).toBeTrue();
  for (const timeoutMs of [0, -1, NaN, Infinity, 2 ** 31])
    expect(() => createCoboClient({ timeoutMs })).toThrow(RangeError);
});

test("TCP close after headers differs from complete malformed JSON and preserves 401", async () => {
  for (const [status, truncated, expected] of [
    [200, true, { code: "network", status: 0 }],
    [503, true, { code: "network", status: 503 }],
    [401, true, { code: "unauthorized", status: 401 }],
    [200, false, { code: "invalid_response", status: 200 }],
    [503, false, { code: "invalid_response", status: 503 }],
  ] as const) {
    const body = '{"private":';
    const length = truncated ? body.length + 10 : body.length;
    let close: () => void;
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket) {
          close = () => socket.end();
          socket.write(
            `HTTP/1.1 ${status} Test\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n${body}`,
          );
        },
      },
    });
    try {
      const received: number[] = [];
      const client = createCoboClient({
        origin: `http://127.0.0.1:${server.port}`,
        async fetch(url, request) {
          const response = await fetch(url, request);
          received.push(response.status);
          close();
          return response;
        },
      });
      const error = await client.workbench().catch((reason: unknown) => reason);
      expect(received).toEqual([status]);
      expect(error).toBeInstanceOf(CoboError);
      expect(error).toMatchObject(expected);
    } finally {
      server.stop(true);
    }
  }
});

test("deadlines cover partial JSON bodies over HTTP, including errors and webhook config", async () => {
  const received: number[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const status = new URL(request.url).pathname === "/api/workbench" ? 401 : 200;
      const body = new ReadableStream({
        start(stream) {
          stream.enqueue(new TextEncoder().encode('{"private":"'));
        },
      });
      return new Response(body, { status, headers: { "Content-Type": "application/json" } });
    },
  });
  try {
    const client = createCoboClient({
      origin: server.url.origin,
      timeoutMs: 150,
      async fetch(url, request) {
        const response = await fetch(url, request);
        received.push(response.status);
        return response;
      },
    });
    await expect(client.workbench()).rejects.toMatchObject({ code: "unauthorized", status: 401 });
    await expect(client.markRead("n")).rejects.toMatchObject({ code: "network" });
    await expect(client.webhookConfig("l")).rejects.toMatchObject({ code: "network" });
    expect(received).toEqual([401, 200, 200]);
  } finally {
    await server.stop(true);
  }
});

test("caller cancellation keeps its reason before dispatch and while consuming JSON", async () => {
  const reading = Promise.withResolvers<void>();
  const response = new Response(
    new ReadableStream({ pull: () => reading.resolve() }, { highWaterMark: 0 }),
  );
  const attempts: RequestInit[] = [];
  const client = createCoboClient({
    async fetch(_, request) {
      attempts.push(request);
      return response;
    },
  });
  const reason = new Error("cancelled by caller");
  await expect(client.workbench(AbortSignal.abort(reason))).rejects.toBe(reason);
  expect(attempts).toHaveLength(0);
  const controller = new AbortController();
  const pending = client.workbench(controller.signal);
  await reading.promise;
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  expect(attempts[0].signal?.reason).toBe(reason);
});

test("successful SSE and file streams outlive the deadline and retain caller cancellation", async () => {
  const controller = new AbortController();
  const requests: RequestInit[] = [];
  const events = new TransformStream<Uint8Array>();
  const writer = events.writable.getWriter();
  const client = createCoboClient({
    timeoutMs: 10,
    async fetch(url, request) {
      requests.push(request);
      if (url.endsWith("/events")) return new Response(events.readable, { headers });
      return new Response("file");
    },
  });
  const file = { type: "artifact.open", ...origin, artifactId: "doc" } as const;
  const stream = client.watch(initial, controller.signal);
  const pending = stream.next();
  const preview = await client.previewArtifact(file, controller.signal);
  const download = await client.downloadArtifact(file, controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 30));
  await writer.write(new TextEncoder().encode(frame(11, delta("hi"))));
  expect((await pending).value).toMatchObject({ cursor: 11 });
  expect(await preview.text()).toBe("file");
  expect(await download.text()).toBe("file");
  for (const request of requests) expect(request.signal?.aborted).toBeFalse();
  controller.abort();
  for (const request of requests) expect(request.signal?.aborted).toBeTrue();
  expect((await stream.next()).done).toBeTrue();
});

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

test("one team stream replays by global cursor and merges interleaved replies by message ID", async () => {
  const cursors: (string | null)[] = [];
  const second = { ...delta("设计"), messageId: "m2" };
  const client = createCoboClient({
    retryMs: 1,
    async fetch(_, request) {
      cursors.push(new Headers(request.headers).get("Last-Event-ID"));
      if (cursors.length === 1)
        return new Response(frame(11, { type: "snapshot", snapshot: team }) + frame(12, second), {
          headers,
        });
      if (cursors.length === 2)
        return new Response(
          frame(12, second) +
            frame(13, delta("CoS")) +
            frame(14, { ...delta("稿"), messageId: "m2" }),
          { headers },
        );
      return end();
    },
  });
  const updates: WorkbenchSnapshot[] = [];
  for await (const state of client.watch(initial, AbortSignal.timeout(2000))) updates.push(state);
  expect(cursors).toEqual(["10", "12", "14"]);
  expect(updates.map((state) => state.cursor)).toEqual([11, 12, 13, 14]);
  expect(updates[0]).toEqual(team);
  expect(updates[3]).toEqual({
    ...team,
    cursor: 14,
    thread: [
      { ...team.thread[0], parts: [{ type: "markdown", text: "CoS" }] },
      { ...team.thread[1], parts: [{ type: "markdown", text: "设计稿" }] },
    ],
  });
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
    frame(11, { ...delta("invalid"), botId }),
    frame(11, {
      type: "snapshot",
      snapshot: { ...team, handoffs: [{ ...team.handoffs[0], targetTurnId: "private" }] },
    }),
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
