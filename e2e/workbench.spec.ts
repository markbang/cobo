import { expect, type Page } from "@playwright/test";
import { test } from "./demo-locale";

const desktop = { width: 1440, height: 900 };
const phone = { width: 390, height: 844 };
const local = { locale: "zh-CN", timezoneId: "Asia/Shanghai", colorScheme: "light" } as const;
test.use({ ...local, viewport: desktop });

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function login(page: Page) {
  await page.goto("/");
  await page.getByRole("link", { name: "登录" }).click();
  await expect(page.getByRole("navigation", { name: "工作台" })).toBeVisible();
}

async function checkPage(page: Page) {
  expect(await page.pageErrors()).toEqual([]);
  await expect(page.getByRole("alert")).toHaveCount(0);
  const external = (await page.requests())
    .map((request) => new URL(request.url()).origin)
    .filter((origin) => origin !== test.info().project.use.baseURL);
  expect(external).toEqual([]);
}

test.afterEach(async ({ page }) => checkPage(page));

async function checkWidth(page: Page) {
  expect(
    await page.evaluate(() => [
      document.documentElement.scrollWidth,
      document.documentElement.clientWidth,
    ]),
  ).toEqual([page.viewportSize()!.width, page.viewportSize()!.width]);
  expect(
    await page
      .locator(
        "dialog[open], dialog[open] .drawer-content, .work-panel:visible, .work-panel:visible .drawer-content, .dock:visible",
      )
      .evaluateAll((nodes) => nodes.every((el) => el.scrollWidth === el.clientWidth)),
  ).toBe(true);
}

async function capture(page: Page, view: string) {
  await checkWidth(page);
  const device = page.viewportSize()!.width === phone.width ? "phone" : "desktop";
  await expect(page.getByRole("textbox", { name: "消息" })).toBeInViewport();
  await page.screenshot({
    path: test.info().outputPath(`${device}-${view}.png`),
    animations: "disabled",
  });
}

async function switchPanels(page: Page) {
  const draft = "只列今天的重点";
  const composer = page.getByRole("textbox", { name: "消息" });
  await composer.fill(draft);
  const dock = page.locator(".dock");
  const original = await dock.evaluateHandle((el) => el);
  const bounds = await dock.boundingBox();
  const titles = ["聊天", "动态", "交付物", "盯办", "记忆"];
  const labels = ["聊天", "待拍板 1", "交付物", "盯办", "记忆"];
  for (const index of [1, 2, 3, 4, 0]) {
    await dock.getByRole("button", { name: labels[index], exact: true }).tap();
    if (index) {
      const panel = page.getByRole("dialog", { name: titles[index], exact: true });
      await expect(panel).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole("dialog")).toHaveCount(1);
      await expect(panel).not.toHaveAttribute("aria-modal", "true");
      expect(
        await panel.evaluate((el) => el.contains(document.elementFromPoint(innerWidth / 2, 24))),
      ).toBe(true);
      await expect(panel.getByRole("button", { name: "关闭" })).toBeInViewport({ ratio: 1 });
      await expect(panel.getByRole("navigation")).toHaveCount(0);
      await expect(page.locator(".work-panel:focus-within, .dock:focus-within")).toHaveCount(1);
      if (index === 1) await expect(panel).toContainText("工作日几点看晨报？");
      if (index === 2) await expect(panel.locator(".empty")).toHaveText("暂无交付物");
      if (index === 3) await expect(panel.locator(".empty")).toHaveText("暂无盯办");
      if (index === 4) {
        await expect(panel.getByText("晨报先看日程，再看待办。")).toBeVisible();
        await panel.getByRole("radio", { name: /CoS/ }).check();
        await expect(panel.locator(".panel-notes:visible .empty")).toHaveText("暂无记忆");
      }
    } else {
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(composer).toHaveValue(draft);
      await expect(page.locator("main.conversation")).toBeInViewport({ ratio: 1 });
      await expect(button(page, "08:00")).toBeInViewport();
    }
    await expect(page.locator("dialog:modal")).toHaveCount(0);
    await expect(dock).toHaveCount(1);
    await expect(dock).toBeInViewport({ ratio: 1 });
    expect(await dock.evaluate((el, first) => el === first, original)).toBe(true);
    expect(await dock.boundingBox()).toEqual(bounds);
    await expect(dock.locator('[aria-current="page"]')).toHaveAccessibleName(labels[index]);
    const controls = dock.getByRole("button");
    await expect(controls).toHaveCount(5);
    for (const [i, label] of labels.entries())
      await expect(controls.nth(i)).toHaveAccessibleName(label);
    await expect(dock.locator(".badge")).toHaveText("1");
    await expect(dock.locator(".badge")).toBeInViewport({ ratio: 1 });
    await expect(dock).toHaveText("1");
    const active = await controls.nth(index).evaluate((el) => getComputedStyle(el).color);
    await expect(controls.nth((index + 1) % 5)).not.toHaveCSS("color", active);
    await checkWidth(page);
    await page.screenshot({ path: test.info().outputPath(`phone-dock-${index}.png`) });
  }
  await page.setViewportSize({ width: 320, height: 340 });
  const history = page.locator(".scroll");
  const first = history.getByRole("article", { name: "我", exact: true }).first();
  await first.scrollIntoViewIfNeeded();
  await expect(first).toBeInViewport({ ratio: 1 });
  const top = await history.evaluate((el) => el.scrollTop);
  expect(await history.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(top);
  await button(page, "记忆").tap();
  const memory = page.getByRole("dialog", { name: "记忆" });
  await expect(memory).toBeInViewport({ ratio: 1 });
  await expect(page.locator("dialog:modal")).toHaveCount(0);
  await expect(dock).toBeInViewport({ ratio: 1 });
  await expect(memory.getByRole("button", { name: "关闭" })).toBeInViewport({ ratio: 1 });
  await checkWidth(page);
  await page.keyboard.press("Escape");
  await expect(button(page, "记忆")).toBeFocused();
  await expect(composer).toHaveValue(draft);
  await expect(first).toBeInViewport({ ratio: 1 });
  expect(await history.evaluate((el) => el.scrollTop)).toBe(top);
  await page.setViewportSize(phone);
}

async function observeConversation(page: Page) {
  return page.evaluateHandle(() => {
    const states = new Set<string>();
    const leaks = new Set<string>();
    function inspect() {
      const text = document.body.innerText;
      if (/[<>{}]|interaction-json|"(?:version|component|fallback|kind|options)"/i.test(text))
        leaks.add(text);
    }
    const observer = new MutationObserver(inspect);
    observer.observe(document.body, { childList: true, characterData: true, subtree: true });
    function frame() {
      const text = document.querySelector("main")!.innerText;
      if (text.includes("工作日几点看晨报？")) states.add("card");
      else if (text.includes("工作日的晨报")) {
        states.add(text.includes("需要你拍板的事。") ? "complete" : "partial");
      }
      if (!states.has("card")) requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
    return { states, leaks };
  });
}

test("a weekday briefing streams to both screens and resolves once", async ({
  page,
  browser,
  baseURL,
}) => {
  const mobile = await browser.newPage({
    ...local,
    baseURL,
    viewport: phone,
    isMobile: true,
    hasTouch: true,
  });
  const sockets: string[] = [];
  for (const screen of [page, mobile]) {
    screen.on("websocket", (socket) => sockets.push(socket.url()));
    const [stream] = await Promise.all([screen.waitForResponse("/api/events"), login(screen)]);
    expect(stream.status()).toBe(200);
    expect(stream.headers()["content-type"]).toContain("text/event-stream");
    await expect(screen.getByRole("heading", { name: "幕僚长" })).toBeVisible();
    await expect(screen.locator(".welcome")).toHaveText("幕僚长");
    await expect(screen.getByRole("group", { name: "快捷提问" }).getByRole("button")).toHaveCount(
      3,
    );
    await expect(screen.getByRole("status")).toHaveText("随时待命");
    await expect(button(screen, "发送")).toBeDisabled();
    await capture(screen, "welcome");
  }

  const paper = await page
    .locator("html")
    .evaluate((root) => getComputedStyle(root).backgroundColor);
  const observers = await Promise.all([page, mobile].map(observeConversation));
  const message = "帮我安排一份工作日晨报。";
  await page.getByRole("textbox", { name: "消息" }).fill(message);
  await button(page, "发送").click();
  for (const screen of [page, mobile]) {
    const conversation = screen.getByRole("region", { name: "对话" });
    await expect(conversation.getByText(message, { exact: true })).toBeInViewport({ ratio: 1 });
    await expect(screen.getByRole("textbox", { name: "消息" })).toHaveValue("");
    await expect(screen.getByRole("status")).toHaveText("等你拍板");
    await expect(button(screen, "待拍板 1")).toBeVisible();
    await expect(screen.getByRole("group", { name: "快捷提问" })).toHaveCount(0);
    await expect(button(screen, "08:00")).toBeInViewport();
    await expect(button(screen, "09:00")).toBeInViewport();
    await capture(screen, "light");
  }
  for (const observer of observers) {
    expect(await observer.evaluate(({ states }) => [...states])).toEqual([
      "partial",
      "complete",
      "card",
    ]);
  }
  await switchPanels(mobile);
  await button(mobile, "切换成员，当前 CoS").tap();
  await button(mobile, "设置").tap();
  await mobile.getByRole("combobox", { name: "外观" }).selectOption("dark");
  await button(mobile, "关闭").click();
  for (const screen of [page, mobile]) {
    await expect(screen.locator("html")).toHaveCSS("color-scheme", "dark");
    await expect(screen.locator("html")).not.toHaveCSS("background-color", paper);
    await expect(button(screen, "08:00")).toBeInViewport();
    await capture(screen, "dark");
  }
  await button(mobile, "08:00").click();
  for (const screen of [page, mobile]) {
    await expect(screen.getByRole("status")).toHaveText("已完成");
    await expect(screen.getByText("工作日几点看晨报？ · 08:00")).toBeVisible();
    await expect(screen.getByText("选好了，工作日晨报时间是 08:00。")).toBeVisible();
    await expect(button(screen, "09:00")).toHaveCount(0);
    await expect(button(screen, "动态 1")).toBeVisible();
    await expect(button(screen, "待拍板 1")).toHaveCount(0);
  }
  for (const observer of observers)
    expect(await observer.evaluate(({ leaks }) => [...leaks])).toEqual([]);
  await checkPage(mobile);
  await mobile.close();
  await button(page, "设置").click();
  await page.getByRole("combobox", { name: "外观" }).selectOption("system");
  await expect(page.locator("html")).toHaveCSS("background-color", paper);
  expect(sockets).toEqual([]);
});

test("a silent update appears only in the inbox and can be marked read", async ({ page }) => {
  await login(page);
  await expect(page.getByText("晨报偏好已保存")).not.toBeVisible();
  const inbox = page
    .getByRole("navigation", { name: "工作台" })
    .getByRole("button", { name: /^(动态|待拍板)/ });
  await expect(inbox).toHaveAccessibleName(/^(动态 1|待拍板 [1-9]\d*)$/);
  await inbox.click();
  const notice = page
    .getByRole("dialog", { name: "动态" })
    .getByRole("article")
    .filter({ hasText: "晨报偏好已保存" });
  await expect(notice).toContainText("静默");
  const markRead = notice.getByRole("button", { name: "标为已读" });
  await markRead.click();
  await expect(markRead).toHaveCount(0);
  await expect(notice).toContainText("已读");
  await button(page, "关闭").click();
  await expect(inbox).toBeVisible();
  await expect(inbox).toHaveAccessibleName(/^(动态|待拍板 [1-9]\d*)$/);
});

test("memory edits and confirmed removal survive a refresh", async ({ page }) => {
  await login(page);
  await button(page, "记忆").click();
  const dialog = page.getByRole("dialog", { name: "记忆" });
  const preference = "晨报只列三个重点。";
  await button(page, "编辑").click();
  const draft = dialog.getByRole("textbox", { name: "编辑记忆" });
  await expect(draft).toHaveValue("晨报先看日程，再看待办。");
  await draft.fill(preference);
  await button(page, "保存").click();
  await expect(dialog.getByText(preference)).toBeVisible();
  await page.reload();
  await button(page, "记忆").click();
  await expect(dialog.getByText(preference)).toBeVisible();
  await button(page, "忘记").click();
  await button(page, "确认忘记").click();
  await expect(dialog.getByRole("article")).toHaveCount(0);
  await page.reload();
  await button(page, "记忆").click();
  await expect(dialog.getByRole("radio", { name: "共享" })).toBeChecked();
  await expect(dialog.locator(".panel-notes:visible .empty")).toHaveText("暂无记忆");
  await expect(dialog.getByText(/告诉 Cobo 你的习惯/)).toHaveCount(0);
});

test("a weekday loop can be paused and resumed", async ({ page }) => {
  await login(page);
  await button(page, "盯办").click();
  await button(page, "新建盯办").click();
  const title = "整理工作日要事";
  await page.getByRole("textbox", { name: "盯办事项" }).fill(title);
  await page.getByRole("combobox", { name: "重复" }).selectOption({ label: "周一至周五" });
  await page.getByLabel("时间", { exact: true }).fill("08:30");
  await button(page, "创建").click();
  const loop = page.getByRole("article").filter({ hasText: title });
  await expect(loop).toContainText("周一至周五 08:30 · Asia/Shanghai");
  const pause = loop.getByRole("switch", { name: `暂停 ${title}` });
  const resume = loop.getByRole("switch", { name: `启用 ${title}` });
  await expect(pause).toBeChecked();
  await pause.click();
  await expect(resume).not.toBeChecked();
  await resume.click();
  await expect(pause).toBeChecked();
});

test("language follows the viewer across a reload", async ({ page }) => {
  await page.setViewportSize(phone);
  await login(page);
  await button(page, "切换成员，当前 CoS").click();
  await button(page, "设置").click();
  await page.getByRole("combobox", { name: "语言" }).selectOption("en");
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("navigation", { name: "Workbench" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByRole("textbox", { name: "Message" })).toBeInViewport();
  await checkWidth(page);
  await button(page, "Switch teammate, current: CoS").click();
  await button(page, "Settings").click();
  await page.getByRole("combobox", { name: "Language" }).selectOption("zh-CN");
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await button(page, "退出登录").click();
  await expect(page.getByRole("link", { name: "登录" })).toBeVisible();
});
