import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { BotId } from "@cobo/protocol";

type Environment = Record<string, string | undefined>;
type App = { fetch(request: Request): Response | Promise<Response> };

function internalError() {
  return new Response("Internal Server Error", {
    status: 500,
    headers: { "Cache-Control": "no-store" },
  });
}

async function loadBuild() {
  const dist = join(import.meta.dir, "../../../apps/web/dist");
  const entry = join(dist, "server/server.js");
  if (!(await Bun.file(entry).exists()))
    throw new Error("Missing web build. Run `bun run build` first.");
  const { default: ssr }: { default: App } = await import(entry);
  if (typeof ssr?.fetch !== "function") throw new Error("Invalid TanStack Start server entry");
  return { ssr, clientDir: join(dist, "client") };
}

const iconTypes = new Map([
  ["/favicon.ico", "image/x-icon"],
  ["/favicon.svg", "image/svg+xml"],
  ["/apple-touch-icon.png", "image/png"],
]);

function webHandler({ ssr, clientDir }: { ssr: App; clientDir: string }) {
  const assets = new Map<string, Bun.BunFile>();
  for (const path of iconTypes.keys()) {
    const file = join(clientDir, path);
    if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) assets.set(path, Bun.file(file));
  }
  const dir = join(clientDir, "assets");
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    if (
      !file.isFile() ||
      !/^[\w-][\w.-]*\.(js|css|woff2?|svg|png|jpe?g|webp|avif)$/.test(file.name)
    )
      continue;
    assets.set(`/assets/${file.name}`, Bun.file(join(dir, file.name)));
  }

  return async (request: Request, path: string) => {
    const iconType = iconTypes.get(path);
    if (iconType || path === "/assets" || path.startsWith("/assets/")) {
      const file = assets.get(path);
      if (!file) return new Response(null, { status: 404 });
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
      }
      return new Response(file, {
        headers: {
          "Content-Type": iconType ?? file.type,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": iconType
            ? "public, max-age=3600"
            : /-[\w-]{8}\.[\w]+$/.test(path)
              ? "public, max-age=31536000, immutable"
              : "no-cache",
        },
      });
    }

    const response = await ssr.fetch(request);
    if (response.status >= 500) {
      void response.body?.cancel().catch(() => {});
      return internalError();
    }
    response.headers.set("Cache-Control", "no-store");
    return response;
  };
}

function isContextReset(path: string) {
  const match = /^\/api\/bots\/([^/]+)\/reset-context$/.exec(path);
  return match !== null && BotId.safeParse(match[1]).success;
}

export async function serverOptions(
  env: Environment,
  createApi: (env: Environment) => App,
  loadWeb = loadBuild,
) {
  const dev = env.NODE_ENV === "development";
  const local = dev || env.NODE_ENV === "test";
  const port = dev ? 3000 : Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be 1–65535");
  if (env.COBO_AUTH_MODE === "dev") {
    const origin = env.COBO_ORIGIN ?? `http://127.0.0.1:${dev ? 5173 : port}`;
    if (!local || !["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname)) {
      throw new Error(
        "COBO_AUTH_MODE=dev requires local development or test and a loopback COBO_ORIGIN",
      );
    }
    env = { ...env, COBO_ORIGIN: origin };
  }

  const api = createApi(env);
  const web = dev ? null : webHandler(await loadWeb());
  return {
    hostname: local ? "127.0.0.1" : "0.0.0.0",
    port,
    development: false,
    error: internalError,
    fetch(request: Request, server: Pick<Bun.Server<undefined>, "timeout">) {
      const path = new URL(request.url).pathname;
      if (path === "/w" || path.startsWith("/w/") || /^\/api\/works\/[^/]+\/content$/.test(path)) {
        if (request.method === "GET" || request.method === "HEAD") server.timeout(request, 60);
        return api.fetch(request);
      }
      if (path === "/api" || path.startsWith("/api/")) {
        if (request.method === "GET" && path === "/api/events") server.timeout(request, 0);
        if (request.method === "GET" && path === "/api/workbench") server.timeout(request, 180);
        if (
          request.method === "POST" &&
          env.COBO_INTEGRATION === "agent" &&
          (path === "/api/messages" ||
            path === "/api/interactions" ||
            isContextReset(path) ||
            /^\/api\/messages\/[\w-]+\/recheck$/.test(path))
        )
          server.timeout(request, 180);
        if (
          request.method === "POST" &&
          (path === "/api/internal/agent/artifact" || path === "/api/internal/cli/work")
        )
          server.timeout(request, 90);
        if (
          (request.method === "GET" || request.method === "HEAD") &&
          /^\/api\/artifacts\/[\w-]+(?:\/preview)?$/.test(path)
        ) {
          // Bun clamps nonzero timeouts to 255s. The artifact stream owns a 300s deadline.
          server.timeout(request, 0);
        }
        return api.fetch(request);
      }
      return web ? web(request, path) : new Response(null, { status: 404 });
    },
  };
}

if (import.meta.main) {
  const { createApi } = await import("./index");
  const server = Bun.serve(await serverOptions(process.env, createApi));
  console.log(`Cobo listening on ${server.url}`);
}
