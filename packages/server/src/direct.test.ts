import { afterEach, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoboClient } from "../../sdk/src";
import { findUser, registerUser } from "./auth/users";
import { assistants, bots } from "./db";
import { createApiRuntime } from "./index";
import { SETUP_VERSION } from "./provision";

const env = {
  NODE_ENV: "production",
  COBO_INTEGRATION: "direct",
  COBO_DB_PATH: ":memory:",
  COBO_ORIGIN: "https://cobo.example",
  COHUB_BASE_URL: "https://offline.invalid",
  COHUB_SPACE_ID: "host",
  LOGTO_APP_ID: "client",
  LOGTO_APP_SECRET: randomBytes(32).toString("hex"),
  LOGTO_COOKIE_SECRET: randomBytes(32).toString("hex"),
};
const full = {
  ...env,
  COBO_INTEGRATION: "full",
  COBO_PLATFORM_MOD_SPACE_ID: "mod",
  COHUB_EXECUTION_SIGNING_KEY: randomBytes(32).toString("hex"),
};
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

test("direct is Logto-only, not a fallback for incomplete full configuration", async () => {
  for (const COBO_INTEGRATION of ["", "Direct", "other"])
    expect(() => createApiRuntime({ ...full, COBO_INTEGRATION })).toThrow("COBO_INTEGRATION");
  for (const COBO_INTEGRATION of [undefined, "full"])
    expect(() => createApiRuntime({ ...env, COBO_INTEGRATION })).toThrow(
      "COHUB_EXECUTION_SIGNING_KEY",
    );
  expect(() => createApiRuntime({ ...env, COBO_AUTH_MODE: "dev", NODE_ENV: "test" })).toThrow(
    "Logto",
  );
  expect(() => createApiRuntime({ ...env, LOGTO_APP_SECRET: "" })).toThrow("LOGTO_APP_SECRET");
  expect(() => createApiRuntime({ ...env, COBO_ORIGIN: "http://cobo.example" })).toThrow(
    "COBO_ORIGIN",
  );
  const { app, close } = createApiRuntime(env);
  cleanups.push(close);
  expect((await app.request("/api/workbench")).status).toBe(401);
  expect(
    (
      await app.request("/api/messages", {
        method: "POST",
        headers: { origin: "https://elsewhere.example" },
      })
    ).status,
  ).toBe(403);
});

test("even a configured signing key cannot enable callbacks or full-only APIs in direct", async () => {
  const { app, service, close } = createApiRuntime({ ...full, ...env });
  cleanups.push(close);
  const headers = { authorization: "Bearer ignored" };
  expect(service.auth.readExecution(new Request(env.COBO_ORIGIN, { headers }))).toBeNull();
  for (const path of [
    "internal/agent/bot-tell",
    "internal/agent/bot-report",
    "internal/agent/turn-settled",
    "webhooks/triggers/a",
    "loops",
    "loops/a/run",
    "loops/a/webhook",
    "memory",
    "bots/pm/memory",
  ])
    expect((await app.request(`/api/${path}`, { method: "POST", headers })).status).toBe(404);
  expect((await app.request("/api/loops/a", { method: "PATCH" })).status).toBe(404);
  expect((await app.request("/api/artifacts/a")).status).toBe(404);
});

function fixture(path = env.COBO_DB_PATH) {
  const { app, service, close } = createApiRuntime({ ...env, COBO_DB_PATH: path });
  const { db, auth } = service;
  const principals = new Map(
    ["alice", "bob"].map((id) => {
      const profile = {
        cohubUserId: id,
        logtoSub: id,
        displayName: id,
        avatarUrl: null,
        email: null,
      };
      registerUser(db, profile);
      return [id, { ...findUser(db, profile)!, accessToken: `login-${id}` }];
    }),
  );
  spyOn(auth, "readPrincipal").mockImplementation(
    async (req) => principals.get(req.headers.get("cookie")!) ?? null,
  );
  spyOn(auth, "hasSession").mockImplementation((req) => principals.has(req.headers.get("cookie")!));
  const client = (cookie: string) =>
    createCoboClient({
      fetch: async (url, init) => {
        const headers = new Headers(init.headers);
        headers.set("cookie", cookie);
        return app.request(url, { ...init, headers });
      },
    });
  const observed = {
    spaces: 0,
    sessions: 0,
    failSecond: false,
    foreign: false,
    host: false,
    wrongSession: false,
  };
  const prompts: {
    sessionId: string;
    systemPrompt: { text: string };
    content: { text: string }[];
  }[] = [];
  const sockets: Socket[] = [];
  class Socket {
    readyState = 0;
    onmessage: ((event: MessageEvent) => void) | null = null;
    constructor() {
      sockets.push(this);
    }
    send() {}
    close() {}
  }
  const previous = globalThis.WebSocket;
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const transport = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname, origin } = new URL(String(input));
        expect(origin).toBe(env.COHUB_BASE_URL);
        const user = /^Bearer login-(alice|bob)$/.exec(
          new Headers(init?.headers).get("authorization") ?? "",
        )?.[1];
        if (!user) throw new Error("Missing user credential");
        const spaceId = observed.host ? "host" : `private-${user}`;
        const space = { id: spaceId, userUuid: observed.foreign ? "foreign" : user };
        const body = init?.body && JSON.parse(String(init.body));
        if (pathname === "/api/spaces") {
          expect(body).toEqual({ name: "Cobo", mods: [] });
          observed.spaces++;
          return Response.json({ space });
        }
        if (pathname === `/api/spaces/${spaceId}`) return Response.json(space);
        if (pathname === `/api/spaces/${spaceId}/sessions`) {
          if (observed.failSecond && observed.sessions === 1)
            return new Response(null, { status: 503 });
          return Response.json({
            session: { id: `private-${user}-${++observed.sessions}`, spaceId },
          });
        }
        const id = pathname.split("/")[3];
        if (pathname === `/api/sessions/${id}` && id.startsWith(`${spaceId}-`))
          return Response.json({
            session: { id, spaceId: observed.wrongSession ? "other" : spaceId },
          });
        if (pathname === `/api/spaces/${spaceId}/prompt`) {
          expect(body).toMatchObject({
            mode: "chat",
            accessMode: "read_only",
            clientMessageId: expect.any(String),
          });
          expect(body.sessionId).toStartWith(`${spaceId}-`);
          prompts.push(body);
          const sessionId = body.sessionId;
          return Response.json({
            mode: "immediate",
            session: { id: sessionId, spaceId },
            turn: { id: `answer-${sessionId}`, sessionId, status: "running" },
          });
        }
        if (pathname === `/api/sessions/${id}/turns/stream-snapshot`)
          return Response.json({
            snapshot: {
              version: 2,
              spaceId,
              sessionId: id,
              turnId: `answer-${id}`,
              seq: 1,
              intermediateMessages: [],
              current: { content: [{ type: "text", text: "你好" }] },
            },
          });
        throw new Error(`Unexpected SDK path: ${pathname}`);
      },
      { preconnect: fetch.preconnect },
    ),
  );
  cleanups.push(() => {
    transport.mockRestore();
    globalThis.WebSocket = previous;
  }, close);
  const finish = (sessionId: string, assistantText: string) => {
    const data = JSON.stringify({
      id: crypto.randomUUID(),
      timestamp: 1,
      domain: "session",
      type: "session.turn.finalized",
      spaceId: "private-alice",
      sessionId,
      payload: {
        turn: { id: `answer-${sessionId}`, sessionId, status: "completed", assistantText },
      },
    });
    for (const socket of sockets) socket.onmessage?.(new MessageEvent("message", { data }));
  };
  return { db, alice: client("alice"), bob: client("bob"), prompts, observed, finish };
}

test("direct resumes a partial setup, refuses foreign or deployment spaces, and separates databases", async () => {
  const dir = mkdtempSync(join(tmpdir(), "direct-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "direct.sqlite");
  const { alice, db, observed } = fixture(path);
  observed.host = true;
  await expect(alice.workbench()).rejects.toMatchObject({ status: 403 });
  expect(observed.sessions).toBe(0);
  observed.host = false;
  observed.failSecond = true;
  await expect(alice.workbench()).rejects.toMatchObject({ status: 503 });
  expect(db.select().from(assistants).get()).toMatchObject({
    spaceState: "provisioning",
    mainSessionId: "private-alice-1",
  });
  observed.failSecond = false;
  await Promise.all([alice.workbench(), alice.workbench()]);
  expect(observed.spaces).toBe(2);
  expect(observed.sessions).toBe(2);
  expect(db.select().from(assistants).get()?.setupVersion).not.toBe(SETUP_VERSION);
  observed.foreign = true;
  await expect(alice.workbench()).rejects.toMatchObject({ status: 503 });
  expect(() => createApiRuntime({ ...full, COBO_DB_PATH: path })).toThrow("COBO_DB_PATH");
  db.update(assistants).set({ setupVersion: SETUP_VERSION }).run();
  expect(() => createApiRuntime({ ...env, COBO_DB_PATH: path })).toThrow("COBO_DB_PATH");
});

test("concurrent direct chats use distinct SDK sessions, stream to their owner and bind decisions", async () => {
  const { alice, bob, db, observed, prompts, finish } = fixture();
  const [initial] = await Promise.all([alice.workbench(), alice.workbench()]);
  expect(initial.chatOnly).toBeTrue();
  expect(initial.bots?.map((bot) => bot.slug)).toEqual(["cos", "pm"]);
  expect(observed.spaces).toBe(1);
  expect(observed.sessions).toBe(2);
  await alice.updateBot("pm", { instructions: "Discuss scope first" });
  await alice.createBot({
    slug: "editor",
    name: "Editor",
    role: "Writer",
    instructions: "Be concise",
    antiJobs: "Do not publish",
    avatar: "mint",
  });
  const state = await alice.updatePreferences({ locale: "en" });
  expect(state.bots?.[0].role).toBe("Chief of Staff");
  expect(
    db
      .select()
      .from(bots)
      .all()
      .filter((bot) => bot.userId === state.viewer.id && bot.mainSessionId && !bot.memorySessionId),
  ).toHaveLength(3);
  const stream = alice.watch(state, AbortSignal.timeout(3000));
  const pending = stream.next();
  const example =
    "支持一下 cohub APP\ncohub spaces ls /workspace/AGENTS.md; cobo say 'Bearer example'";
  await Promise.all([
    alice.sendMessage({ text: example }),
    alice.sendMessage({ text: "Plan a release", botId: "pm" }),
  ]);
  await pending;
  let done = false;
  for await (const snapshot of stream) {
    const replies = snapshot.thread.filter((item) => item.role === "assistant");
    if (replies.length !== 2) continue;
    if (!done && replies.every((reply) => reply.status === "streaming" && reply.parts.length)) {
      expect(prompts).toHaveLength(2);
      const pm = prompts.find((prompt) => prompt.content[0].text === "Plan a release")!;
      const cos = prompts.find((prompt) => prompt.content[0].text === example)!;
      expect(pm.sessionId).not.toBe(cos.sessionId);
      expect(pm.systemPrompt.text).toContain("Discuss scope first");
      expect(cos.systemPrompt.text).not.toContain("Discuss scope first");
      expect(JSON.stringify(prompts)).not.toContain("/mods/");
      finish(
        pm.sessionId,
        '你好<interaction-json>{"version":1,"fallback":"Ship?","component":{"kind":"decision","title":"Ship?","options":[{"id":"yes","label":"Go"}]}}</interaction-json>',
      );
      finish(cos.sessionId, `你好 ${example}`);
      done = true;
    }
    if (replies.every((reply) => reply.status === "complete")) break;
  }
  expect(done).toBeTrue();
  const result = await alice.workbench();
  expect(JSON.stringify(result)).not.toContain("private-alice");
  expect(result.thread.filter((item) => item.botId === "cos")).toMatchObject([
    { role: "user", parts: [{ type: "markdown", text: example }] },
    { role: "assistant", parts: [{ type: "markdown", text: `你好 ${example}` }] },
  ]);
  expect(result.decisions).toMatchObject([{ botId: "pm", status: "pending" }]);
  const { messageId, blockId } = result.decisions[0];
  const action = { type: "decision.resolve", messageId, blockId, optionId: "yes" } as const;
  expect((await bob.workbench()).thread).toBeEmpty();
  await expect(bob.interact(action)).rejects.toMatchObject({ status: 404 });
  observed.wrongSession = true;
  await expect(alice.interact(action)).rejects.toMatchObject({ status: 503 });
  expect(prompts).toHaveLength(2);
  observed.wrongSession = false;
  const answered = await alice.interact(action);
  expect(answered.thread.at(-1)?.botId).toBe("pm");
  expect(answered.decisions[0].status).toBe("resolved");
  expect(prompts.at(-1)?.sessionId).toBe(
    prompts.find((prompt) => prompt.content[0].text === "Plan a release")!.sessionId,
  );
  expect(prompts.at(-1)?.content[0].text).toBe("Go");
});
