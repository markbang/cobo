import { expect, test, type Page } from "@playwright/test";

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
      if (/interaction-json|[{}]|"(?:component|fallback|kind|optionId)"/i.test(text))
        leaks.add(text);
    }).observe(document.body, { childList: true, characterData: true, subtree: true });
    return leaks;
  });
}

async function send(page: Page, text: string) {
  await page.getByRole("textbox", { name: /^(消息|Message)$/ }).fill(text);
  await page.getByRole("button", { name: /^(发送|Send)$/ }).click();
}

async function capture(page: Page, name: string) {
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
  await expect(sections.getByRole("button", { name: "确认选择" })).toBeDisabled();
  await sections.getByRole("checkbox", { name: "日程" }).press("Space");
  await sections.getByRole("checkbox", { name: "天气" }).check();
  await expect(sections.getByText("已选 2 项")).toBeVisible();
  await capture(page, "desktop-multi");
  await page.getByRole("button", { name: /^待拍板 / }).click();
  const drawer = page.getByRole("dialog", { name: "动态" });
  await expect(drawer.getByRole("checkbox", { name: "日程" })).toBeChecked();
  await expect(drawer.getByRole("checkbox", { name: "天气" })).toBeChecked();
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
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("combobox", { name: "语言" }).selectOption("en");
  await page.getByRole("button", { name: "Close" }).click();
  await send(page, "Compare plans");
  const quick = page.getByRole("button", { name: /Quick scan.*Benefit.*Trade-off/ });
  await expect(quick).toBeInViewport();
  await capture(page, "narrow-en-plans");
  await quick.press("Enter");
  await expect(page.getByText("Briefing format · Quick scan")).toBeVisible();
  await send(page, "Multi-select");
  await page.getByRole("checkbox", { name: "Calendar" }).check();
  await page.getByRole("checkbox", { name: "Tasks" }).check();
  await page.getByRole("button", { name: "Confirm selection" }).click();
  await expect(page.getByText("Briefing sections · Calendar, Tasks")).toBeVisible();
  await send(page, "Confirm briefing");
  await page.getByRole("button", { name: /^Decisions / }).click();
  const drawer = page.getByRole("dialog", { name: "Inbox" });
  await expect(drawer.getByLabel("Time")).toHaveValue("08:30");
  await capture(page, "narrow-en-brief");
  await drawer.getByRole("button", { name: "Confirm briefing" }).click();
  await drawer.getByRole("button", { name: "Close" }).click();
  await expect(page.getByText("My briefing · 08:30 · Frequency: Weekdays")).toBeVisible();
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("combobox", { name: "Language" }).selectOption("zh-CN");
  await expect(page.getByRole("dialog", { name: "设置" })).toBeVisible();
});
