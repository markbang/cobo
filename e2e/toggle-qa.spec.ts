import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { expect, test, type Page, type Route } from "@playwright/test";
import type { WorkbenchSnapshot } from "../packages/protocol/src";

// Each test gets its own demo user, event stream and in-memory SQLite database.
test.use({
  baseURL: async ({ baseURL }, use) => {
    const local = new URL(baseURL!);
    const socket = createServer().listen(0, local.hostname);
    await once(socket, "listening");
    const address = socket.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    socket.close();
    await once(socket, "close");
    local.port = String(address.port);
    const { origin } = local;
    const server = spawn("bun", ["packages/server/src/server.ts"], {
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: "test",
        COBO_AUTH_MODE: "dev",
        COBO_DB_PATH: ":memory:",
        PORT: local.port,
        COBO_ORIGIN: origin,
      },
    });
    try {
      const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
      expect((await lines.next()).value).toBe(`Cobo listening on ${origin}/`);
      await use(origin);
    } finally {
      server.kill();
    }
  },
});

test.beforeEach(async ({ page }) => {
  await expect(await page.request.get("/api/auth/login")).toBeOK();
});

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const title = "Check weekly progress";

async function intercept(page: Page, path: string) {
  const gate = Promise.withResolvers<Route>();
  await page.route(path, gate.resolve, { times: 1 });
  return gate;
}

async function hold(page: Page, path: string, action: () => Promise<unknown>) {
  const gate = await intercept(page, path);
  await action();
  return gate.promise;
}

async function widths(page: Page) {
  await expect(page.getByRole("dialog")).toBeVisible();
  for (const width of [320, 390, 840, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    expect(
      await page
        .locator("html, dialog[open], dialog[open] .drawer-content, dialog[open] article")
        .evaluateAll((nodes) => nodes.every((node) => node.scrollWidth === node.clientWidth)),
      `overflow at ${width}`,
    ).toBe(true);
  }
}

async function seedLoop(page: Page) {
  const response = await page.request.post("/api/loops", {
    data: { title, trigger: { kind: "schedule", cron: "0 9 * * *", timezone: "Asia/Shanghai" } },
  });
  await expect(response).toBeOK();
  const state: WorkbenchSnapshot = await response.json();
  return state.loops[0].id;
}

for (const [key, first, last] of [
  ["theme", "dark", "light"],
  ["locale", "en", "zh-CN"],
  ["notifications", false, true],
  ["enabled", false, true],
] as const) {
  test(`${key}: the latest intent survives a stale acknowledgement, a failed change rolls back`, async ({
    page,
  }) => {
    const loop = key === "enabled";
    await page.emulateMedia({ colorScheme: key === "locale" || loop ? "dark" : "light" });
    const path = loop ? `/api/loops/${await seedLoop(page)}` : "/api/preferences";
    await Promise.all([page.waitForResponse("/api/events"), page.goto("/")]);
    await button(page, loop ? "盯办" : "设置").click();
    const panel = page.getByRole("dialog");
    const toggle = panel.getByRole("switch");
    const select = panel.getByRole("combobox", {
      name: key === "theme" ? /外观|Theme/ : /语言|Language/,
    });
    const change = (value: string | boolean) =>
      typeof value === "boolean" ? toggle.click() : select.selectOption(value);
    async function visible(value: string | boolean) {
      if (typeof value === "boolean") {
        await expect(toggle).toBeChecked({ checked: value });
        await expect(toggle).toBeEnabled();
      } else {
        await expect(select).toHaveValue(value);
        await expect(select).toBeEnabled();
        if (key === "theme") await expect(page.locator("html")).toHaveCSS("color-scheme", value);
        else {
          await expect(page.locator("html")).toHaveAttribute("lang", value);
          await expect(panel).toHaveAccessibleName(value === "en" ? "Settings" : "设置");
        }
      }
    }
    const pending = await hold(page, path, () => change(first));
    await visible(first);
    await widths(page);
    if (key === "locale") {
      await page.emulateMedia({ colorScheme: "light" });
      await widths(page);
    }
    const queued = await intercept(page, path);
    const target =
      key === "theme"
        ? page.locator('meta[name="color-scheme"]')
        : key === "locale"
          ? page.locator("html")
          : toggle;
    const transitions = await target.evaluateHandle(
      (el, attribute) => {
        const seen = [el.getAttribute(attribute)];
        function sample(value: string | null) {
          if (seen.at(-1) !== value) seen.push(value);
        }
        function capture(records: MutationRecord[]) {
          for (const entry of records) sample(entry.oldValue);
          sample(el.getAttribute(attribute));
        }
        const observer = new MutationObserver(capture);
        observer.observe(el, { attributeFilter: [attribute], attributeOldValue: true });
        return { el, observer, capture, seen };
      },
      key === "theme" ? "content" : key === "locale" ? "lang" : "aria-checked",
    );
    await change(last);
    await visible(last);
    const expected = [String(first), String(last)];
    expect(await transitions.evaluate(({ seen }) => seen)).toEqual(expected);
    await pending.continue();
    expect((await pending.request().response())?.ok()).toBe(true);
    const next = await queued.promise;
    expect(next.request().postDataJSON()).toMatchObject({ [key]: last });
    await visible(last);
    const [saved] = await Promise.all([page.waitForResponse(path), next.continue()]);
    expect(saved.ok()).toBe(true);
    const snapshot: WorkbenchSnapshot = await saved.json();
    expect(loop ? snapshot.loops[0] : snapshot.viewer.preferences).toMatchObject({ [key]: last });
    await widths(page);
    await visible(last);
    expect(
      await transitions.evaluate(({ el, observer, capture, seen }) => {
        capture(observer.takeRecords());
        observer.disconnect();
        return { connected: el.isConnected, seen };
      }),
    ).toEqual({ connected: true, seen: expected });

    const failed = await hold(page, path, () => change(first));
    await visible(first);
    await failed.abort();
    await expect(panel.getByRole("alert")).toBeVisible();
    await visible(last);
    await widths(page);
  });
}

test("mark read is immediate, rolls back on network failure and can be retried", async ({
  page,
}) => {
  await page.goto("/");
  await button(page, "动态 1").click();
  const notice = page
    .getByRole("dialog")
    .getByRole("article")
    .filter({ hasText: "晨报偏好已保存" });
  const mark = notice.getByRole("button", { name: "标为已读" });
  const path = "**/api/notifications/*/read";
  const pending = await hold(page, path, () => mark.click());
  await expect(mark).toHaveCount(0);
  await expect(notice).toContainText("已读");
  await widths(page);
  await pending.abort();
  await expect(notice.getByRole("alert")).toBeVisible();
  await expect(mark).toBeEnabled();
  await widths(page);
  const [saved] = await Promise.all([page.waitForResponse(path), mark.click()]);
  expect((await saved.json()).notifications[0].readAt).toEqual(expect.any(Number));
  await expect(mark).toHaveCount(0);
  await button(page, "关闭").click();
  await expect(button(page, "动态")).toBeVisible();
});

for (const create of [true, false]) {
  test(`${create ? "create" : "run"} loop: pending feedback and one effect after a lost receipt`, async ({
    page,
  }) => {
    const path = create ? "/api/loops" : `/api/loops/${await seedLoop(page)}/run`;
    // Keep a persistent matcher: expiring the last one-shot route resumes in-flight requests.
    const release = Promise.withResolvers<void>();
    await page.route("/api/events", async (route) => {
      await release.promise;
      await route.continue();
    });
    const [events] = await Promise.all([page.waitForRequest("/api/events"), page.goto("/")]);
    await button(page, "盯办").click();
    const loop = page.getByRole("article", { name: title });
    const form = page.getByRole("form", { name: "新建盯办" });
    const input = page.getByLabel("盯办事项");
    if (create) {
      await button(page, "新建盯办").click();
      await input.fill(title);
    }
    const scope = create ? form : loop;
    const submit = button(page, create ? "创建" : `立即试跑 ${title}`);
    const first = await hold(page, path, () => submit.click());
    await expect
      .soft(scope.getByText(create ? /创建中|正在创建/ : /试跑中|正在试跑|运行中/))
      .toBeVisible();
    await widths(page);
    const response = await first.fetch();
    await expect(response).toBeOK();
    const accepted: WorkbenchSnapshot = await response.json();
    await first.abort();
    await expect(scope.getByRole("alert")).toBeVisible();
    if (create) {
      await expect(input).toHaveValue(title);
      await expect(loop).toHaveCount(0);
    } else await expect(loop.getByRole("status")).toHaveText("尚未触发");
    await widths(page);
    const [retry] = await Promise.all([page.waitForResponse(path), submit.click()]);
    expect(retry.ok()).toBe(true);
    const key = first.request().headers()["idempotency-key"];
    expect.soft(key).toBeTruthy();
    for (const request of [first.request(), retry.request()]) {
      expect.soft(request.headers()["x-cobo-viewer"]).toBe(accepted.viewer.id);
    }
    expect(retry.request().headers()["idempotency-key"]).toBe(key);
    expect(retry.request().postData()).toEqual(first.request().postData());
    const result: WorkbenchSnapshot = await retry.json();
    const persisted: WorkbenchSnapshot = await (await page.request.get("/api/workbench")).json();
    expect(persisted.loops).toEqual(accepted.loops);
    expect(persisted.notifications).toEqual(accepted.notifications);
    expect(result.loops).toEqual(persisted.loops);
    expect(result.loops).toMatchObject([
      { title, lastRun: create ? null : { status: "completed" } },
    ]);
    await expect(loop.getByRole("status")).toContainText(create ? "尚未触发" : "已完成");
    await expect(page.getByRole("dialog").getByRole("alert")).toHaveCount(0);
    expect(events.existingResponse()).toBeNull();
    release.resolve();
    const stream = await events.response();
    expect(stream?.status()).toBe(200);
    expect(stream?.headers()["content-type"]).toContain("text/event-stream");
  });
}
