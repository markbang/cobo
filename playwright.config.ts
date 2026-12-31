import { defineConfig } from "@playwright/test";

const port = "4173";
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: "./e2e",
  forbidOnly: !!process.env.CI,
  workers: 1,
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
  use: { baseURL, screenshot: "on", trace: "retain-on-failure" },
  webServer: {
    command: "bun packages/server/src/server.ts",
    url: baseURL,
    env: {
      NODE_ENV: "test",
      COBO_AUTH_MODE: "dev",
      COBO_DB_PATH: ":memory:",
      COBO_ORIGIN: baseURL,
      PORT: port,
    },
  },
});
