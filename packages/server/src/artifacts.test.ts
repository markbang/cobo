import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ArtifactOpen, ThreadItem } from "@cobo/protocol";
import { createCohubClient } from "@neta-art/cohub";
import { eq } from "drizzle-orm";
import { createCoboClient } from "../../sdk/src";
import { isTurnArtifact, openArtifact, registerArtifact, registeredArtifactId } from "./artifacts";
import { findUser, registerUser } from "./auth/users";
import { workbenchCommand } from "./cli/workbench";
import { SdkCohubAdapter } from "./cohub";
import { artifacts, messages } from "./db";
import { deliverOnce } from "./delivery";
import { demoArtifacts } from "./demo-artifacts";
import { Feed } from "./feed";
import { createApiRuntime } from "./index";
import { agentTask, forBot } from "./team";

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

async function agentFixture() {
  const base = await fixture();
  const { db, userId } = base.ctx;
  const ctx = { ...base.ctx, feed: new Feed(db, userId, "agent") };
  const { outputDir, text: prompt } = agentTask(ctx, "Package this for me");
  async function deliver(name: string, ...chunks: Uint8Array[]) {
    if (chunks.length) {
      ctx.space.openFile = async () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        });
    }
    await workbenchCommand(ctx, {
      action: "artifact",
      payload: { path: `${outputDir}/${name}` },
      deliveryKey: crypto.randomUUID(),
      source: "turn",
      sessionId: ctx.mainSessionId,
      turnId: crypto.randomUUID(),
      prompt,
    });
    return card(ctx.feed.snapshot().thread.at(-1)!);
  }
  return { ...base, ctx, deliver };
}

test("agent registration accepts only named formats and matching signatures, even across reads", async () => {
  const { ctx, deliver, client } = await agentFixture();
  for (const name of [
    ".a.zip",
    "../a.zip",
    "a/b.zip",
    "a\\b.zip",
    "a%2fb.zip",
    " zip.zip",
    "a.zip ",
    "a..zip",
    "a. zip",
    "a\r\n.zip",
    "a\u202e.zip",
    "con.zip",
    "a.pdf.exe",
    "a.bin",
    "a.svg",
    "a.gz",
  ]) {
    await expect(deliver(name, Buffer.from("PK\x03\x04"))).rejects.toThrow("invalid_request");
  }
  const zip = "PK\x03\x04";
  const ole = "\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1";
  for (const [suffix, signature] of Object.entries({
    apk: zip,
    zip,
    "TAR.Gz": "\x1f\x8b\x08",
    tgz: "\x1f\x8b\x08",
    dmg: "UDIFkoly" + "\0".repeat(508),
    exe: "MZ",
    msi: ole,
    deb: "!<arch>\ndebian-binary",
    AppImage: "\x7fELF\x02\x01\x01\x00AI\x02",
    pdf: "%PDF-1.7",
    doc: ole,
    xls: ole,
    ppt: ole,
    docx: zip,
    xlsx: zip,
    pptx: zip,
    png: "\x89PNG\r\n\x1a\n",
    jpg: "\xff\xd8\xff",
    jpeg: "\xff\xd8\xff",
    gif: "GIF89a",
    webp: "RIFF1234WEBP",
  })) {
    const name = `试用 v2.1.0 (arm64).${suffix}`;
    await expect(deliver(name, Buffer.from("not binary"))).rejects.toThrow("invalid_request");
    const bytes = Buffer.from(signature + (suffix === "dmg" ? "" : "\0\xff"), "latin1");
    const input = await deliver(
      name,
      bytes.subarray(0, 1),
      bytes.subarray(1, 8),
      bytes.subarray(8),
    );
    const file = ctx.feed.snapshot().artifacts.at(-1)!;
    expect(file).toMatchObject({ name, size: bytes.length });
    if (file.mime.startsWith("image/")) {
      const response = await client.previewArtifact(input);
      expect(response.headers.get("x-cobo-preview")).toBe("image");
      expect(await response.bytes()).toEqual(new Uint8Array(bytes));
    } else {
      await expect(client.previewArtifact(input)).rejects.toMatchObject({ status: 400 });
    }
  }
});

test("a 100 MiB private APK streams only after the full snapshot matches its size and digest", async () => {
  const { ctx, deliver, client, app } = await agentFixture();
  const chunk = new Uint8Array(1024 * 1024);
  const header = Buffer.from("PK\x03\x04");
  let tail = Buffer.from("end");
  let chunks = 100;
  let cancelled = false;
  ctx.space.openFile = async () => {
    let index = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index++ === 0) controller.enqueue(header);
        else if (index <= chunks + 1) controller.enqueue(chunk);
        else {
          controller.enqueue(tail);
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    });
  };
  const input = await deliver("Demo 2.3.APK");
  const size = header.length + chunk.length * chunks + tail.length;
  const expected = createHash("sha256").update(header);
  for (let i = 0; i < chunks; i++) expected.update(chunk);
  const hash = expected.update(tail).digest("hex");
  expect(ctx.db.select().from(artifacts).get()).toMatchObject({
    hash,
    size,
    mime: "application/vnd.android.package-archive",
  });
  expect((await app.request(client.artifactUrl(input))).status).toBe(401);
  await expect(client.previewArtifact(input)).rejects.toMatchObject({ status: 400 });
  const response = await client.downloadArtifact(input);
  expect(response.headers.get("content-type")).toBe("application/octet-stream");
  expect(response.headers.get("content-length")).toBe(String(size));
  expect(response.headers.get("content-disposition")).toBe(
    "attachment; filename*=UTF-8''Demo%202.3.APK",
  );
  tail = Buffer.from("bad");
  await expect(client.downloadArtifact(input)).rejects.toMatchObject({ status: 409 });
  const received = createHash("sha256");
  for await (const bytes of response.body!) {
    expect(bytes.length).toBeLessThanOrEqual(64 * 1024);
    received.update(bytes);
  }
  expect(received.digest("hex")).toBe(hash);
  chunks = 130;
  await expect(deliver("oversized.apk")).rejects.toThrow("invalid_request");
  expect(cancelled).toBeTrue();
  expect(ctx.feed.snapshot().artifacts).toHaveLength(1);
}, 30_000);

test("aborting agent registration cancels the upstream stream without pinning a partial file", async () => {
  const { ctx, deliver } = await agentFixture();
  const abort = new AbortController();
  ctx.signal = abort.signal;
  const started = Promise.withResolvers<void>();
  let cancelled = false;
  ctx.space.openFile = async () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from("PK\x03\x04"));
      },
      pull() {
        started.resolve();
      },
      cancel() {
        cancelled = true;
      },
    });
  const result = deliver("package.zip");
  await started.promise;
  abort.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(cancelled).toBeTrue();
  expect(ctx.feed.snapshot().artifacts).toBeEmpty();
});

test("agent downloads outgrow preview limits without skipping text checks at chunk boundaries", async () => {
  const { ctx, deliver, client } = await agentFixture();
  const large = Buffer.alloc(2 * 1024 * 1024, 97);
  const utf8 = Buffer.from("中");
  const input = await deliver("版本.md", large, utf8.subarray(0, 1), utf8.subarray(1));
  await expect(client.previewArtifact(input)).rejects.toMatchObject({ status: 400 });
  expect((await (await client.downloadArtifact(input)).text()).endsWith("中")).toBeTrue();
  ctx.db
    .update(artifacts)
    .set({ size: large.length })
    .where(eq(artifacts.id, input.artifactId))
    .run();
  await expect(client.downloadArtifact(input)).rejects.toMatchObject({ status: 409 });
  const image = await deliver("cover.gif", Buffer.from("GIF89a"), ...Array(6).fill(large));
  await expect(client.previewArtifact(image)).rejects.toMatchObject({ status: 400 });
  await (await client.downloadArtifact(image)).body!.cancel();
  await expect(deliver("invalid.txt", utf8.subarray(0, 1))).rejects.toThrow("invalid_request");
  for (const [name, start, end] of [
    ["example.ts", "\nnull", "\0"],
    ["index.HTML", "<scr", "ipt>"],
    ["protocol.csv", "<interac", "tion-json>"],
    ["event.html", "<p onclick", " ".repeat(256 * 1024) + "=x>"],
    ["data.json", '{"data":"\\u00', '3cinteraction-json>"}'],
  ]) {
    const prefix = Buffer.alloc(128 * 1024 - Buffer.byteLength(start), 32);
    await expect(deliver(name, prefix, Buffer.from(start), Buffer.from(end))).rejects.toThrow(
      "invalid_request",
    );
  }
  const json = await deliver(
    "data.json",
    Buffer.from('["'),
    ...Array(5).fill(large),
    Buffer.from('"]'),
  );
  await expect(client.previewArtifact(json)).rejects.toMatchObject({ status: 400 });
  expect(ctx.feed.snapshot().artifacts).toHaveLength(3);
}, 15_000);

test("explicit attachments preserve filenames and bytes across chunk boundaries", async () => {
  const { ctx, deliver, client } = await agentFixture();
  for (const [name, start, end] of [
    ["AGENTS.md", "\ntok", "en=example Bearer example /workspace"],
    ["sessionId.csv", ctx.mainSessionId.slice(0, 8), ctx.mainSessionId.slice(8)],
    ["command.txt", "cobo ", " ".repeat(256 * 1024) + "say"],
    ["data.json", '{"to\\u006ben":"\\u00', '2eagents/path"}'],
  ]) {
    const prefix = Buffer.alloc(128 * 1024 - Buffer.byteLength(start), 32);
    const chunks = [prefix, Buffer.from(start), Buffer.from(end)];
    const input = await deliver(name, ...chunks);
    expect(ctx.feed.snapshot().artifacts.at(-1)?.name).toBe(name);
    expect(await (await client.downloadArtifact(input)).text()).toBe(
      Buffer.concat(chunks).toString(),
    );
  }
});

test("streamed JSON validates the entire document and checks unescaped keys and values across windows", async () => {
  const { ctx, deliver, client } = await agentFixture();
  for (const value of [
    '{"a":0',
    "[1,]",
    "0 1",
    "[1e]",
    '"bad\\u00xx"',
    '{"to\\u0000ken":"example"}',
    '{"value":"\\ud800"}',
    '{"\\u003cinteraction-json>":true}',
  ]) {
    await expect(deliver("invalid.json", Buffer.from(value))).rejects.toThrow("invalid_request");
  }
  const start = '["' + "a".repeat(128 * 1024 - 4) + "<int";
  await expect(
    deliver("tag.json", Buffer.from(start), Buffer.from("\\u00"), Buffer.from('65raction-json>"]')),
  ).rejects.toThrow("invalid_request");
  const prefix = Buffer.from(`{"rows":[${'{"value":true},'.repeat(20_000)}`);
  await expect(
    deliver(
      "rows.json",
      prefix,
      Buffer.from('{"name":"\\u003c/interac'),
      Buffer.from('tion-json>"}]}'),
    ),
  ).rejects.toThrow("invalid_request");
  expect(ctx.feed.snapshot().artifacts).toBeEmpty();
  const chunks = [
    Buffer.from('["' + "a".repeat(128 * 1024 - 1)),
    Buffer.from("\\ud83d"),
    Buffer.from('\\ude00"]'),
  ];
  const input = await deliver("rows.json", ...chunks);
  expect(await (await client.downloadArtifact(input)).text()).toBe(
    Buffer.concat(chunks).toString(),
  );
});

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
