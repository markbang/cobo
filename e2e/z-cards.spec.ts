import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./demo-locale";
import { agentTest } from "./parity";

const local = { locale: "zh-CN", timezoneId: "Asia/Shanghai" };
test.use({ ...local, viewport: { width: 1440, height: 900 }, colorScheme: "light" });

async function login(page: Page) {
  await page.goto("/");
  const [stream] = await Promise.all([
    page.waitForResponse("/api/events"),
    page.getByRole("link", { name: "登录" }).click(),
  ]);
  expect(stream.headers()["content-type"]).toContain("text/event-stream");
  return page.evaluateHandle(() => {
    const leaks = new Set<string>();
    new MutationObserver(() => {
      const text = document.body.innerText;
      // Prior demo deliveries now render the agenda JSON directly in the conversation.
      let outsidePreview = text;
      const agenda = /^\[\s*(?:\{\s*"time": "\d\d:\d\d",\s*"task": "[^"{}]+"\s*\},?\s*)+\]$/;
      for (const code of document.querySelectorAll<HTMLElement>(".artifact-excerpt pre code")) {
        if (agenda.test(code.innerText))
          outsidePreview = outsidePreview.replace(code.innerText, "");
      }
      if (
        /interaction-json|"(?:component|fallback|kind|optionId)"/i.test(text) ||
        /[{}]/.test(outsidePreview)
      )
        leaks.add(text);
    }).observe(document.body, { childList: true, characterData: true, subtree: true });
    return leaks;
  });
}

async function send(page: Page, text: string) {
  await page.getByRole("textbox", { name: /^(消息|Message)$/ }).fill(text);
  await page.getByRole("button", { name: /^(发送|Send)$/ }).click();
}

async function checkCard(card: Locator, title: string, status?: string) {
  const caption = card.locator(".caption");
  await expect(caption.getByRole("heading")).toHaveText(title);
  await expect(caption.locator("p")).toHaveText(status ? [status] : []);
  await expect(card).toBeInViewport({ ratio: 1 });
  const icon = await caption.locator("svg").boundingBox();
  const heading = await caption.getByRole("heading").boundingBox();
  expect(icon!.width).toBeGreaterThanOrEqual(32);
  expect(icon!.x + icon!.width).toBeLessThan(heading!.x);
  expect(heading!.y).toBeLessThan(icon!.y + icon!.height);
  await expect(card).not.toContainText(/可多选|Choose one or more/);
  expect(await card.evaluate((el) => el.scrollWidth === el.clientWidth)).toBe(true);
  if (!(await card.locator(".plans").count())) {
    const actions = card.locator(".actions > button");
    await expect(actions.first()).toBeVisible();
    expect(
      await actions.evaluateAll((buttons) =>
        buttons.every((el) => parseFloat(getComputedStyle(el).borderRadius) >= el.clientHeight / 2),
      ),
    ).toBe(true);
  }
}

async function capture(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    page.viewportSize()!.width,
  );
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
}

test("compare, select multiple sections and edit a briefing across conversation and inbox", async ({
  page,
  browser,
  baseURL,
}) => {
  const phone = await browser.newPage({
    ...local,
    baseURL,
    viewport: { width: 390, height: 844 },
    colorScheme: "dark",
    hasTouch: true,
    isMobile: true,
  });
  const screens = [page, phone];
  const observers = await Promise.all(screens.map(login));
  await send(page, "方案对比");
  for (const screen of screens) {
    const plans = screen.getByRole("main");
    await checkCard(plans.locator(".decision"), "晨报方案", "待拍板");
    await expect(
      plans.getByRole("button", { name: /快速浏览.*一分钟读完.*只列重点/ }),
    ).toBeInViewport();
    await expect(
      plans.getByRole("button", { name: /深入阅读.*附背景和建议.*约需五分钟/ }),
    ).toBeInViewport();
    await capture(screen, screen === page ? "desktop-compare" : "phone-compare");
  }
  await phone.getByRole("button", { name: /深入阅读/ }).tap();
  await expect(page.getByText("晨报方案 · 深入阅读")).toBeVisible();

  await send(page, "多选");
  const sections = page.getByRole("form", { name: "晨报栏目" });
  await checkCard(page.locator("main .decision"), "晨报栏目", "待拍板");
  await expect(sections.getByText("已选 0 项")).toBeVisible();
  await expect(sections.getByRole("button", { name: "确认选择" })).toBeDisabled();
  await sections.getByRole("checkbox", { name: "日程" }).press("Space");
  await sections.getByRole("checkbox", { name: "天气" }).check();
  await expect(sections.getByText("已选 2 项")).toBeVisible();
  await capture(page, "desktop-multi");
  await page.getByRole("button", { name: /^待拍板 / }).click();
  const drawer = page.getByRole("dialog", { name: "动态" });
  await expect(drawer.getByRole("checkbox", { name: "日程" })).toBeChecked();
  await expect(drawer.getByRole("checkbox", { name: "天气" })).toBeChecked();
  await checkCard(drawer.locator(".decision"), "晨报栏目", "待拍板");
  await capture(page, "desktop-inbox");

  await send(phone, "确认简报");
  const brief = phone.getByRole("form", { name: "我的简报" });
  const time = brief.getByLabel("时间");
  const frequency = brief.getByRole("combobox", { name: "频率" });
  await expect(time).toHaveValue("08:30");
  await time.fill("07:45");
  await frequency.selectOption({ label: "每天" });
  await expect(drawer.getByRole("heading", { name: "我的简报" })).toBeVisible();
  await drawer.getByRole("button", { name: "确认选择" }).press("Enter");
  await expect(drawer.getByRole("checkbox")).toHaveCount(0);
  await drawer.getByRole("button", { name: "关闭" }).click();
  await expect(phone.getByText("晨报栏目 · 日程、天气")).toBeVisible();
  await expect(phone.getByRole("status")).toHaveText("等你拍板");
  await expect(time).toHaveValue("07:45");
  await expect(frequency).toHaveValue("daily");
  await checkCard(phone.locator("main .decision"), "我的简报", "待拍板");
  await capture(phone, "phone-brief");
  await brief.getByRole("button", { name: "确认简报" }).tap();
  const result = "我的简报 · 07:45 · 频率：每天";
  await expect(page.getByText(result)).toBeVisible();
  await expect(page.getByRole("status")).toHaveText("已完成");
  for (const observer of observers)
    expect(await observer.evaluate((leaks) => [...leaks])).toEqual([]);

  for (const screen of screens) {
    await screen.reload();
    for (const text of ["晨报方案 · 深入阅读", "晨报栏目 · 日程、天气", result]) {
      await expect(screen.getByText(text, { exact: true })).toBeVisible();
      await expect(
        screen.locator("main .resolved").filter({ hasText: text }).locator("svg"),
      ).toBeVisible();
    }
    await expect(screen.getByRole("button", { name: /^待拍板 / })).toHaveCount(0);
    await expect(screen.getByRole("alert")).toHaveCount(0);
    expect(await screen.pageErrors()).toEqual([]);
    expect(
      (await screen.requests()).filter((req) => new URL(req.url()).origin !== baseURL),
    ).toEqual([]);
  }
  await capture(page, "desktop-results");
  await phone.close();
});

test("English cards stay usable on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await login(page);
  await page.getByRole("button", { name: /^切换成员/ }).click();
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("combobox", { name: "语言" }).selectOption("en");
  await page.getByRole("button", { name: "Close" }).click();
  await send(page, "Compare plans");
  const quick = page.getByRole("button", { name: /Quick scan.*Benefit.*Trade-off/ });
  await expect(quick).toBeInViewport();
  await checkCard(page.locator("main .decision"), "Briefing format", "Decision needed");
  await capture(page, "narrow-en-plans");
  await quick.press("Enter");
  await expect(page.getByText("Briefing format · Quick scan")).toBeVisible();
  await send(page, "Multi-select");
  await checkCard(page.locator("main .decision"), "Briefing sections", "Decision needed");
  await expect(page.getByRole("main").getByText("0 selected", { exact: true })).toBeVisible();
  await page.getByRole("checkbox", { name: "Calendar" }).check();
  await page.getByRole("checkbox", { name: "Tasks" }).check();
  await page.getByRole("button", { name: "Confirm selection" }).click();
  await expect(page.getByText("Briefing sections · Calendar, Tasks")).toBeVisible();
  await send(page, "Confirm briefing");
  await page.getByRole("button", { name: /^Decisions / }).click();
  const drawer = page.getByRole("dialog", { name: "Inbox" });
  await expect(drawer.getByLabel("Time")).toHaveValue("08:30");
  await checkCard(drawer.locator(".decision"), "My briefing", "Decision needed");
  await capture(page, "narrow-en-brief");
  await drawer.getByRole("button", { name: "Confirm briefing" }).click();
  await drawer.getByRole("button", { name: "Close" }).click();
  await expect(page.getByText("My briefing · 08:30 · Frequency: Weekdays")).toBeVisible();

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  await send(page, "Help me decide");
  const decision = page.locator("main .decision");
  await checkCard(decision, "What comes first today?", "Decision needed");
  await capture(page, "desktop-en-decision");
  await page.setViewportSize({ width: 390, height: 844 });
  await checkCard(decision, "What comes first today?", "Decision needed");
  await capture(page, "phone-en-decision");
  await decision.getByRole("button", { name: "Unblock teammates" }).click();
  await expect(page.getByText("What comes first today? · Unblock teammates")).toBeVisible();
  await expect(decision).toHaveCount(0);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.getByRole("button", { name: /^Switch teammate/ }).click();
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("combobox", { name: "Language" }).selectOption("zh-CN");
  await expect(page.getByRole("dialog", { name: "设置" })).toBeVisible();
});

for (const locale of ["zh-CN", "en"] as const) {
  const zh = locale === "zh-CN";
  const theme = zh ? "light" : "dark";
  const task = zh ? "帮我准备周会" : "Prepare my weekly meeting";
  const title = zh ? "先看哪一项？" : "Where should we start?";
  const choice = zh ? "本周进展" : "Weekly progress";
  const other = zh ? "下周计划" : "Next week’s plan";
  const answer = zh ? "本周已完成原型。" : "The prototype is complete.";
  const card = {
    version: 1,
    fallback: `${title} ${choice} / ${other}`,
    component: {
      kind: "options",
      title,
      options: [
        { id: "progress", label: choice },
        { id: "plan", label: other },
      ],
    },
  };
  test.describe(`${locale} options`, () => {
    test.use({
      viewport: zh ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: zh,
      hasTouch: zh,
      colorScheme: theme,
    });
    agentTest(
      "a CLI option sends the linked choice without creating a decision",
      [
        {
          task,
          commands: [
            ["preferences", "set", JSON.stringify({ locale, theme, notifications: true })],
            ["card", JSON.stringify(card)],
          ],
        },
        { task: choice, answer },
      ],
      async ({ page, send, settled, reload }) => {
        const start = await settled(await send(task));
        expect(start.decisions).toEqual([]);
        const source = start.thread.at(-1)!;
        const block = source.parts[0];
        if (block.type !== "interaction") throw new Error("Expected an options card");
        expect(block.spec).toEqual(card);
        const options = page.locator("main .choice");
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
        await expect(page.locator("html")).toHaveCSS("color-scheme", theme);
        await checkCard(options, title);
        await expect(options.getByRole("button")).toHaveText([choice, other]);
        await expect(page.getByRole("button", { name: /^(待拍板|Decisions) / })).toHaveCount(0);
        await capture(page, zh ? "phone-options" : "desktop-options");
        await page.getByRole("button", { name: zh ? "盯办" : "Loops", exact: true }).click();
        const loops = page.getByRole("dialog", { name: zh ? "盯办" : "Loops" });
        await expect(loops.locator(".empty")).toHaveText(zh ? "暂无盯办" : "No loops yet");
        await loops.getByRole("button", { name: zh ? "关闭" : "Close" }).click();
        await page.setViewportSize({ width: zh ? 320 : 840, height: 760 });
        await checkCard(options, title);
        const sent = page.waitForResponse("**/api/interactions");
        await options.getByRole("button", { name: choice }).click();
        const response = await sent;
        expect(response.ok()).toBe(true);
        expect(response.request().postDataJSON()).toEqual({
          type: "option.send",
          messageId: source.id,
          blockId: block.blockId,
          optionId: "progress",
        });
        const user = (await response.json()).thread.at(-1);
        expect(user).toMatchObject({ role: "user", parts: [{ text: choice }] });
        expect((await settled(user.id)).decisions).toEqual([]);
        await reload();
        await expect(page.locator("main .user")).toHaveText([task, choice]);
        await expect(page.getByText(answer, { exact: true })).toBeVisible();
        await expect(options.getByRole("button", { name: other })).toBeEnabled();
      },
    );
  });
}
