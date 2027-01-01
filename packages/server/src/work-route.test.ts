import { afterEach, expect, spyOn, test } from "bun:test";
import { fakePublish } from "./cohub/fake-works";
import { assistants } from "./db";
import { createApiRuntime } from "./index";

const id = crypto.randomUUID();
const spaceId = crypto.randomUUID();
const owner = crypto.randomUUID();
const version = crypto.randomUUID();
const path = "/w/alex/studio/demo";
const content = `/api/works/${id}/content`;
const query = "?lang=en&embed=1&x=a%2Fb&x=2";
const env = {
  COBO_INTEGRATION: "direct",
  COBO_DB_PATH: ":memory:",
  COBO_ORIGIN: "https://app.example.test",
  COHUB_BASE_URL: "https://upstream.example.test",
  LOGTO_APP_ID: "app",
  LOGTO_APP_SECRET: crypto.randomUUID(),
  LOGTO_COOKIE_SECRET: crypto.randomUUID(),
};
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function fixture(origin = env.COBO_ORIGIN) {
  const { app, service, close } = createApiRuntime({ ...env, COBO_ORIGIN: origin });
  const requests: Request[] = [];
  const detail = {
    app: {
      id,
      spaceId,
      userUuid: owner,
      slug: "demo",
      status: "published",
      visibility: "public",
      currentVersionId: version,
      latestVersion: 1,
      meta: { title: "Demo" },
      targetType: "file",
      targetRef: "index.html",
      assetKey: `w/${spaceId}/demo/837d3419f640/content/index.html`,
    },
    owner: { username: "alex", userUuid: owner },
    space: { id: spaceId, slug: "studio", userUuid: owner },
    version: { id: version, version: 1, contentKind: "web" },
    content: {
      kind: "web",
      targetType: "file",
      path: "index.html",
      url: `https://works.cohub.live/w/${spaceId}/demo/837d3419f640/content/index.html`,
    },
  };
  const upstream = {
    app: () => Response.json(detail),
    space: () => Response.json({ id: spaceId, userUuid: owner }),
    asset: () => new Response("unexpected", { status: 500 }),
  };
  const mock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        requests.push(req);
        if (req.url === `${env.COHUB_BASE_URL}/api/spaces/${spaceId}`) return upstream.space();
        if (req.url.startsWith(`${env.COHUB_BASE_URL}/api/apps/`)) return upstream.app();
        if (req.url === detail.content.url) return upstream.asset();
        throw new Error("Unexpected request");
      },
      { preconnect: fetch.preconnect },
    ),
  );
  cleanup.push(async () => {
    mock.mockRestore();
    await close();
  });
  const get = (href: string) =>
    app.request(origin + href, {
      headers: { cookie: "local-only=1", authorization: "Bearer ignored" },
    });
  return { get, detail, upstream, requests, service };
}

test("malformed work paths never touch authentication, the SDK or provisioning", async () => {
  const { get, service, requests } = fixture();
  const read = spyOn(service.auth, "readPrincipal");
  for (const invalid of [
    "/w",
    "/w/",
    "/w/invalid",
    "/w/%61lex/studio/demo",
    "/w/a/b/c/d",
    "/w/a--b/b/c",
    "/api/works/not-id/content",
  ]) {
    const response = await get(invalid);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  expect(read).not.toHaveBeenCalled();
  expect(requests).toHaveLength(0);
  expect(service.db.select().from(assistants).all()).toHaveLength(0);
});

test("anonymous id and old slugs resolve live to the local canonical URL without propagating credentials", async () => {
  const { get, requests, detail, upstream, service } = fixture();
  upstream.app = () => Response.json({ ...detail, redirectTo: "/alex/studio/w/demo" });
  for (const from of [`/w/${id}`, "/w/old/sketchbook/demo"]) {
    const result = await get(from + query);
    expect(result.status).toBe(302);
    expect(result.headers.get("location")).toBe(path + query);
    expect(result.headers.get("cache-control")).toBe("no-store");
  }
  const page = await get(path + query);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain(`src="${content}?lang=en"`);
  expect(html).not.toContain(spaceId);
  expect(html).not.toContain("cohub.live");
  expect(html).not.toContain("ignored");
  const frame = await get(content + query);
  expect(frame.status).toBe(302);
  expect(frame.headers.get("location")).toBe(`${detail.content.url}?lang=en`);
  expect(frame.headers.get("referrer-policy")).toBe("no-referrer");
  expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
    `/api/apps/${id}/public`,
    "/api/apps/by-slug/old/sketchbook/demo",
    "/api/apps/by-slug/alex/studio/demo",
    `/api/apps/${id}/public`,
  ]);
  for (const request of requests) {
    expect(request.headers.has("authorization")).toBe(false);
    expect(request.headers.has("cookie")).toBe(false);
    expect(new URL(request.url).search).toBe("");
  }
  expect(service.db.select().from(assistants).all()).toHaveLength(0);
  detail.space.slug = "";
  expect((await get(`/w/${id}`)).status).toBe(200);
  detail.app.status = "disabled";
  expect((await get(content)).status).toBe(404);
});

test("only covers skip the canonical redirect and keep the authenticated content hop", async () => {
  const { get, requests, detail } = fixture();
  const source = `/w/${id}`;
  const cover = await get(`${source}${query}&cover=1`);
  expect(cover.status).toBe(200);
  expect(cover.headers.has("location")).toBe(false);
  expect(await cover.text()).toContain(`src="${content}?cover=1&amp;lang=en"`);
  expect(requests).toHaveLength(1);
  expect(new URL(requests[0].url).pathname).toBe(`/api/apps/${id}/public`);
  const redirected = await get(`${content}?cover=1&lang=en`);
  expect(redirected.headers.get("location")).toBe(`${detail.content.url}?lang=en`);
  expect(requests).toHaveLength(2);
  for (const suffix of ["", query, `${query}&cover=0`]) {
    const page = await get(source + suffix);
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe(path + suffix);
  }
});

test("port works cannot frame or redirect back to the active Cobo origin", async () => {
  const origin = `https://s-${spaceId}-3000.cohub.live`;
  const { get, detail } = fixture(origin);
  Object.assign(detail.app, { assetKey: null, targetType: "port", targetRef: "3000" });
  Object.assign(detail.content, {
    kind: "port",
    targetType: "port",
    port: "3000",
    url: origin + "/",
  });
  expect((await get(path)).status).toBe(404);
  expect((await get(content)).status).toBe(404);
});

test("Board embeds preserve playback mode; media stays native", async () => {
  const { get, detail } = fixture();
  detail.app.targetRef = "demo.board";
  detail.app.assetKey = `w/${spaceId}/demo/2814f6010d69/content/board.json`;
  Object.assign(detail.content, {
    path: "demo.board",
    kind: "board",
    versionId: version,
    url: `https://works.cohub.live/${detail.app.assetKey}`,
  });
  const board = await get(content + query);
  expect(board.headers.get("location")).toBe(
    "https://cohub.live/alex/studio/w/demo?embed=1&lang=en",
  );
  for (const [mime, tag, ext] of [
    ["video/mp4", "video", "mp4"],
    ["audio/mpeg", "audio", "mp3"],
    ["image/png", "img", "png"],
  ]) {
    detail.app.targetRef = `demo.${ext}`;
    detail.app.assetKey = `w/${spaceId}/demo/2814f6010d69/content/content.${ext}`;
    Object.assign(detail.content, {
      path: detail.app.targetRef,
      kind: "file",
      sizeBytes: 256,
      mimeType: mime,
      url: `https://works.cohub.live/${detail.app.assetKey}`,
    });
    const html = await (await get(path)).text();
    expect(html).toContain(`<${tag}`);
    expect(html).toContain(content);
    expect(html).not.toContain(spaceId);
  }
});

test("covers recheck live type, size and access on both shell and content requests", async () => {
  const { get, detail } = fixture();
  const shell = `${path}?cover=1`;
  const asset = `${content}?cover=1`;
  const limit = 12 * 1024 * 1024;
  detail.app.targetRef = "demo.png";
  detail.app.assetKey = `w/${spaceId}/demo/2814f6010d69/content/content.png`;
  Object.assign(detail.content, {
    kind: "file",
    path: detail.app.targetRef,
    sizeBytes: limit,
    mimeType: "image/png",
    url: `https://works.cohub.live/${detail.app.assetKey}`,
  });
  expect(await (await get(shell)).text()).toContain(`src="${asset}"`);
  expect((await get(asset)).headers.get("location")).toBe(detail.content.url);
  for (const [mimeType, sizeBytes] of [
    ["image/png", limit + 1],
    ["image/svg+xml", 200],
    ["application/octet-stream", 200],
    ["text/plain", 2 * 1024 * 1024 + 1],
    ["audio/mpeg", 200],
    ["video/mp4", 200],
  ] as const) {
    Object.assign(detail.content, { mimeType, sizeBytes });
    expect((await get(shell)).status).toBe(404);
    expect((await get(asset)).status).toBe(404);
  }
  Object.assign(detail.content, { mimeType: "image/png", sizeBytes: 200 });
  detail.app.visibility = "space";
  expect((await get(shell)).status).toBe(401);
  expect((await get(asset)).status).toBe(401);
});

test("restricted works require the viewer's own rights on every page and content request", async () => {
  const { get, requests, service, detail, upstream } = fixture();
  detail.app.visibility = "space";
  const anon = await get(`/w/${id}${query}`);
  expect(anon.status).toBe(401);
  expect(await anon.text()).toContain(
    `/api/auth/login?returnTo=${encodeURIComponent(`/w/${id}${query}`)}`,
  );
  expect((await get(content)).status).toBe(401);
  requests.length = 0;
  const principal = {
    userId: "local",
    cohubUserId: crypto.randomUUID(),
    accessToken: "viewer-only",
  };
  spyOn(service.auth, "readPrincipal").mockResolvedValue(principal);
  expect((await get(path)).status).toBe(403);
  expect((await get(content)).status).toBe(403);
  upstream.space = () =>
    Response.json({ id: spaceId, userUuid: owner, access: { permissions: ["space.view"] } });
  const allowed = await get(path);
  expect(allowed.status).toBe(200);
  expect(await allowed.text()).not.toContain(principal.accessToken);
  const frame = await get(content + "?lang=unknown&token=ignored");
  expect(frame.headers.get("location")).toBe(detail.content.url);
  expect(requests).toHaveLength(8);
  for (const req of requests)
    expect(req.headers.get("authorization")).toBe(`Bearer ${principal.accessToken}`);
});

test("bounded text uses credential-free UTF-8, never follows redirects and fails closed on excess bytes", async () => {
  const { get, requests, detail, upstream, service } = fixture();
  spyOn(service.auth, "readPrincipal").mockResolvedValue({
    userId: "local",
    cohubUserId: owner,
    accessToken: "viewer-only",
  });
  const text = "河边散步 <script>unsafe()</script>";
  const bytes = new TextEncoder().encode(text);
  detail.version.contentKind = "file";
  detail.app.targetRef = "doc.md";
  detail.app.assetKey = `w/${spaceId}/demo/2814f6010d69/content/content.md`;
  Object.assign(detail.content, {
    path: "doc.md",
    name: "doc.md",
    kind: "file",
    sizeBytes: bytes.length,
    mimeType: "text/markdown",
    sha256: "a".repeat(64),
    url: `https://works.cohub.live/${detail.app.assetKey}`,
  });
  upstream.asset = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.slice(0, 2));
          controller.enqueue(bytes.slice(2));
          controller.close();
        },
      }),
    );
  const response = await get(path);
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain("河边散步");
  expect(html).not.toContain("<script>unsafe()");
  expect(requests[1]?.headers.has("authorization")).toBe(false);
  expect(requests[1]?.headers.has("cookie")).toBe(false);
  expect(requests[1]?.redirect).toBe("error");
  upstream.asset = () => new Response(new Uint8Array(2 * 1024 * 1024 + 1));
  expect((await get(path)).status).toBe(503);
  upstream.asset = () => Response.redirect("https://other.example.test");
  expect((await get(path)).status).toBe(503);
});

test("restricted, missing, disabled, unsafe or transient app responses do not resolve to a stale entry", async () => {
  const { get, upstream, detail } = fixture();
  detail.app.assetKey = "";
  expect((await get(`/w/${id}`)).status).toBe(404);
  for (const [status, expected] of [
    [401, 401],
    [403, 401],
    [404, 404],
    [429, 503],
    [500, 503],
  ]) {
    upstream.app = () => new Response("private error", { status });
    const response = await get(path);
    expect(response.status).toBe(expected);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).not.toContain("private error");
  }
});

test("offline app serves the same standalone shell, canonical paths and login without provisioning", async () => {
  const { app, service, close } = createApiRuntime({ NODE_ENV: "test", COBO_AUTH_MODE: "dev" });
  cleanup.push(close);
  const input = {
    slug: "offline-demo",
    title: "Demo",
    targetType: "file",
    targetRef: "demo.txt",
  } as const;
  const { workId } = fakePublish({ ...input, visibility: "public" });
  const current = `/w/alex/studio/${input.slug}${query}`;
  for (const from of [`/w/${workId}`, `/w/alex/sketchbook/${input.slug}`]) {
    expect((await app.request(from + query)).headers.get("location")).toBe(current);
  }
  const cover = await app.request(`/w/${workId}${query}&cover=1`);
  expect(cover.status).toBe(200);
  expect(await cover.text()).toContain("白鹭");
  expect((await app.request(current)).status).toBe(200);
  fakePublish({ ...input, visibility: "space" });
  expect((await app.request(`/w/${workId}`)).status).toBe(401);
  const login = await app.request(`/api/auth/login?returnTo=${encodeURIComponent(current)}`);
  expect(login.headers.get("location")).toBe(current);
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const result = await app.request(current, { headers: { cookie } });
  expect(await result.text()).toContain("白鹭");
  expect(service.db.select().from(assistants).all()).toHaveLength(0);
});
