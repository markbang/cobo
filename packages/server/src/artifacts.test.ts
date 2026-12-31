import { afterEach, expect, test } from "bun:test";
import type { ArtifactOpen, ThreadItem } from "@cobo/protocol";
import { createCohubClient } from "@neta-art/cohub";
import { eq } from "drizzle-orm";
import { createCoboClient } from "../../sdk/src";
import { isTurnArtifact, openArtifact, registerArtifact, registeredArtifactId } from "./artifacts";
import { findUser, registerUser } from "./auth/users";
import { SdkCohubAdapter } from "./cohub";
import { artifacts, messages } from "./db";
import { deliverOnce } from "./delivery";
import { demoArtifacts } from "./demo-artifacts";
import { createApiRuntime } from "./index";
import { forBot } from "./team";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function card(item: ThreadItem): ArtifactOpen {
  const part = item.parts[0];
  if (part.type !== "interaction" || part.spec.component.kind !== "artifact")
    throw new Error("Expected file card");
  return {
    type: "artifact.open",
    messageId: item.id,
    blockId: part.blockId,
    artifactId: part.spec.component.artifactId,
  };
}

async function fixture() {
  const { app, close, service } = createApiRuntime({ NODE_ENV: "test", COBO_AUTH_MODE: "dev" });
  cleanups.push(close);
  const login = await app.request("/api/auth/login");
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const request = async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    return app.request(url, { ...init, headers });
  };
  const client = createCoboClient({ fetch: request });
  const principal = await service.auth.readPrincipal(
    new Request(service.auth.origin, { headers: { cookie } }),
  );
  const ctx = await service.run(principal!, (workspace) => workspace);
  const register = async (mime: string, content: string, name = "report.md") => {
    const path = `deliverables/issue/${name}`;
    await ctx.space.files.write({ path, content, encoding: "utf-8" });
    ctx.db.transaction(await registerArtifact(ctx, crypto.randomUUID(), path, mime));
    return card(ctx.feed.snapshot().thread.at(-1)!);
  };
  return { app, request, client, ctx, register };
}

for (const locale of ["zh-CN", "en"] as const) {
  test(`offline ${locale} briefing registers real, card-bound files only on demand`, async () => {
    const { ctx, client } = await fixture();
    expect((await client.workbench()).artifacts).toEqual([]);
    await demoArtifacts(ctx, locale);
    const state = await client.workbench();
    expect(state.artifacts).toHaveLength(4);
    expect(JSON.stringify(state)).not.toMatch(/deliverables\/|fake-offline|\.cohub\//);
    const inputs = state.thread.map(card);
    const kinds = [];
    for (const input of inputs) {
      expect(input.artifactId).toMatch(/^[\w-]{22}$/);
      const preview = await client.previewArtifact(input);
      const kind = preview.headers.get("x-cobo-preview");
      kinds.push(kind);
      const bytes = await preview.bytes();
      const download = await client.downloadArtifact(input);
      expect(download.headers.get("content-disposition")).toStartWith("attachment; filename*=");
      expect(await download.bytes()).toEqual(bytes);
      if (kind === "image") {
        expect(preview.headers.get("content-type")).toBe("image/webp");
        expect(new TextDecoder().decode(bytes.slice(8, 12))).toBe("WEBP");
      } else {
        const text = new TextDecoder().decode(bytes);
        expect(text).toContain(locale === "zh-CN" ? "封面" : "cover");
        if (kind === "code") expect(JSON.parse(text)[0].time).toBe("09:30");
      }
    }
    expect(kinds).toEqual(["markdown", "code", "image", "html"]);
  });
}

test("delegated files keep their original card and ID on replay, even after another turn reuses the path", async () => {
  const { ctx, client } = await fixture();
  const pm = forBot(ctx, "pm");
  const path = "bots/pm/deliverables/inbox/spec.md";
  const mime = "text/markdown";
  await pm.space.files.write({ path, content: "# Feedback inbox", encoding: "utf-8" });
  const deliver = async (turn: string) => {
    await deliverOnce(pm, "artifact", crypto.randomUUID(), [pm.botId, turn, path, mime], () =>
      registerArtifact(pm, turn, path, mime),
    );
    return registeredArtifactId(pm, turn, path, mime);
  };
  await expect(
    registerArtifact({ ...pm, mainSessionId: ctx.mainSessionId }, "other", path, mime),
  ).rejects.toMatchObject({ code: "forbidden" });
  const id = await deliver("delegated");
  const next = await deliver("later");
  expect(next).not.toBe(id);
  expect(await deliver("delegated")).toBe(id);
  const state = await client.workbench();
  expect(state.artifacts).toHaveLength(2);
  expect(state.artifacts).toContainEqual({ id, botId: "pm", name: "spec.md", mime });
  expect(state.thread.map((item) => item.botId)).toEqual(["pm", "pm"]);
  expect(JSON.stringify(state)).not.toContain("bots/pm/");
  const input = card(state.thread[0]);
  expect(input.artifactId).toBe(id);
  expect(await (await client.previewArtifact(input)).text()).toBe("# Feedback inbox");
  expect(await (await client.downloadArtifact(input)).text()).toBe("# Feedback inbox");
  await expect(
    client.previewArtifact({ ...input, messageId: state.thread[1].id }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    openArtifact(ctx, id, new Request(new URL(client.artifactUrl(input), ctx.origin))),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(isTurnArtifact(pm, "delegated", id)).toBeTrue();
  expect(isTurnArtifact(pm, "delegated", next)).toBeFalse();
  expect(isTurnArtifact(ctx, "delegated", id)).toBeFalse();
  if (!pm.memorySessionId) throw new Error("Missing PM memory session");
  expect(isTurnArtifact({ ...pm, mainSessionId: pm.memorySessionId }, "delegated", id)).toBeFalse();
  expect(isTurnArtifact({ ...pm, userId: "other" }, "delegated", id)).toBeFalse();
  expect(() => registeredArtifactId(pm, "delegated", path, "text/plain")).toThrow("not_found");
  ctx.db.update(messages).set({ botId: "cos" }).where(eq(messages.id, input.messageId)).run();
  expect(isTurnArtifact(pm, "delegated", id)).toBeFalse();
  await expect(client.downloadArtifact(input)).rejects.toMatchObject({ status: 404 });
});

test("only the primary Bot can register legacy root files, and no Bot can claim a sibling's files", async () => {
  const { ctx, client } = await fixture();
  const pm = forBot(ctx, "pm");
  const mime = "text/plain";
  for (const [path, owner, other] of [
    ["deliverables/file.txt", ctx, pm],
    ["bots/cos/deliverables/file.txt", ctx, pm],
    ["bots/pm/deliverables/file.txt", pm, ctx],
  ] as const) {
    await ctx.space.files.write({ path, content: "done", encoding: "utf-8" });
    await expect(registerArtifact(other, "turn", path, mime)).rejects.toMatchObject({
      code: "invalid_request",
    });
    ctx.db.transaction(await registerArtifact(owner, "turn", path, mime));
    const input = card(ctx.feed.snapshot().thread.at(-1)!);
    expect(registeredArtifactId(owner, "turn", path, mime)).toBe(input.artifactId);
    expect(await (await client.downloadArtifact(input)).text()).toBe("done");
    ctx.db
      .update(artifacts)
      .set({ botId: other.botId })
      .where(eq(artifacts.id, input.artifactId))
      .run();
    await expect(client.downloadArtifact(input)).rejects.toMatchObject({ status: 404 });
    expect(isTurnArtifact(owner, "turn", input.artifactId)).toBeFalse();
  }
});

test("wrong origin, user, workspace, path or source cannot open a file", async () => {
  const { app, request, ctx, client, register } = await fixture();
  const first = await register("text/markdown", "one");
  const second = await register("text/plain", "two", "other.txt");
  const url = client.artifactUrl(first);
  expect((await app.request(url)).status).toBe(401);
  expect((await request(url, { headers: { origin: "https://foreign.invalid" } })).status).toBe(403);
  expect((await request(`${url}&blockId=b2`)).status).toBe(400);
  await expect(
    client.previewArtifact({ ...first, messageId: second.messageId }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    client.previewArtifact({ ...first, artifactId: second.artifactId }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    client.downloadArtifact({ ...first, blockId: second.blockId }),
  ).rejects.toMatchObject({ status: 404 });
  const profile = {
    logtoSub: "other",
    cohubUserId: "other",
    displayName: "Test",
    email: null,
    avatarUrl: null,
  };
  registerUser(ctx.db, profile);
  const other = findUser(ctx.db, profile)!;
  for (const patch of [
    { cohubSpaceId: "other" },
    { cohubSpaceId: ctx.space.id, userId: other.userId },
    { userId: ctx.userId, path: "deliverables/../private" },
  ]) {
    ctx.db.update(artifacts).set(patch).where(eq(artifacts.id, first.artifactId)).run();
    await expect(client.previewArtifact(first)).rejects.toMatchObject({ status: 404 });
  }
});

test("active documents never get executable response types, even on download", async () => {
  const { client, register } = await fixture();
  const content = "<svg><script>alert(1)</script></svg>";
  for (const mime of [
    "image/svg+xml",
    "image/png",
    "application/x-custom",
    "text/html",
    "text/javascript",
  ]) {
    const input = await register(mime, content, "report.html");
    if (mime.startsWith("text/")) {
      const preview = await client.previewArtifact(input);
      expect(preview.headers.get("content-security-policy")).toContain("sandbox");
      expect(preview.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(preview.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await preview.text()).toBe(content);
    } else {
      await expect(client.previewArtifact(input)).rejects.toMatchObject({ status: 400 });
    }
    const download = await client.downloadArtifact(input);
    expect(download.headers.get("content-type")).toBe("application/octet-stream");
    expect(await download.text()).toBe(content);
  }
});

async function sdkSpace(serve: (signal: AbortSignal) => Response) {
  const fetchFile = async (input: string, init: RequestInit) => {
    const { pathname, searchParams } = new URL(input);
    const id = "offline";
    if (pathname === "/api/spaces/offline") return Response.json({ id, userUuid: "u" });
    expect(pathname).toBe("/api/spaces/offline/fs/download");
    expect(searchParams.get("path")).toBe("deliverables/issue/report.md");
    expect(init.signal).toBeDefined();
    return serve(init.signal!);
  };
  const client = createCohubClient({
    getAccessToken: () => "offline",
    baseUrl: "https://offline.invalid",
    fetch: fetchFile as typeof fetch,
  });
  cleanups.push(async () => client.dispose());
  return new SdkCohubAdapter("u", client).getSpace("offline");
}

test("real SDK transport: exact snapshot in bounded chunks; a changed tail never reaches the browser", async () => {
  const { client, ctx, register } = await fixture();
  let tail = "end";
  const sdk = await sdkSpace(() => {
    let count = 0;
    return new Response(
      new ReadableStream({
        pull(controller) {
          if (++count <= 32) controller.enqueue(new Uint8Array(32 * 1024).fill(count));
          else {
            controller.enqueue(new TextEncoder().encode(tail));
            controller.close();
          }
        },
      }),
      {
        headers: {
          location: "https://offline.invalid",
          "content-disposition": "attachment; filename=private",
          "set-cookie": "private=1",
        },
      },
    );
  });
  ctx.space.openFile = sdk.openFile;
  const input = await register("text/markdown", "");
  const first = await client.downloadArtifact(input);
  expect(JSON.stringify([...first.headers])).not.toMatch(
    /private=1|filename=private|offline.invalid|deliverables/,
  );
  expect(first.headers.get("content-length")).toBe(String(1024 * 1024 + 3));
  tail = "bad";
  await expect(client.previewArtifact(input)).rejects.toMatchObject({
    code: "conflict",
    status: 409,
  });
  const reader = first.body!.getReader();
  let count = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    expect(value.byteLength).toBeLessThanOrEqual(64 * 1024);
    if (count === 1024 * 1024) expect(new TextDecoder().decode(value)).toBe("end");
    else expect(value[0]).toBe(1 + count / (32 * 1024));
    count += value.byteLength;
  }
  expect(count).toBe(1024 * 1024 + 3);
});

test("SDK preflight cancellation, oversized preview and upstream errors release the transfer", async () => {
  const { client, ctx, register } = await fixture();
  const input = await register("text/plain", "ok");
  const ready = Promise.withResolvers<void>();
  let cancellations = 0;
  let mode = "wait";
  const sdk = await sdkSpace((signal) => {
    if (mode === "missing") return Response.json({ message: "private" }, { status: 404 });
    if (mode === "partial") return new Response("part", { status: 206 });
    return new Response(
      new ReadableStream({
        pull(controller) {
          ready.resolve();
          if (mode === "large") controller.enqueue(new Uint8Array(128 * 1024));
        },
        cancel() {
          if (mode === "wait") expect(signal.aborted).toBeTrue();
          cancellations++;
        },
      }),
    );
  });
  ctx.space.openFile = sdk.openFile;
  const abort = new AbortController();
  const response = client.previewArtifact(input, abort.signal);
  await ready.promise;
  abort.abort();
  await expect(response).rejects.toThrow();
  expect(cancellations).toBe(1);
  mode = "large";
  await expect(client.previewArtifact(input)).rejects.toMatchObject({ status: 400 });
  expect(cancellations).toBe(2);
  mode = "missing";
  await expect(client.downloadArtifact(input)).rejects.toMatchObject({ status: 404 });
  mode = "partial";
  await expect(client.downloadArtifact(input)).rejects.toMatchObject({ status: 503 });
});

test("backpressure bounds open snapshots; reader cancellation frees slots without draining", async () => {
  const { client, register, request } = await fixture();
  const input = await register("text/plain", "x".repeat(300_000));
  const url = client.artifactUrl(input);
  expect((await request(url, { method: "HEAD" })).status).toBe(200);
  const held = [];
  for (let i = 0; i < 8; i++) held.push((await client.downloadArtifact(input)).body!.getReader());
  await expect(client.downloadArtifact(input)).rejects.toMatchObject({ status: 429 });
  for (const reader of held) {
    expect((await reader.read()).value!.length).toBeLessThan(300_000);
    await reader.cancel();
  }
  const abort = new AbortController();
  const next = await client.downloadArtifact(input, abort.signal);
  const reader = next.body!.getReader();
  await reader.read();
  abort.abort();
  await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
  expect((await (await client.downloadArtifact(input)).bytes()).length).toBe(300_000);
});

test("empty files need no stream lease, oversized registrations stop at the byte limit", async () => {
  const { ctx, register, client } = await fixture();
  const input = await register("text/plain", "");
  expect(await (await client.previewArtifact(input)).text()).toBe("");
  const chunk = new Uint8Array(1024 * 1024);
  let cancelled = false;
  ctx.space.openFile = async () =>
    new ReadableStream({
      pull(controller) {
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
  await expect(register("text/plain", "", "extra.txt")).rejects.toMatchObject({
    code: "invalid_request",
  });
  expect(cancelled).toBeTrue();
  expect((await client.workbench()).artifacts).toHaveLength(1);
});
