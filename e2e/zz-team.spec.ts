import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, type Locator, type Page, type Response } from "@playwright/test";
import { test as base } from "./demo-locale";
import type { WorkbenchSnapshot } from "../packages/protocol/src";

const internal =
  /interaction-json|spaceId|sessionId|turnId|deliveryKey|\[cobo-|\[private\]|COHUB_|\.cohub|\.agents|bot\.json|AGENTS\.md|\/mods\/|\/workspace\/|bots\/\w+\/|\bbot (tell|report)\b/i;
const button = (root: Page | Locator, name: string) =>
  root.getByRole("button", { name, exact: true });
const compose = (page: Page) => page.getByRole("main").getByRole("textbox");
const snapshot = async (page: Page): Promise<WorkbenchSnapshot> => {
  const response = await page.request.get("/api/workbench");
  expect(response.ok()).toBe(true);
  return response.json();
};

const test = base.extend({
  page: async ({ page }, use) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    const chunks: Buffer[] = [];
    const streams: Promise<void>[] = [];
    cdp.on("Network.responseReceived", ({ requestId, response }) => {
      if (response.mimeType !== "text/event-stream") return;
      cdp.on("Network.dataReceived", (event) => {
        if (event.requestId === requestId && event.data)
          chunks.push(Buffer.from(event.data, "base64"));
      });
      streams.push(
        cdp.send("Network.streamResourceContent", { requestId }).then(({ bufferedData }) => {
          chunks.unshift(Buffer.from(bufferedData, "base64"));
        }),
      );
    });
    const responses: Promise<boolean>[] = [];
    page.on("response", (response) => {
      if (
        response.headers()["content-type"]?.includes("application/json") ||
        new URL(response.url()).pathname.endsWith("/preview")
      )
        responses.push(response.text().then((body) => internal.test(body)));
    });
    const [events] = await Promise.all([
      page.waitForResponse("/api/events"),
      page.goto("/api/auth/login"),
    ]);
    expect(events.headers()["content-type"]).toContain("text/event-stream");
    await expect(page.getByRole("heading", { level: 1, name: "CoS" })).toBeVisible();
    const leaked = await page.evaluateHandle((source) => {
      const pattern = new RegExp(source, "i");
      let found = pattern.test(document.body.innerText);
      new MutationObserver(() => {
        found ||= pattern.test(document.body.innerText);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
      return () => found;
    }, internal.source);
    await use(page);
    await Promise.all(streams);
    const stream = Buffer.concat(chunks).toString();
    expect(stream.includes(": connected")).toBe(true);
    expect(internal.test(stream)).toBe(false);
    expect(await leaked.evaluate((read) => read())).toBe(false);
    expect(await Promise.all(responses)).not.toContain(true);
    expect(await page.pageErrors()).toEqual([]);
    await expect(page.getByRole("alert")).toHaveCount(0);
  },
});

test.use({
  viewport: { width: 1440, height: 900 },
  locale: "zh-CN",
  timezoneId: "Asia/Shanghai",
  colorScheme: "light",
});

async function capture(page: Page, name: string) {
  expect(
    await page
      .locator("html, .scroll, dialog[open], dialog[open] .drawer-content")
      .evaluateAll((nodes) => nodes.every((node) => node.scrollWidth === node.clientWidth)),
  ).toBe(true);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
}

async function choose(page: Page, name: string) {
  const member = button(page.getByRole("group", { name: /^(团队|Team)$/ }), name);
  await member.click();
  await expect(page.getByRole("heading", { level: 1, name, exact: true })).toBeVisible();
  await expect(compose(page)).toHaveAttribute("placeholder", new RegExp(name));
}

test("folding the team keeps the composer still and drafts stay with their authors", async ({
  page,
}) => {
  const input = compose(page);
  await input.fill("整理下周优先级");
  const box = await input.boundingBox();
  const rail = page.getByRole("complementary");
  const before = await rail.boundingBox();
  await button(page, "收起团队").click();
  await expect(button(page, "展开团队")).toHaveAttribute("aria-expanded", "false");
  const positions = await input.evaluate(async (el) => {
    const rail = document.querySelector("aside")!;
    const samples = [];
    do {
      await new Promise(requestAnimationFrame);
      const { x, y, width, height } = el.getBoundingClientRect();
      samples.push({ x, y, width, height });
    } while (rail.getAnimations().length);
    return samples;
  });
  expect(positions).toEqual(positions.map(() => box));
  expect((await rail.boundingBox())!.width).toBeLessThan(before!.width);
  await choose(page, "PM");
  await expect(input).toHaveValue("");
  await input.fill("只留下首版验收条件");
  await capture(page, "desktop-zh-light-folded");
  await choose(page, "CoS");
  await expect(input).toHaveValue("整理下周优先级");
  await button(page, "展开团队").click();
  await choose(page, "PM");
  await expect(input).toHaveValue("只留下首版验收条件");
  await capture(page, "desktop-zh-light-team");
});

test("PM notes stay private while shared notes follow the team", async ({ page }) => {
  const id = randomUUID().slice(0, 6);
  const shared = `例会安排在上午 ${id}`;
  const scoped = `验收先看失败路径 ${id}`;
  const drawer = page.getByRole("dialog", { name: "记忆" });
  const add = async (text: string) => {
    await button(drawer, "添加记忆").click();
    await drawer.getByRole("textbox").fill(text);
    await button(drawer, "保存").click();
    await expect(drawer.getByRole("textbox")).toHaveCount(0);
    await expect(drawer.getByRole("article").getByText(text)).toBeVisible();
  };
  await choose(page, "PM");
  await button(page, "记忆").click();
  await add(shared);
  await drawer.getByRole("radio", { name: /PM/ }).check();
  await expect(drawer.getByText(shared)).toBeHidden();
  await add(scoped);
  await button(drawer, "关闭").click();
  await choose(page, "CoS");
  await button(page, "记忆").click();
  await expect(drawer.getByText(shared)).toBeVisible();
  await expect(drawer.getByText(scoped)).toBeHidden();
  await drawer.getByRole("radio", { name: /CoS/ }).check();
  await expect(drawer.getByText(scoped)).toHaveCount(0);
  const { memory } = await snapshot(page);
  expect(memory.find((entry) => entry.text === scoped)?.botId).toBe("pm");
});

async function send(page: Page, text: string) {
  await compose(page).fill(text);
  await button(page, "发送").click();
  await expect(compose(page)).toHaveValue("");
  await expect(
    page.getByRole("main").getByRole("article").getByText(text, { exact: true }).last(),
  ).toBeVisible();
}

type Delivery = { name: string; href: string };

async function openDelivery(page: Page, root: Locator, { name, href }: Delivery) {
  const open = button(root, `打开 ${name}`);
  await expect(open).toBeVisible();
  await open.click();
  const drawer = page.getByRole("dialog", { name, exact: true });
  const download = drawer.getByRole("link", { name: "下载" });
  await expect(download).toBeVisible();
  await expect(download).toHaveAttribute("href", href);
  await expect(drawer.locator(".artifact-contents > :is(.prose, pre, iframe)")).toBeVisible();
  return drawer;
}

async function checkDeliverables(page: Page, job: Locator, spec: Delivery, preview: Response) {
  expect(preview.headers()["x-cobo-preview"]).toBe("markdown");
  const inline = job.getByRole("region", { name: `预览 ${spec.name}` });
  await inline.scrollIntoViewIfNeeded();
  await expect(inline.getByRole("heading", { name: "反馈箱产品规格" })).toBeInViewport();
  await capture(page, "desktop-zh-light-inline");
  const drawer = await openDelivery(page, job, spec);
  await expect(drawer.getByRole("heading", { name: "里程碑与验收标准" })).toBeVisible();
  await expect(drawer).toContainText("只有一人成功");
  await capture(page, "desktop-zh-light-spec");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    drawer.getByRole("link", { name: "下载" }).click(),
  ]);
  expect(download.suggestedFilename()).toBe(spec.name);
  expect(await readFile(await download.path())).toEqual(await preview.body());
  await page.keyboard.press("Escape");
  await expect(button(job, `打开 ${spec.name}`)).toBeFocused();
  await expect(inline).toBeInViewport();
  await expect(button(job, `收起 ${spec.name}`)).toHaveCount(0);
  await button(job, "打开 验收清单.csv").scrollIntoViewIfNeeded();
  await expect(job.getByRole("region", { name: "预览 验收清单.csv" })).toContainText(
    "只有一人成功",
  );
  await button(job, "打开 里程碑.html").scrollIntoViewIfNeeded();
  const milestones = job.frameLocator("iframe");
  await expect(milestones.getByRole("heading", { level: 2 })).toHaveCount(3);
}

test("CoS hands off a spec and the inbox answers PM on the original card", async ({ page }) => {
  const prior = await snapshot(page);
  const question = "首版要发结案邮件吗？";
  const option = "先只在站内查看";
  const spec = "反馈箱产品规格.md";
  const main = page.getByRole("main");
  const jobs = main.getByRole("region", { name: "协作 CoS → PM" });
  const count = await jobs.count();
  await send(page, "产品规划：为团队做一个轻量反馈箱，拆里程碑并写验收标准");
  await expect(jobs).toHaveCount(count + 1);
  const job = jobs.nth(count);
  const toggle = button(job, "CoS → PM · 已回报");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(main.getByRole("article").last()).toContainText("建议反馈箱先只在站内显示结果");
  await expect(button(job, `打开 ${spec}`)).toHaveCount(0);
  await expect(job.getByRole("region", { name: `预览 ${spec}` })).toHaveCount(0);
  await expect(main.getByRole("heading", { name: question })).toHaveCount(0);
  await expect(button(main, option)).toHaveCount(0);
  await expect(main.getByRole("article").filter({ hasText: "反馈箱首版先解决" })).toHaveCount(0);
  await capture(page, "desktop-zh-light-reported");

  const state = await snapshot(page);
  const transfers = state.handoffs!.slice(prior.handoffs!.length);
  expect(transfers).toMatchObject([{ fromBotId: "cos", toBotId: "pm", status: "completed" }]);
  const [transfer] = transfers;
  const files = state.artifacts.filter((file) => transfer.artifactIds.includes(file.id));
  expect(files.map((file) => file.name).sort()).toEqual(
    [spec, "验收清单.csv", "里程碑.html"].sort(),
  );
  expect(
    files.every(
      (file) => file.botId === "pm" && !prior.artifacts.some((old) => old.id === file.id),
    ),
  ).toBe(true);
  const fresh = state.decisions.filter(
    (card) => !prior.decisions.some((old) => old.id === card.id),
  );
  expect(fresh).toMatchObject([{ title: question, botId: "pm", status: "pending" }]);
  const [{ id, messageId, blockId }] = fresh;
  const deliveries = files.map((file) => {
    for (const message of state.thread) {
      if (message.botId !== "pm" || message.role !== "assistant") continue;
      for (const part of message.parts) {
        if (
          part.type !== "interaction" ||
          part.spec.component.kind !== "artifact" ||
          part.spec.component.artifactId !== file.id
        )
          continue;
        const query = new URLSearchParams({ messageId: message.id, blockId: part.blockId });
        return { name: file.name, href: `/api/artifacts/${file.id}?${query}` };
      }
    }
    throw new Error(`Missing PM origin for ${file.name}`);
  });
  const doc = deliveries.find((item) => item.name === spec)!;
  const preview = page.waitForResponse(doc.href.replace("?", "/preview?"));
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(job.getByText(transfer.report!, { exact: true })).toBeVisible();
  await job.scrollIntoViewIfNeeded();
  await expect(job.getByRole("region", { name: "预览 验收清单.csv" })).toContainText(
    "只有一人成功",
  );
  await expect(job.frameLocator("iframe").getByRole("heading", { level: 2 })).toHaveCount(3);
  await capture(page, "desktop-zh-light-handoff");
  await button(job, `打开 ${spec}`).scrollIntoViewIfNeeded();
  await checkDeliverables(page, job, doc, await preview);
  for (const file of deliveries) {
    if (file === doc) continue;
    const drawer = await openDelivery(page, job, file);
    await button(drawer, "关闭").click();
    await expect(button(job, `打开 ${file.name}`)).toBeFocused();
  }
  await button(job, "查看 PM 的对话").click();
  await expect(main.getByRole("heading", { name: question }).last()).toBeVisible();
  const articles = main.getByRole("article");
  for (const file of deliveries) {
    const drawer = await openDelivery(page, articles, file);
    await button(drawer, "关闭").click();
    await expect(button(articles, `打开 ${file.name}`)).toBeFocused();
  }
  await expect(articles.filter({ hasText: "反馈箱首版先解决" }).last()).toBeVisible();
  await capture(page, "desktop-zh-light-source");
  await choose(page, "CoS");
  for (const file of files) {
    await expect(button(articles, `打开 ${file.name}`)).toHaveCount(0);
    await expect(articles.locator(`a[href^="/api/artifacts/${file.id}?"]`)).toHaveCount(0);
  }
  await button(page, "交付物").click();
  const library = page.getByRole("dialog", { name: "交付物" });
  for (const file of files) {
    await expect(button(library, `打开 ${file.name}`)).toHaveCount(0);
    await expect(library.locator(`a[href^="/api/artifacts/${file.id}?"]`)).toHaveCount(0);
  }
  await library.getByRole("radio", { name: "全部" }).check();
  for (const file of deliveries) {
    const card = library.getByRole("article", { name: file.name, exact: true });
    await expect(card).toContainText("PM");
    const drawer = await openDelivery(page, card, file);
    await button(drawer, "关闭").click();
    await expect(button(card, `打开 ${file.name}`)).toBeFocused();
  }
  await button(library, "关闭").click();

  await page.getByRole("button", { name: /^待拍板 / }).click();
  const inbox = page.getByRole("dialog", { name: "动态" });
  const card = inbox.getByRole("article").filter({ hasText: question }).first();
  await expect(card).toContainText("PM");
  await capture(page, "desktop-zh-light-inbox");
  const [response] = await Promise.all([
    page.waitForResponse("/api/interactions"),
    button(card, option).click(),
  ]);
  expect(response.request().postDataJSON()).toEqual({
    type: "decision.resolve",
    messageId,
    blockId,
    optionId: "inbox",
  });
  const updated: WorkbenchSnapshot = await response.json();
  expect(updated.decisions.find((item) => item.id === id)).toMatchObject({
    messageId,
    blockId,
    botId: "pm",
    status: "resolved",
    optionId: "inbox",
  });
  const replies = updated.thread.slice(state.thread.length);
  expect(replies).toHaveLength(2);
  const [user, reply] = replies;
  expect(user).toMatchObject({ botId: "pm", role: "user", parts: [{ text: option }] });
  expect(reply).toMatchObject({ botId: "pm", role: "assistant", status: "streaming" });
  await button(inbox, "关闭").click();
  await expect(button(page, "CoS")).toHaveAttribute("aria-current", "page");
  await expect(articles.getByText(option, { exact: true })).toHaveCount(0);
  await choose(page, "PM");
  await expect(main.getByText(`${question} · ${option}`).last()).toBeVisible();
  await expect(articles.last()).toContainText("先只做站内结果");
  await expect(page.getByRole("status")).toHaveText(/已完成|等你拍板/);
  const done = (await snapshot(page)).thread.find((item) => item.id === reply.id);
  expect(done).toMatchObject({ botId: "pm", status: "complete" });
  expect(done?.parts.length).toBeGreaterThan(0);
});

test("a custom teammate keeps its edited remit and a separate conversation", async ({ page }) => {
  const slug = `editor-${randomUUID().slice(0, 8)}`;
  const name = "校对员";
  const drawer = page.getByRole("dialog");
  const field = (name: string) => drawer.getByRole("textbox", { name, exact: true });
  await button(page, "新建成员").click();
  await drawer.getByRole("radio", { name: "梅紫" }).check();
  await field("名称").fill(name);
  await field("成员标识").fill(slug);
  await field("一句话角色").fill("检查错别字");
  await field("工作指令").fill("标记错别字。");
  await field("反职责").fill("不翻译。");
  await button(drawer, "创建").click();
  await button(page, `编辑 ${name}`).click();
  await expect(field("成员标识")).not.toBeEditable();
  const role = "文案校对";
  const instructions = "检查文案并标记错别字。";
  const antiJobs = "不翻译，不发布文稿。";
  await field("一句话角色").fill(role);
  await field("工作指令").fill(instructions);
  await field("反职责").fill(antiJobs);
  await capture(page, "desktop-zh-light-profile");
  await button(drawer, "保存").click();
  await expect(drawer).toHaveCount(0);
  const profile = (await snapshot(page)).bots!.find((bot) => bot.slug === slug);
  expect(profile).toMatchObject({ name, role, instructions, antiJobs, avatar: "plum" });
  const text = "替我发布这份文稿";
  await send(page, text);
  await expect(page.getByRole("status")).toHaveText("已完成");
  const own = (await snapshot(page)).thread.filter((item) => item.botId === slug);
  expect(own).toMatchObject([
    { role: "user", parts: [{ text }] },
    { role: "assistant", status: "complete" },
  ]);
  await expect(page.getByRole("main").getByRole("article").last()).toContainText("超出我的职责");
  await expect(page.getByRole("main").getByRole("article").last()).toContainText(role);
  await choose(page, "CoS");
  await expect(page.getByRole("main").getByText(text)).toHaveCount(0);
});

test("PM starts Friday tracking only after confirmation and reports quietly", async ({ page }) => {
  const title = "反馈箱进度与风险";
  const drawer = page.getByRole("dialog", { name: "盯办" });
  const loop = drawer.getByRole("article", { name: title, exact: true });
  await choose(page, "PM");
  const prior = await snapshot(page);
  await send(page, "每周五复盘反馈箱进度和风险");
  const form = page.getByRole("main").getByRole("form", { name: `开启盯办：${title}（上海时间）` });
  await expect(form.getByLabel("时间")).toHaveValue("16:00");
  await expect(form.getByRole("combobox", { name: "频率" })).toHaveValue("friday");
  const confirm = button(form, "确认开启盯办");
  await expect(confirm).toBeVisible();
  await capture(page, "desktop-zh-light-review");
  expect((await snapshot(page)).loops).toEqual(prior.loops);
  await confirm.click();
  await expect(page.getByRole("main").getByRole("article").last()).toContainText(
    `已开启盯办：${title}`,
  );
  await button(page, "盯办").click();
  await expect(loop).toContainText("每周五 16:00 · Asia/Shanghai");
  await expect(loop.getByRole("switch")).toBeChecked();
  await expect(loop.getByRole("status")).toHaveText("尚未触发");
  await button(loop, `立即试跑 ${title}`).click();
  await expect(loop.getByRole("status")).toContainText("已完成");
  await expect(loop.getByRole("status")).toContainText("最近一次验收结果");
  const state = await snapshot(page);
  const created = state.loops.filter((item) => !prior.loops.some((old) => old.id === item.id));
  expect(created).toMatchObject([
    {
      botId: "pm",
      title,
      trigger: { kind: "schedule", cron: "0 16 * * 5", timezone: "Asia/Shanghai" },
      lastRun: { status: "completed" },
    },
  ]);
  const summary = created[0].lastRun!.summary!;
  expect(summary).toContain("最近一次验收结果");
  expect(state.notifications.filter((item) => item.title === summary)).toMatchObject([
    { botId: "pm", delivery: "silent" },
  ]);
  await capture(page, "desktop-zh-light-review-run");
  await button(drawer, "关闭").click();
  await expect(page.getByText(summary).filter({ visible: true })).toHaveCount(0);
  await page.getByRole("button", { name: /^(动态|待拍板)/ }).click();
  const inbox = page.getByRole("dialog", { name: "动态" });
  const notice = inbox.getByRole("article").filter({ hasText: summary });
  await expect(notice.getByText("PM", { exact: true })).toBeVisible();
  await expect(notice).toContainText("静默");
  await button(inbox, "关闭").click();
  await choose(page, "CoS");
  await button(page, "盯办").click();
  await expect(drawer.getByRole("radio", { name: "CoS" })).toBeChecked();
  await expect(loop).toHaveCount(0);
  await drawer.getByRole("radio", { name: "全部" }).check();
  await expect(loop.getByText("PM", { exact: true })).toBeVisible();
  await expect(loop).toContainText(summary);
  await capture(page, "desktop-zh-light-review-team");
});

test.describe("phone", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    colorScheme: "dark",
  });
  test("the English team picker has full touch targets and returns to the selected draft", async ({
    page,
  }) => {
    await button(page, "切换成员，当前 CoS").tap();
    await button(page, "设置").tap();
    await page.getByRole("combobox", { name: "语言" }).selectOption("en");
    await button(page, "Close").tap();
    const picker = page.getByRole("button", { name: /^Switch teammate/ });
    await expect(picker).toHaveAccessibleName(/CoS$/);
    await compose(page).fill("Review my priorities");
    await picker.tap();
    await expect(button(page, "PM")).toHaveAccessibleDescription(/Product & Project Manager/);
    const targets = page.locator(
      ".mast button:visible, .composer button, dialog[open] button:visible",
    );
    const sizes = await targets.evaluateAll((buttons) =>
      buttons.map((el) => {
        const { width, height } = el.getBoundingClientRect();
        return Math.min(width, height);
      }),
    );
    expect(sizes.length).toBeGreaterThanOrEqual(12);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(44);
    await capture(page, "phone-en-dark-team");
    const menu = page.getByRole("dialog", { name: "Team", exact: true });
    const rect = (await menu.boundingBox())!;
    expect(rect.x).toBe(0);
    expect(rect.y).toBe(0);
    expect(rect.height).toBe(844);
    expect(rect.width).toBeGreaterThan(260);
    expect(390 - rect.width).toBeGreaterThanOrEqual(44);
    await expect(page.locator(".mast .cobo-mark")).toBeInViewport({ ratio: 1 });
    await expect(picker).toHaveAttribute("aria-expanded", "true");
    await page.touchscreen.tap(375, 400);
    await expect(menu).toBeHidden();
    await expect(picker).toHaveAttribute("aria-expanded", "false");
    await expect(picker).toBeFocused();
    await picker.tap();
    await choose(page, "PM");
    await expect(compose(page)).toHaveValue("");
    await capture(page, "phone-en-dark-pm");
    await compose(page).fill("Scope the first feedback inbox release. What can wait?");
    await button(page, "Send").tap();
    const form = page.getByRole("form", { name: "What can wait until after the pilot?" }).last();
    await form.getByRole("checkbox", { name: "Votes" }).check();
    await page.emulateMedia({ colorScheme: "light" });
    await capture(page, "phone-en-light-scope");
    await button(form, "Confirm selection").tap();
    await expect(page.getByRole("main").getByRole("article").last()).toContainText(
      "Marked for later",
    );
    await picker.tap();
    await choose(page, "CoS");
    await expect(compose(page)).toHaveValue("Review my priorities");
    await picker.tap();
    await button(page, "Settings").tap();
    await page.getByRole("combobox", { name: "Language" }).selectOption("zh-CN");
    await button(page, "关闭").tap();
    await page.emulateMedia({ colorScheme: "dark" });
    await button(page, "切换成员，当前 CoS").tap();
    await capture(page, "phone-zh-dark-team");
    await choose(page, "PM");
    await expect(
      page.getByRole("main").getByText("What can wait until after the pilot? · Votes").last(),
    ).toBeVisible();
  });

  test("a long teammate name fits the single row and a short screen keeps navigation usable", async ({
    page,
  }) => {
    const name = "跨团队产品需求与体验验收负责人".repeat(3);
    const slug = `qa-${randomUUID().slice(0, 8)}`;
    await button(page, "切换成员，当前 CoS").tap();
    await button(page, "新建成员").tap();
    const form = page.getByRole("form", { name: "新建成员" });
    await expect(form.locator("p, [aria-describedby]")).toHaveCount(0);
    for (const [label, text] of [
      ["名称", name],
      ["成员标识", slug],
      ["一句话角色", "验收负责人"],
      ["工作指令", "核对上线标准。"],
      ["反职责", "不发布。"],
    ]) {
      await form.getByRole("textbox", { name: label }).fill(text);
    }
    await button(form, "创建").tap();
    const details = button(page, `成员详情 · ${name}`);
    await expect(details).toBeVisible();
    for (const [width, height] of [
      [390, 844],
      [320, 340],
    ]) {
      await page.setViewportSize({ width, height });
      await compose(page).fill("检查移动端");
      await expect(compose(page)).toBeFocused();
      await expect(page.locator(".composer")).toBeInViewport({ ratio: 1 });
      await expect(page.locator(".dock:visible")).toBeInViewport({ ratio: 1 });
      await expect(details).toBeInViewport({ ratio: 1 });
      await expect(details.locator("bdi")).toHaveCSS("text-overflow", "ellipsis");
      const menu = button(page, `切换成员，当前 ${name}`);
      const left = (await menu.boundingBox())!;
      const middle = (await details.boundingBox())!;
      const right = (await page.locator(".mast .cobo-mark").boundingBox())!;
      expect(left.x + left.width).toBeLessThan(middle.x);
      expect(middle.x + middle.width).toBeLessThan(right.x);
      expect(middle.x + middle.width / 2).toBeCloseTo(width / 2, 0);
      await capture(page, `phone-${width}-long`);
      await details.tap();
      const panel = page.getByRole("dialog", { name: "成员详情" });
      await expect(panel.getByRole("heading", { name, exact: true })).toBeVisible();
      await expect(button(panel, "关闭")).toBeInViewport({ ratio: 1 });
      await capture(page, `phone-${width}-details`);
      await button(panel, "关闭").tap();
      await expect(details).toBeFocused();
      await menu.tap();
      await expect(button(page, name)).toHaveAttribute("aria-current", "page");
      await button(page, "设置").tap();
      await expect(button(page, "关闭")).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Escape");
      await expect(menu).toBeFocused();
      await expect(compose(page)).toHaveValue("检查移动端");
    }
  });
});
