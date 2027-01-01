import { expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverOptions } from "./server";

const development = { NODE_ENV: "development", COBO_AUTH_MODE: "dev" };
const api = () => ({ fetch: (request: Request) => new Response(new URL(request.url).pathname) });

test("development runs only the API behind Vite and keeps the event stream open", async () => {
  const options = await serverOptions(development, (env) => {
    expect(env.COBO_ORIGIN).toBe("http://127.0.0.1:5173");
    return api();
  });
  expect(options.hostname).toBe("127.0.0.1");
  expect(options.port).toBe(3000);
  const server = { timeout: mock() };
  const get = (path: string) => options.fetch(new Request(`http://localhost${path}`), server);
  expect((await get("/")).status).toBe(404);
  expect(await (await get("/api/preferences")).text()).toBe("/api/preferences");
  expect(server.timeout).not.toHaveBeenCalled();
  const request = new Request("http://localhost/api/events?cursor=1");
  await options.fetch(request, server);
  expect(server.timeout).toHaveBeenCalledWith(request, 0);
});

test("work requests bypass the web app and publishing gets a longer callback deadline", async () => {
  const options = await serverOptions(development, api);
  const server = { timeout: mock() };
  const work = new Request("http://localhost/w/user/project/demo?lang=en");
  expect(await (await options.fetch(work, server)).text()).toBe("/w/user/project/demo");
  expect(server.timeout).toHaveBeenCalledWith(work, 60);
  const publish = new Request("http://localhost/api/internal/cli/work", { method: "POST" });
  await options.fetch(publish, server);
  expect(server.timeout).toHaveBeenCalledWith(publish, 90);
  expect((await options.fetch(new Request("http://localhost/work"), server)).status).toBe(404);
  expect(server.timeout).toHaveBeenCalledTimes(2);
});

test("only GET /api/workbench gets a bounded provisioning timeout", async () => {
  const options = await serverOptions(development, api);
  const server = { timeout: mock() };
  const url = "http://localhost/api/workbench";
  await options.fetch(new Request(url, { method: "POST" }), server);
  await options.fetch(new Request(`${url}/other`), server);
  expect(server.timeout).not.toHaveBeenCalled();
  const request = new Request(`${url}?refresh=1`);
  expect(await (await options.fetch(request, server)).text()).toBe("/api/workbench");
  expect(server.timeout).toHaveBeenCalledTimes(1);
  expect(server.timeout).toHaveBeenCalledWith(request, 180);
});

test("only agent POSTs to a bot's reset-context route get the longer deadline", async () => {
  const agent = await serverOptions({ ...development, COBO_INTEGRATION: "agent" }, api);
  const server = { timeout: mock() };
  const url = "http://localhost/api/bots/design-2/reset-context";
  const post = { method: "POST" };
  await agent.fetch(new Request(url), server);
  for (const path of [
    "design-2/reset-context/extra",
    "pm/cos/reset-context",
    "pm/memory",
    "p_m/reset-context",
    "system/reset-context",
  ]) {
    await agent.fetch(new Request(`http://localhost/api/bots/${path}`, post), server);
  }
  for (const COBO_INTEGRATION of ["direct", "full", undefined]) {
    const other = await serverOptions({ ...development, COBO_INTEGRATION }, api);
    await other.fetch(new Request(url, post), server);
  }
  expect(server.timeout).not.toHaveBeenCalled();
  const request = new Request(url, post);
  expect(await (await agent.fetch(request, server)).text()).toBe(
    "/api/bots/design-2/reset-context",
  );
  expect(server.timeout).toHaveBeenCalledWith(request, 180);
});

test("only registration and file reads get the artifact deadlines", async () => {
  const options = await serverOptions(development, api);
  const server = { timeout: mock() };
  for (const [method, path, seconds] of [
    ["GET", "/api/artifacts/file-1?messageId=m&blockId=b", 0],
    ["GET", "/api/artifacts/file-1/preview", 0],
    ["HEAD", "/api/artifacts/file-1", 0],
    ["POST", "/api/internal/agent/artifact", 90],
  ] as const) {
    const request = new Request(`http://localhost${path}`, { method });
    await options.fetch(request, server);
    expect(server.timeout).toHaveBeenCalledWith(request, seconds);
  }
  for (const [method, path] of [
    ["GET", "/api/internal/agent/artifact"],
    ["POST", "/api/internal/agent/notification"],
    ["POST", "/api/artifacts/file-1"],
    ["GET", "/api/artifacts/file-1/other"],
  ]) {
    await options.fetch(new Request(`http://localhost${path}`, { method }), server);
  }
  expect(server.timeout).toHaveBeenCalledTimes(4);
});

test("offline auth requires explicit local development or test", async () => {
  for (const env of [
    { ...development, NODE_ENV: "production" },
    { ...development, COBO_ORIGIN: "https://example.org" },
    { COBO_AUTH_MODE: "dev" },
  ]) {
    await expect(serverOptions(env, api)).rejects.toThrow("COBO_AUTH_MODE");
  }
  await expect(serverOptions({ PORT: "65536" }, api)).rejects.toThrow("PORT");
});

test("the built app serves only the three site icons from the client root", async () => {
  const clientDir = mkdtempSync(join(tmpdir(), "cobo-icons-"));
  try {
    mkdirSync(join(clientDir, "assets"));
    const icons = [
      ["/favicon.ico", "image/x-icon"],
      ["/favicon.svg", "image/svg+xml"],
      ["/apple-touch-icon.png", "image/png"],
    ] as const;
    for (const [path] of icons) await Bun.write(join(clientDir, path), path);
    await Bun.write(join(clientDir, "other.svg"), "private");
    const options = await serverOptions({ NODE_ENV: "test" }, api, async () => ({
      ssr: { fetch: () => new Response("rendered") },
      clientDir,
    }));
    using server = Bun.serve({ ...options, port: 0 });
    const get = (path: string, method = "GET") => fetch(new URL(path, server.url), { method });
    for (const [path, type] of icons) {
      for (const method of ["GET", "HEAD"]) {
        const response = await get(`${path}?v=1`, method);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe(type);
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
        expect(await response.text()).toBe(method === "HEAD" ? "" : path);
      }
      const post = await get(path, "POST");
      expect(post.status).toBe(405);
      expect(post.headers.get("allow")).toBe("GET, HEAD");
    }
    for (const path of ["/other.svg", "/favicon.svg/", "/nested/favicon.ico"]) {
      expect(await (await get(path)).text()).toBe("rendered");
    }
  } finally {
    rmSync(clientDir, { recursive: true });
  }
});

test("the built app serves API, client assets and sanitized SSR from one listener", async () => {
  const clientDir = mkdtempSync(join(tmpdir(), "cobo-assets-"));
  try {
    const dir = join(clientDir, "assets");
    mkdirSync(dir);
    await Bun.write(join(dir, "main-1x2Y3z4_.js"), "export {}");
    await Bun.write(join(dir, "style.css"), "body {}");
    await Bun.write(join(dir, "main.js.map"), "private");
    symlinkSync("main.js.map", join(dir, "link.js"));
    symlinkSync("assets/main.js.map", join(clientDir, "favicon.svg"));
    const ssr = {
      fetch(request: Request) {
        const path = new URL(request.url).pathname;
        if (path === "/error") throw new Error("private");
        if (path === "/failure") return new Response("private", { status: 500 });
        return new Response("rendered");
      },
    };
    const options = await serverOptions({ NODE_ENV: "test", PORT: "4173" }, api, async () => ({
      ssr,
      clientDir,
    }));
    expect(options.port).toBe(4173);
    expect(options.hostname).toBe("127.0.0.1");
    using server = Bun.serve({ ...options, port: 0 });
    const get = (path: string, method = "GET") => fetch(new URL(path, server.url), { method });
    expect(await (await get("/api")).text()).toBe("/api");
    expect(await (await get("/api/workbench")).text()).toBe("/api/workbench");
    expect(await (await get("/w/user/project/demo")).text()).toBe("/w/user/project/demo");
    expect((await get("/favicon.ico")).status).toBe(404);
    expect((await get("/favicon.svg")).status).toBe(404);
    const page = await get("/apiary");
    expect(await page.text()).toBe("rendered");
    expect(page.headers.get("cache-control")).toBe("no-store");
    const script = await get("/assets/main-1x2Y3z4_.js?v=1");
    expect(await script.text()).toBe("export {}");
    expect(script.headers.get("content-type")).toContain("javascript");
    expect(script.headers.get("cache-control")).toContain("immutable");
    const style = await get("/assets/style.css", "HEAD");
    expect(style.headers.get("content-type")).toContain("text/css");
    expect(style.headers.get("cache-control")).toBe("no-cache");
    expect(await style.text()).toBe("");
    expect((await get("/assets/style.css", "POST")).status).toBe(405);
    for (const file of ["missing.js", "main.js.map", "link.js", "..%2Fserver%2Fserver.js"]) {
      expect((await get(`/assets/${file}`)).status).toBe(404);
    }
    for (const path of ["/error", "/failure"]) {
      const response = await get(path);
      expect(response.status).toBe(500);
      expect(await response.text()).toBe("Internal Server Error");
    }
  } finally {
    rmSync(clientDir, { recursive: true });
  }
});
