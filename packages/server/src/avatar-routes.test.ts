import { afterEach, expect, spyOn, test } from "bun:test";
import { AVATAR_MAX_BYTES, type WorkbenchSnapshot } from "@cobo/protocol";
import { createCoboClient } from "../../sdk/src";
import { findUser, registerUser } from "./auth/users";
import { putAvatar } from "./avatar-store";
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
