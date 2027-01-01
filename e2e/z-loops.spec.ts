import { createHmac, randomUUID } from "node:crypto";
import type { WebhookConfig, WorkbenchSnapshot } from "../packages/protocol/src";
import { expect, type Page } from "@playwright/test";
import { test } from "./demo-locale";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function login(page: Page) {
  const [events] = await Promise.all([
    page.waitForResponse("/api/events"),
    page.goto("/api/auth/login"),
  ]);
  expect(events.headers()["content-type"]).toContain("text/event-stream");
  await expect(page.getByRole("navigation", { name: /^(工作台|Workbench)$/ })).toBeVisible();
}

async function language(page: Page, locale: "zh-CN" | "en") {
  if ((await page.locator("html").getAttribute("lang")) === locale) return;
  if (page.viewportSize()!.width < 840)
    await page.getByRole("button", { name: /^(切换成员|Switch teammate)/ }).click();
  await page.getByRole("button", { name: /^(设置|Settings)$/ }).click();
  await page.getByRole("combobox", { name: /^(语言|Language)$/ }).selectOption(locale);
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  await button(page, locale === "en" ? "Close" : "关闭").click();
}

async function deliver({ endpoint, secret }: WebhookConfig, eventId: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ eventId, text: "更新" }, null, 2);
  const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  const response = await fetch(endpoint, {
    method: "POST",
    credentials: "omit",
    redirect: "error",
    body,
    headers: {
      "Content-Type": "application/json",
      "X-Cobo-Timestamp": timestamp,
      "X-Cobo-Signature": `sha256=${signature}`,
    },
  });
  return response.status;
}

test.use({ trace: "off", screenshot: "off", video: "off" });

test("signed delivery streams once, with one quiet update across runs", async ({
  page,
  baseURL,
}) => {
  await login(page);
  await language(page, "zh-CN");
  const title = `跟进订单 ${randomUUID().slice(0, 8)}`;
  const loop = page.getByRole("article", { name: title });
  let configs = 0;
  let refreshes = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/webhook")) configs++;
    if (request.isNavigationRequest() || request.url().endsWith("/api/workbench")) refreshes++;
  });
  await button(page, "盯办").click();
  await button(page, "新建盯办").click();
  await page.getByLabel("盯办事项").fill(title);
  await page.getByLabel("触发方式").selectOption({ label: "外部 Webhook" });
  await expect(page.getByRole("form", { name: "新建盯办" })).not.toContainText("创建后可获取");
  await button(page, "创建").click();
  await expect(loop).toContainText("尚未触发");
  expect(configs).toBe(0);
  const [response] = await Promise.all([
    page.waitForResponse("**/api/loops/*/webhook"),
    button(page, `获取地址和密钥 ${title}`).click(),
  ]);
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toContain("no-store");
  const config: WebhookConfig = await response.json();
  const endpoint = new URL(config.endpoint);
  expect(endpoint.origin === baseURL && !endpoint.search && !endpoint.hash).toBe(true);
  await expect(loop.getByText("••••••••••••")).toBeVisible();
  await expect(loop.getByRole("alert")).toHaveText("不要发送密钥。");
  await expect(loop).not.toContainText(/如何签名|X-Cobo-Timestamp/);
  expect((await loop.innerText()).includes(config.secret)).toBe(false);
  expect((await loop.innerText()).includes(config.endpoint)).toBe(true);
  await button(page, `收起接入信息 ${title}`).click();
  await expect(loop.getByText("••••••••••••")).toHaveCount(0);
  await button(page, `获取地址和密钥 ${title}`).click();
  await expect(loop.getByText("••••••••••••")).toBeVisible();
  await button(page, "关闭").click();
  await button(page, "盯办").click();
  await expect(button(page, `获取地址和密钥 ${title}`)).toHaveAttribute("aria-expanded", "false");
  await expect(loop.getByText("••••••••••••")).toHaveCount(0);
  expect(configs).toBe(2);

  const eventId = randomUUID();
  const zh = `${title}：已检查，没有待处理事项。`;
  expect(await deliver(config, eventId)).toBe(202);
  await expect(loop.getByRole("status")).toContainText("已完成");
  await expect(loop.getByText(zh)).toBeVisible();
  expect(refreshes).toBe(0);
  const projection = async () => {
    const snapshot: WorkbenchSnapshot = await (await page.request.get("/api/workbench")).json();
    return {
      triggeredAt: snapshot.loops.find((item) => item.title === title)?.lastTriggeredAt,
      notices: snapshot.notifications.filter((item) => item.title.startsWith(title)),
    };
  };
  const first = await projection();
  expect(first.triggeredAt).toEqual(expect.any(Number));
  await expect(loop.locator("time")).toHaveAttribute(
    "datetime",
    new Date(first.triggeredAt!).toISOString(),
  );
  expect(first.notices).toMatchObject([{ title: zh, delivery: "silent", readAt: null }]);
  expect(await deliver(config, eventId)).toBe(202);
  expect(await projection()).toEqual(first);
  await loop.getByRole("switch", { name: `暂停 ${title}` }).click();
  await expect(loop).toContainText("已暂停");
  await expect(button(page, `立即试跑 ${title}`)).toBeDisabled();
  expect(await deliver(config, randomUUID())).toBe(409);
  await loop.getByRole("switch", { name: `启用 ${title}` }).click();
  await expect(loop.getByRole("switch")).toBeChecked();
  await button(page, "关闭").click();

  // Change the result, not just the event ID, so this exercises unread folding.
  await language(page, "en");
  await button(page, "Loops").click();
  await button(page, `Run now ${title}`).click();
  const en = `${title}: Checked, nothing needs attention.`;
  await expect(loop.getByText(en)).toBeVisible();
  await expect(loop.getByRole("status")).toContainText("Completed");
  await button(page, "Close").click();
  await expect(page.getByText(en, { exact: true }).filter({ visible: true })).toHaveCount(0);
  await page.getByRole("button", { name: /^(Inbox|Decisions)/ }).click();
  const notices = page.getByRole("dialog").getByRole("article").filter({ hasText: title });
  await expect(notices).toHaveCount(1);
  await expect(notices).toContainText(en);
  await expect(notices).toContainText("Quiet");
  await button(page, "Close").click();
  await language(page, "zh-CN");
});

test.describe("scheduled loop", () => {
  test.use({
    timezoneId: "Asia/Shanghai",
    viewport: { width: 1440, height: 900 },
    colorScheme: "light",
  });

  test("schedule, actions and latest run survive reload and language changes", async ({ page }) => {
    await login(page);
    await language(page, "zh-CN");
    await button(page, "盯办").click();
    await button(page, "新建盯办").click();
    const title = "汇总本周进展";
    const input = page.getByLabel("盯办事项");
    await expect(input).not.toHaveAttribute("placeholder", /例如/);
    await expect(button(page, "创建")).toBeDisabled();
    await input.fill(title);
    await page.getByLabel("重复").selectOption({ label: "每周五" });
    await page.getByLabel("时间", { exact: true }).fill("07:35");
    await button(page, "创建").click();
    const loop = page.getByRole("article", { name: title, exact: true });
    const status = loop.getByRole("status");
    await expect(status).toHaveText("尚未触发");
    const summary = `${title}：已检查，没有待处理事项。`;
    const run = loop.getByRole("button", { name: /^(立即试跑|Run now) / });
    await run.click();
    await expect(status.getByText("已完成")).toBeVisible();
    await expect(status.getByText(summary)).toBeVisible();
    const time = await status.locator("time").getAttribute("datetime");
    expect(time).toBeTruthy();
    for (const locale of ["zh-CN", "en"] as const) {
      const zh = locale === "zh-CN";
      if (!zh) {
        await button(page, "关闭").click();
        await language(page, locale);
        await page.reload();
        await button(page, "Loops").click();
      }
      const caption = loop.locator(".caption");
      await expect(caption.getByRole("heading")).toHaveText(title);
      await expect(caption.locator("p")).toHaveText(
        `${zh ? "每周五" : "Fridays"} 07:35 · Asia/Shanghai`,
      );
      await expect(status.locator("time")).toHaveAttribute("datetime", time!);
      await expect(status.getByText(zh ? "已完成" : "Completed")).toBeVisible();
      await expect(status.getByText(summary)).toBeVisible();
      await expect(
        loop.getByRole("switch", { name: `${zh ? "暂停" : "Pause"} ${title}` }),
      ).toBeChecked();
      await expect(run).toBeEnabled();
      for (const width of [1440, 840, 390, 320]) {
        const phone = width < 840;
        await page.setViewportSize({ width, height: phone ? 844 : 900 });
        await page.emulateMedia({ colorScheme: phone === zh ? "dark" : "light" });
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await expect(loop).toBeInViewport({ ratio: 1 });
        const badge = await caption.locator("svg").boundingBox();
        const label = await caption.locator("p").boundingBox();
        expect(badge!.width).toBeGreaterThanOrEqual(32);
        expect(badge!.x + badge!.width).toBeLessThan(label!.x);
        expect(label!.y).toBeLessThan(badge!.y + badge!.height);
        expect(
          await run.evaluate(
            (el) => parseFloat(getComputedStyle(el).borderRadius) >= el.clientHeight / 2,
          ),
        ).toBe(true);
        expect(
          await page
            .locator("html, dialog[open], dialog[open] .drawer-content, dialog[open] .loop")
            .evaluateAll((nodes) => nodes.every((el) => el.scrollWidth === el.clientWidth)),
        ).toBe(true);
        expect(
          await caption
            .locator("p")
            .evaluate(
              (el) => el.clientHeight <= Math.ceil(parseFloat(getComputedStyle(el).lineHeight)),
            ),
        ).toBe(true);
        if (width === 1440 || width === 390) {
          await page.screenshot({
            path: test.info().outputPath(`${phone ? "phone" : "desktop"}-loop-${locale}.png`),
            animations: "disabled",
          });
        }
      }
    }
    await button(page, "Close").click();
    await language(page, "zh-CN");
  });
});

test.describe("file changes", () => {
  test.use({
    viewport: { width: 375, height: 810 },
    isMobile: true,
    hasTouch: true,
    colorScheme: "dark",
  });

  test("adding memory triggers only the matching watch", async ({ page }) => {
    await login(page);
    await language(page, "en");
    await button(page, "Loops").click();
    const suffix = randomUUID().slice(0, 8);
    const watch = (source: string) => page.getByRole("article", { name: `${source} ${suffix}` });
    for (const source of ["Deliverables", "Memory"]) {
      await button(page, "New loop").click();
      await page.getByLabel("What should I track?").fill(`${source} ${suffix}`);
      await page.getByRole("combobox", { name: "Trigger" }).selectOption({ label: "File change" });
      await page.getByLabel("Watch for changes to").selectOption({ label: source });
      await button(page, "Create").click();
      await expect(watch(source)).toContainText("Not triggered yet");
    }
    await button(page, "Close").click();
    await button(page, "Memory").click();
    await button(page, "Add memory").click();
    const note = `Prefer early meetings ${suffix}`;
    await page.getByRole("textbox", { name: "Add memory" }).fill(note);
    await button(page, "Save").click();
    await expect(page.getByText(note)).toBeVisible();
    await button(page, "Close").click();
    await button(page, "Loops").click();
    await expect(watch("Memory").getByRole("status")).toContainText("Completed");
    await expect(watch("Deliverables")).toContainText("Not triggered yet");
    expect(await page.getByRole("dialog").evaluate((el) => el.scrollWidth === el.clientWidth)).toBe(
      true,
    );
    await button(page, "Close").click();
    await language(page, "zh-CN");
  });
});
