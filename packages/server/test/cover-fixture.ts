import { createApi } from "../src";
import { serverOptions } from "../src/server";

// The demo's public and private works must not change the shared Playwright workbench.
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response(null, { status: 503 }),
});
const options = await serverOptions(
  {
    NODE_ENV: "test",
    COBO_AUTH_MODE: "dev",
    COBO_DB_PATH: ":memory:",
    COBO_ORIGIN: server.url.origin,
  },
  createApi,
);
server.reload({ fetch: options.fetch });
console.log(server.url.origin);
