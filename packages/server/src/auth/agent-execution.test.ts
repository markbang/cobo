import { afterEach, expect, spyOn, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { assistants, openDatabase, users } from "../db";
import { readAgentExecution } from "./agent-execution";

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

const scopes = ["space.view", "file.view", "session.view", "session.prompt.fullaccess"];
const binding = { actorUserId: "alice", spaceId: "personal", sessionId: "chat", turnId: "turn-1" };
const task = "  写报告\n\n完整保留  空白。";
const session = { id: "chat", spaceId: "personal", userUuid: "alice" };
const turn = {
  id: "turn-1",
  sessionId: "chat",
  userUuid: "alice",
  status: "running",
  executionKind: "agent",
  userText: "写报告 完整保留 空白。",
  userContent: [
    { type: "text", text: task.slice(0, 5) },
    { type: "text", text: task.slice(5) },
  ],
  assistantText: "private notes",
};

function fixture() {
  const db = openDatabase(":memory:");
  cleanup.push(() => db.$client.close());
  for (const [actor, space] of [
    ["alice", "personal"],
    ["bob", "other"],
  ]) {
    const userId = `local-${actor}`;
    db.insert(users)
      .values({ id: userId, logtoSub: `sub-${actor}`, cohubUserId: actor, displayName: actor })
      .run();
    db.insert(assistants).values({ userId, cohubSpaceId: space }).run();
  }
  const key = randomBytes(32);
  const now = Math.floor(Date.now() / 1000);
  const claims = { ...binding, source: "turn", scopes, iat: now, exp: now + 300 };
  function issue(patch: object = {}) {
    const data = [
      { typ: "JWT", alg: "HS256" },
      { ...claims, ...patch },
    ]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .join(".");
    return data + "." + createHmac("sha256", key).update(data).digest("base64url");
  }
  const calls: string[] = [];
  const api = {
    me: () => Response.json({ uuid: "alice" }),
    turn: () => Response.json({ session, turn }),
    space: () => Response.json({ id: "personal", userUuid: "alice" }),
    download: () => new Response(null, { status: 404 }),
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      calls.push(path);
      const [header, body, signature] = (req.headers.get("authorization") ?? "")
        .slice(7)
        .split(".");
      if (
        !req.headers.get("authorization")?.startsWith("Bearer ") ||
        req.headers.has("cookie") ||
        createHmac("sha256", key).update(`${header}.${body}`).digest("base64url") !== signature
      )
        return new Response(null, { status: 401 });
      if (path === "/api/me") return api.me();
      if (path === "/api/sessions/chat/turns/turn-1") return api.turn();
      if (path === "/api/spaces/personal") return api.space();
      if (path === "/api/spaces/personal/fs/download" || path === "/api/spaces/other/fs/download")
        return api.download();
      return new Response(null, { status: 404 });
    },
  });
  cleanup.push(() => server.stop(true));
  const env = {
    COBO_INTEGRATION: "agent",
    COHUB_SPACE_ID: "host",
    COBO_PLATFORM_MOD_SPACE_ID: "mod",
    COHUB_BASE_URL: server.url.origin,
  };
  const decoy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls.push("unexpected origin");
      return new Response(null, { status: 404 });
    },
  });
  cleanup.push(() => decoy.stop(true));
  const trap = decoy.url.origin;
  async function read(token: string | null, action = "say") {
    const req = new Request(`${trap}/api/internal/cli/${action}`, {
      method: "POST",
      headers: {
        cookie: "session_id=browser",
        ...(token && { authorization: `Bearer ${token}` }),
        origin: trap,
      },
      body: JSON.stringify({
        actorUserId: "bob",
        prompt: "unverified",
        source: "hook",
        baseUrl: trap,
      }),
    });
    const result = await readAgentExecution(db, req, env);
    if (result) {
      cleanup.push(() => result.client.dispose());
      expect(req.bodyUsed).toBe(false);
      expect(await req.json()).toMatchObject({ prompt: "unverified" });
    }
    return result;
  }
  return { issue, read, claims, api, calls, env, now, trap };
}

test("only the issuer-authenticated caller and the canonical turn's source blocks reach the service", async () => {
  const { issue, read, claims, calls, trap } = fixture();
  const result = await read(issue({ baseUrl: trap, iss: trap, prompt: "not the prompt" }));
  expect(result).toMatchObject({
    userId: "local-alice",
    cohubUserId: "alice",
    grant: claims,
    prompt: task,
  });
  expect(await result!.client.space("personal").get()).toMatchObject({
    id: "personal",
    userUuid: "alice",
  });
  expect(calls).toEqual(["/api/me", "/api/sessions/chat/turns/turn-1", "/api/spaces/personal"]);
});

test("public_api turns need issuer-verified full access; normalization never synthesizes scopes", async () => {
  const { issue, read, calls, api } = fixture();
  const token = issue({ source: "public_api", scopes: [] });
  const native = { ...turn, meta: { mode: "agent", harness: "cohub", accessMode: "full_access" } };
  api.turn = () => Response.json({ session, turn: native });
  const result = await read(token);
  expect(result).toMatchObject({
    userId: "local-alice",
    prompt: task,
    grant: { ...binding, source: "turn" },
  });
  expect(result?.grant.scopes).toEqual([]);
  expect(calls).toEqual(["/api/me", "/api/spaces/personal", "/api/sessions/chat/turns/turn-1"]);

  for (const change of [
    { meta: undefined },
    { meta: { accessMode: "read_only" } },
    { meta: { ...native.meta, harness: "other" } },
    { status: "completed" },
    { userUuid: "bob" },
    { sessionId: "different" },
    { id: "different" },
    { executionKind: "note" },
  ]) {
    api.turn = () => Response.json({ session, turn: { ...native, ...change } });
    expect(await read(token)).toBeNull();
  }
  api.turn = () => Response.json({ session, turn: native });
  api.space = () => Response.json({ id: "personal", userUuid: "bob" });
  expect(await read(token)).toBeNull();
  api.space = () => new Response(null, { status: 403 });
  expect(await read(token)).toBeNull();
});

test("incomplete or expired credentials and non-agent deployments never start an SDK request", async () => {
  const { issue, read, now, calls, env } = fixture();
  for (const token of [null, "browser", issue() + ".extra"]) expect(await read(token)).toBeNull();
  for (const patch of [
    { actorUserId: undefined },
    { viewerUserId: "bob" },
    { spaceId: "host" },
    { spaceId: "mod" },
    { spaceId: "" },
    { sessionId: "../path" },
    { turnId: "id?param" },
    { sessionId: null },
    { turnId: undefined },
    { sessionId: null, turnId: null },
    { source: "cli", scopes: [] },
    { source: "cli", scopes },
    { source: "public_api", sessionId: null, turnId: null, scopes: [] },
    { source: "public_api", sessionId: null, scopes: [] },
    { source: "public_api", turnId: null, scopes: [] },
    { source: "public_api", scopes: undefined },
    { source: "public_api", scopes: ["space.view"] },
    { source: "turn", scopes: [] },
    { source: "hook", scopes: [] },
    { source: "hook", sessionId: null, turnId: null, scopes: [] },
    { source: "hook", turnId: null },
    { source: "hook", sessionId: null },
    { source: "task" },
    { source: undefined },
    { exp: undefined },
    { exp: now },
    { exp: now * 1000 },
    { iat: undefined },
    { iat: now + 120 },
    { iat: now + 40, exp: now + 30 },
    { nbf: now + 120 },
    { scopes: undefined },
    ...scopes.map((missing) => ({ scopes: scopes.filter((scope) => scope !== missing) })),
  ])
    expect(await read(issue(patch))).toBeNull();
  for (const mode of ["full", "direct"]) {
    env.COBO_INTEGRATION = mode;
    expect(await read(issue())).toBeNull();
  }
  expect(calls).toEqual([]);
});

test("a well-formed but rejected credential, another actor or another local workspace stops at /me", async () => {
  const { issue, read, calls, api } = fixture();
  const token = issue();
  const forged = token.slice(0, -43) + (token.at(-43) === "a" ? "b" : "a") + token.slice(-42);
  expect(await read(forged)).toBeNull();
  expect(await read(issue({ spaceId: "other" }))).toBeNull();
  api.me = () => Response.json({ uuid: "bob" });
  expect(await read(token)).toBeNull();
  expect(calls).toEqual(["/api/me", "/api/me", "/api/me"]);
});

test("an execution expiring during the platform read cannot reach the service", async () => {
  const { issue, read, api, claims, calls } = fixture();
  const clock = spyOn(Date, "now").mockReturnValue((claims.exp - 1) * 1000);
  try {
    api.turn = () => {
      clock.mockReturnValue(claims.exp * 1000);
      return Response.json({ session, turn });
    };
    expect(await read(issue())).toBeNull();
    expect(calls).toEqual(["/api/me", "/api/sessions/chat/turns/turn-1"]);
  } finally {
    clock.mockRestore();
  }
});

test("session and turn must agree on owner, space, IDs and running native agent; no display-text fallback", async () => {
  const { issue, read, api } = fixture();
  for (const change of [
    { spaceId: "other" },
    { id: "worker" },
    { userUuid: "bob" },
    { archivedAt: "yesterday" },
    { activeTurn: null },
    { activeTurn: { id: "another", status: "running" } },
  ]) {
    api.turn = () => Response.json({ session: { ...session, ...change }, turn });
    expect(await read(issue())).toBeNull();
  }
  for (const change of [
    { id: "another" },
    { sessionId: "worker" },
    { userUuid: "bob" },
    { userUuid: undefined },
    { executionKind: undefined },
    { executionKind: "note" },
    { intent: "compact" },
    { meta: { accessMode: "read_only" } },
    { meta: { mode: "chat" } },
    { userContent: null },
    { userContent: [] },
    { userContent: [{ type: "image" }] },
    { userText: "conflicting text" },
    ...["queued", "failed", "completed", "abort_requested", "suspended", undefined].map(
      (status) => ({ status }),
    ),
  ]) {
    api.turn = () => Response.json({ session, turn: { ...turn, ...change } });
    expect(await read(issue())).toBeNull();
  }
});

test("space hooks verify workspace ownership; bound hooks require the exact settled turn", async () => {
  const { issue, read, api, calls } = fixture();
  const global = { source: "hook", sessionId: null, turnId: null };
  expect(await read(issue(global), "hook-fs")).toMatchObject({ grant: global, prompt: "" });
  expect(calls).toEqual(["/api/me", "/api/spaces/personal"]);
  const omitted = issue({ source: "hook", sessionId: undefined, turnId: undefined });
  expect(await read(omitted, "hook-webhook")).toMatchObject({ grant: global, prompt: "" });
  api.space = () => Response.json({ id: "personal", userUuid: "bob" });
  expect(await read(issue(global), "hook-webhook")).toBeNull();
  const bound = issue({ source: "hook" });
  expect(await read(bound, "hook-settled")).toBeNull();
  api.turn = () => Response.json({ session, turn: { ...turn, status: "completed" } });
  expect(await read(bound, "hook-settled")).toMatchObject({
    grant: { ...binding, source: "hook" },
    prompt: task,
  });
});

const storageUrl = "https://sessions.cohub.live/opaque/spaces/personal/file?signature=private";

function downloadFixture() {
  const f = fixture();
  const apiOrigin = f.env.COHUB_BASE_URL;
  f.env.COHUB_BASE_URL = "https://api.cohub.live";
  f.api.download = () =>
    new Response(null, {
      status: 302,
      headers: { location: storageUrl, "set-cookie": "private=issuer" },
    });
  const received: Request[] = [];
  const bytes = new Uint8Array([0x50, 0x4b, 3, 4, 0, 255, 128]);
  const storage = { serve: () => new Response(bytes) };
  const cdn = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      received.push(req);
      return storage.serve();
    },
  });
  cleanup.push(() => cdn.stop(true));
  const localFetch = globalThis.fetch;
  const requests: string[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation(((url, init) => {
    const target = new URL(String(url));
    requests.push(target.href);
    const origin = target.origin === "https://sessions.cohub.live" ? cdn.url.origin : apiOrigin;
    if (init?.redirect !== "manual" && init?.redirect !== "error")
      throw new Error("Unexpected redirect mode");
    return localFetch(origin + target.pathname + target.search, init);
  }) as typeof fetch);
  cleanup.push(() => spy.mockRestore());
  return { ...f, apiOrigin, bytes, received, requests, storage };
}

test("verified SDK opens private bytes with a single anonymous storage GET", async () => {
  const { issue, read, api, bytes, received, requests } = downloadFixture();
  const auth = await read(issue(), "artifact");
  const files = auth!.client.space("personal").files;
  const { response } = await files.open("deliverables/包 1.zip");
  expect(await response.bytes()).toEqual(bytes);
  expect(response.url).toBe("");
  expect(requests.at(-1)).toBe(storageUrl);
  expect(received).toHaveLength(1);
  const [storage] = received;
  expect(storage.method).toBe("GET");
  for (const name of ["authorization", "cookie", "referer", "origin"])
    expect(storage.headers.has(name)).toBe(false);
  api.download = () => new Response("direct");
  expect(await (await files.open("small.txt")).response.text()).toBe("direct");
  expect(received).toHaveLength(1);
});

test("SDK storage response streams before EOF and honors cancellation", async () => {
  const { issue, read, storage, bytes } = downloadFixture();
  const auth = await read(issue(), "artifact");
  const controller = new AbortController();
  storage.serve = () =>
    new Response(
      new ReadableStream({
        start(stream) {
          stream.enqueue(bytes);
        },
      }),
    );
  const { response } = await auth!.client
    .space("personal")
    .files.open("large.zip", { signal: controller.signal });
  const reader = response.body!.getReader();
  expect((await reader.read()).value).toEqual(bytes);
  controller.abort();
  await expect(reader.read()).rejects.toThrow();
});

test("only the bound production download can follow a signed storage 302, never a chain", async () => {
  const { issue, read, api, env, apiOrigin, calls, received, requests, storage, trap } =
    downloadFixture();
  const auth = await read(issue(), "artifact");
  const open = () => auth!.client.space("personal").files.open("private.zip");
  await expect(auth!.client.space("other").files.open("private.zip")).rejects.toThrow();
  env.COHUB_BASE_URL = apiOrigin;
  const local = await read(issue(), "artifact");
  await expect(local!.client.space("personal").files.open("private.zip")).rejects.toThrow();
  api.turn = () => Response.redirect(storageUrl);
  await expect(read(issue())).rejects.toThrow("unavailable");
  expect(received).toHaveLength(0);
  for (const location of [
    trap,
    storageUrl.replace("https:", "http:"),
    storageUrl.replace(".live", ".live.invalid"),
    storageUrl.replace(".live", ".live:8443"),
    storageUrl.replace("sessions", "user:pass@sessions"),
    storageUrl.split("?")[0],
    "https://sessions.cohub.live/unrelated?signature=private",
    "not a URL",
  ]) {
    api.download = () => new Response(null, { status: 302, headers: { location } });
    const before = requests.length;
    await expect(open()).rejects.toThrow("unavailable");
    expect(requests.length).toBe(before + 1);
  }
  api.download = () => Response.redirect(storageUrl, 307);
  await expect(open()).rejects.toThrow("unavailable");
  expect(received).toHaveLength(0);
  api.download = () => Response.redirect(storageUrl);
  storage.serve = () => Response.redirect(trap);
  await expect(open()).rejects.toThrow("unavailable");
  expect(received).toHaveLength(1);
  expect(calls).not.toContain("unexpected origin");
});

test("Cohub failures are redacted and authorization never follows a redirect", async () => {
  const { issue, read, api, calls, trap } = fixture();
  api.me = () => Response.redirect(trap);
  await expect(read(issue())).rejects.toThrow("unavailable");
  api.me = () => new Response("private platform diagnostics", { status: 503 });
  await expect(read(issue())).rejects.toThrow("unavailable");
  expect(calls).toEqual(["/api/me", "/api/me"]);
});
