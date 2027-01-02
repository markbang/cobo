import { afterEach, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { AVATAR_MAX_BYTES, type WorkbenchSnapshot } from "@cobo/protocol";
import { createCoboClient } from "../../sdk/src";
import type { Principal } from "./auth";
import { findUser, registerUser } from "./auth/users";
import * as media from "./avatar-media";
import { putAvatar } from "./avatar-store";
import { FakeCohubAdapter, SdkCohubAdapter, type AssistantSpace } from "./cohub";
import { assistants, botAvatars } from "./db";
import { createApiRuntime } from "./index";

const origin = "http://127.0.0.1:5173";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQWlUOAAI1AUScd5/FAAAAAElFTkSuQmCC",
  "base64",
);
const file = new Blob([png], { type: "image/png" });
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture() {
  const { app, service, close } = createApiRuntime({
    NODE_ENV: "test",
    COBO_AUTH_MODE: "dev",
    COBO_ORIGIN: origin,
  });
  cleanups.push(close);
  const login = await app.request("/api/auth/login");
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const request = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    return app.request(path, { ...init, headers });
  };
  const client = createCoboClient({
    fetch(path, init) {
      const headers = new Headers(init?.headers);
      headers.set("origin", origin);
      return request(path, { ...init, headers });
    },
  });
  const initial = await client.workbench();
  return { app, service, client, request, initial, owner: initial.viewer.id };
}

function member(state: WorkbenchSnapshot) {
  return state.bots!.find((bot) => bot.slug === "pm")!;
}

test("avatar writes publish once, revoke replaced URLs and restore only the selected settings", async () => {
  const { client, request, initial, owner } = await fixture();
  const events = await request("/api/events", {
    headers: { "last-event-id": String(initial.cursor) },
    signal: AbortSignal.timeout(3000),
  });
  const reader = events.body!.getReader();
  cleanups.push(() => reader.cancel());
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(": connected");
  let cursor = initial.cursor;
  async function published(state: WorkbenchSnapshot) {
    expect(state.cursor).toBe(++cursor);
    const frame = new TextDecoder().decode((await reader.read()).value);
    expect(frame).not.toContain(png.toString("base64"));
    expect(JSON.parse(frame.split("data: ")[1])).toEqual({ type: "snapshot", snapshot: state });
    return member(state).appearance;
  }
  const first = await published(await client.setAvatar("pm", "still", file, owner));
  const url = client.avatarUrl(first!.still!.id);
  expect((await request(url)).status).toBe(200);
  const second = await published(await client.setAvatar("pm", "still", file, owner));
  expect(second!.still!.id).not.toBe(first!.still!.id);
  expect((await request(url)).status).toBe(404);
  const both = await published(await client.setAvatar("pm", "idle", file, owner));
  expect(both!.still).toEqual(second!.still);
  expect(await published(await client.resetAvatar("pm", owner, "still"))).toEqual({
    idle: both!.idle,
  });
  expect((await request(client.avatarUrl(second!.still!.id))).status).toBe(404);
  expect(await published(await client.resetAvatar("pm", owner))).toBeUndefined();
  expect((await request(client.avatarUrl(both!.idle!.id))).status).toBe(404);
  expect(await client.workbench()).toEqual({ ...initial, cursor });
});

test("only an authenticated same-origin viewer reads bytes, ranges or metadata without opening a workspace", async () => {
  const { app, service, client, request, owner } = await fixture();
  const state = await client.setAvatar("pm", "working", file, owner);
  const url = client.avatarUrl(member(state).appearance!.working!.id);
  const run = spyOn(service, "run");
  try {
    for (const method of ["GET", "HEAD"]) {
      const result = await request(url, { method });
      expect(result.status).toBe(200);
      expect(result.headers.get("content-type")).toBe("image/png");
      expect(result.headers.get("content-length")).toBe(String(png.length));
      expect(result.headers.get("accept-ranges")).toBe("bytes");
      expect(result.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(result.headers.get("cross-origin-resource-policy")).toBe("same-origin");
      expect(result.headers.get("x-content-type-options")).toBe("nosniff");
      expect(result.headers.get("cache-control")).toBe("private, no-store");
      if (method === "HEAD") expect(result.body).toBeNull();
      else expect(await result.bytes()).toEqual(new Uint8Array(png));
    }
    const partial = await request(url, { headers: { range: "bytes=0-7", origin } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe(`bytes 0-7/${png.length}`);
    expect(partial.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(await partial.bytes()).toEqual(new Uint8Array(png.subarray(0, 8)));
    const unsatisfied = await request(url, { headers: { range: `bytes=${png.length}-` } });
    expect(unsatisfied.status).toBe(416);
    expect(unsatisfied.headers.get("content-range")).toBe(`bytes */${png.length}`);
    expect(unsatisfied.headers.get("content-length")).toBe("0");
    expect(unsatisfied.headers.get("cache-control")).toBe("private, no-store");
    expect(unsatisfied.body).toBeNull();
    const conditional = await request(url, {
      headers: { range: "bytes=0-7", "if-range": '"old"' },
    });
    expect(conditional.status).toBe(200);
    expect(conditional.headers.has("content-range")).toBeFalse();
    expect(await conditional.bytes()).toEqual(new Uint8Array(png));
    expect((await app.request(url)).status).toBe(401);
    expect((await request(url, { headers: { origin: "https://other.invalid" } })).status).toBe(403);
    expect((await request(url, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    await client.logout();
    expect((await request(url)).status).toBe(401);
    expect(run).not.toHaveBeenCalled();
  } finally {
    run.mockRestore();
  }
});

test("a different viewer's asset and a missing asset have the same response even to range probes", async () => {
  const { service, request, client } = await fixture();
  const profile = {
    logtoSub: "second",
    cohubUserId: "second",
    displayName: "Bo",
    email: null,
    avatarUrl: null,
  };
  registerUser(service.db, profile);
  const other = { ...findUser(service.db, profile)!, accessToken: "offline" };
  const media = await service.run(other, (ctx) => putAvatar(ctx, "still", "image/png", png));
  for (const id of [media.id, crypto.randomUUID()]) {
    const result = await request(client.avatarUrl(id), { headers: { range: "bytes=0-1" } });
    expect(result.status).toBe(404);
    expect(result.headers.has("content-range")).toBeFalse();
    expect(await result.json()).toEqual({ error: "not_found" });
  }
});

test("writes require the current owner and valid input; rejected writes leave the feed unchanged", async () => {
  const { app, request, client, initial, owner } = await fixture();
  const path = "/api/bots/pm/avatar/still";
  const viewer = { "x-cobo-avatar-owner": owner };
  const headers = { ...viewer, origin };
  const put = { method: "PUT", body: file, headers };
  expect((await app.request(path, put)).status).toBe(401);
  for (const method of ["PUT", "DELETE"]) {
    for (const invalid of [
      viewer,
      { origin },
      { ...headers, "sec-fetch-site": "same-site" },
      { ...headers, origin: "null" },
      { ...headers, "x-cobo-avatar-owner": "other" },
    ]) {
      expect((await request(path, { method, headers: invalid })).status).toBe(403);
    }
  }
  expect((await request(path, { ...put, method: "DELETE" })).status).toBe(400);
  expect((await request("/api/bots/missing/avatar/still", put)).status).toBe(404);
  expect((await request("/api/bots/pm/avatar/done", put)).status).toBe(400);
  expect(
    (await request(path, { ...put, body: new Blob(["not a PNG"], { type: "image/png" }) })).status,
  ).toBe(400);
  expect(
    (await request(path, { ...put, headers: { ...headers, "content-type": "image/jpeg" } })).status,
  ).toBe(400);
  expect(
    (
      await request(path, {
        ...put,
        headers: { ...headers, "content-length": String(AVATAR_MAX_BYTES + 1) },
      })
    ).status,
  ).toBe(400);
  expect(await client.workbench()).toEqual(initial);
});

for (const interrupt of ["logout", "abort"]) {
  test(`${interrupt} during avatar validation prevents the write and publish`, async () => {
    const { service, client, request, owner, initial } = await fixture();
    const controller = new AbortController();
    const validate = media.validateAvatar;
    const decoding = spyOn(media, "validateAvatar").mockImplementationOnce(async (...args) => {
      const result = validate(...args);
      if (interrupt === "logout") await client.logout();
      else controller.abort();
      return result;
    });
    try {
      const response = await request("/api/bots/pm/avatar/still", {
        method: "PUT",
        headers: { origin, "x-cobo-avatar-owner": owner },
        body: file,
        signal: controller.signal,
      });
      expect(decoding).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(401);
      expect(service.db.select().from(botAvatars).all()).toBeEmpty();
      await service.exclusive(owner, async (feed) => expect(feed!.snapshot()).toEqual(initial));
    } finally {
      decoding.mockRestore();
    }
  });
}

function agentAccounts() {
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
    LOGTO_COOKIE_SECRET: randomBytes(32).toString("hex"),
  });
  const { db, auth } = service;
  const spaces = new Map<string, AssistantSpace>();
  const upstream = spyOn(SdkCohubAdapter.prototype, "getSpace").mockImplementation(async (id) =>
    spaces.get(id)!,
  );
  cleanups.push(async () => {
    upstream.mockRestore();
    await close();
  });
  const users = new Map<string, Principal>();
  spyOn(auth, "readPrincipal").mockImplementation(
    async (req) => users.get(req.headers.get("cookie")!) ?? null,
  );
  spyOn(auth, "hasSession").mockImplementation((req) => users.has(req.headers.get("cookie")!));
  return async (name: string, ready = true) => {
    const profile = {
      logtoSub: name,
      cohubUserId: name,
      displayName: name,
      avatarUrl: null,
      email: null,
    };
    registerUser(db, profile);
    const user = findUser(db, profile)!;
    users.set(name, { ...user, accessToken: "fixture" });
    const space = await new FakeCohubAdapter(name).createSpace({ origin, modSpaceId: "mod" });
    spaces.set(space.id, space);
    if (ready)
      db.insert(assistants)
        .values({
          userId: user.userId,
          cohubSpaceId: space.id,
          mainSessionId: await space.createSession("main"),
          spaceState: "ready",
          setupVersion: -1,
        })
        .run();
    const headers = { origin, cookie: name, "x-cobo-avatar-owner": user.userId };
    const path = "/api/bots/cos/avatar/still";
    const put = (body: BodyInit = file, signal?: AbortSignal) =>
      app.request(path, {
        method: "PUT",
        body,
        headers: { ...headers, "content-type": "image/png", "content-length": String(png.length) },
        signal,
      });
    const reset = () => app.request(path, { method: "DELETE", headers });
    const get = (id: string) => app.request(`/api/avatars/${id}`, { headers: { cookie: name } });
    return { put, reset, get, space };
  };
}

test("agent avatar writes only use existing bindings and never initialize sessions", async () => {
  const account = agentAccounts();
  const unbound = await account("new", false);
  expect((await unbound.put()).status).toBe(404);
  expect((await unbound.reset()).status).toBe(404);
  const { put, reset, space } = await account("ready");
  const create = spyOn(space, "createSession");
  const result = await put();
  expect(result.status).toBe(200);
  expect((await result.json()).bots[0].appearance.still.mime).toBe("image/png");
  expect((await reset()).status).toBe(200);
  expect(create).not.toHaveBeenCalled();
});

test("pending uploads share eight slots, reserve capacity for other viewers and release on cancel", async () => {
  const account = agentAccounts();
  const alice = await account("alice");
  const bob = await account("bob");
  const third = await account("third");
  async function hold({ put }: typeof alice) {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const body = new ReadableStream(
      {
        pull() {
          started.resolve();
        },
      },
      { highWaterMark: 0 },
    );
    const pending = Promise.resolve(put(body, controller.signal));
    const cancel = async () => {
      controller.abort();
      return pending;
    };
    cleanups.push(async () => {
      await cancel();
    });
    await Promise.race([
      started.promise,
      pending.then((res) => {
        throw new Error(`unexpected ${res.status}`);
      }),
    ]);
    return cancel;
  }
  const cancel = await hold(alice);
  for (let i = 1; i < 4; i++) await hold(alice);
  expect((await alice.put()).status).toBe(429);
  for (let i = 0; i < 4; i++) await hold(bob);
  const busy = await third.put();
  expect(busy.status).toBe(429);
  expect(await busy.json()).toEqual({ error: "rate_limited" });
  expect((await alice.reset()).status).toBe(200);
  expect((await cancel()).status).toBe(400);
  const resumed = await third.put();
  expect(resumed.status).toBe(200);
  const id = (await resumed.json()).bots[0].appearance.still.id;
  expect((await alice.put()).status).toBe(200);
  expect((await alice.get(id)).status).toBe(404);
  expect((await alice.reset()).status).toBe(200);
  expect(await (await third.get(id)).bytes()).toEqual(new Uint8Array(png));
});
