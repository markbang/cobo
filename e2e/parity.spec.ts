import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { agentTest } from "./parity";

const editor = {
  slug: "editor",
  name: "校对员",
  avatar: "plum",
  role: "中文校对",
  instructions: "只标记错别字。",
  antiJobs: "不翻译。",
};
const handoff = {
  task: "请新建一名校对员，帮忙核对标题。",
  commands: [["bot", "create", JSON.stringify(editor)]],
  delegate: { to: editor.slug, goal: "核对会议标题", report: "标题中有一个错别字。" },
  answer: "校对员发现一处错别字，建议把“会义”改成“会议”。",
};
agentTest(
  "CoS creates a teammate, delegates, and delivers the report from its resumed main chat",
  [handoff],
  async ({ page, workspace, send, advance, settled, snapshot }) => {
    const start = await settled(await send(handoff.task));
    expect(start.bots).toContainEqual(expect.objectContaining(editor));
    await expect(page.getByRole("button", { name: editor.name, exact: true })).toBeVisible();
    const memory = JSON.parse(
      await readFile(join(workspace, "bots/editor/memory/cobo.json"), "utf8"),
    );
    expect(memory.entries).toEqual([]);
    const job = page.getByRole("region", { name: "协作 CoS → 校对员" });
    await expect(job.getByRole("button", { name: /协作中/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(start.handoffs).toMatchObject([
      {
        fromBotId: "cos",
        toBotId: "editor",
        goal: handoff.delegate.goal,
        status: "running",
        report: null,
      },
    ]);
    expect(start.thread).toHaveLength(1);
    advance("report");
    const complete = job.getByRole("button", { name: /已回报/ });
    await expect(complete).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator(".messages article.assistant .prose")).toHaveText([handoff.answer]);
    const end = await snapshot();
    expect(end.handoffs).toMatchObject([
      { id: start.handoffs![0].id, status: "completed", report: handoff.delegate.report },
    ]);
    expect(end.thread).toMatchObject([
      start.thread[0],
      { botId: "cos", role: "assistant", parts: [{ text: handoff.answer }] },
    ]);
    await complete.click();
    await expect(job.getByText(handoff.delegate.report, { exact: true })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("cli-handoff.png") });
  },
);

const spawn = {
  task: "再请一位助手在后台核算，不要新建团队成员。",
  worker: { task: "核算总价", report: "PRIVATE_WORKER_REPORT: 42" },
  answer: "核算结果是 42 元。",
};
agentTest(
  "a private worker uses its requested model, cannot say, and wakes only its owner",
  [spawn],
  async ({ page, send, settled, snapshot, advance }) => {
    const start = await settled(await send(spawn.task));
    expect(start.thread).toHaveLength(1);
    expect(start.bots!.map((bot) => bot.slug)).toEqual(["cos", "pm"]);
    advance("report");
    await expect(page.locator(".messages article.assistant .prose")).toHaveText([spawn.answer]);
    const end = await snapshot();
    expect(end.thread).toMatchObject([
      start.thread[0],
      { botId: "cos", role: "assistant", parts: [{ text: spawn.answer }] },
    ]);
    expect(end.bots!.map((bot) => bot.slug)).toEqual(["cos", "pm"]);
    expect(end.handoffs).toEqual([]);
  },
);

const preferences = { locale: "en", theme: "dark", notifications: false };
const loop = { title: "Review new files", trigger: { kind: "change", source: "deliverables" } };
const notice = "File review is enabled.";
const decision = {
  version: 1,
  fallback: "Choose a review time.",
  component: {
    kind: "decision",
    title: "When should we review?",
    options: [
      { id: "am", label: "Morning" },
      { id: "pm", label: "Afternoon" },
    ],
  },
};
const configure = {
  task: "切换英文深色界面并关闭提醒横幅，盯办交付物变动，再让我选复核时间。",
  commands: [
    ["preferences", "set", JSON.stringify(preferences)],
    ["loop", "create", JSON.stringify(loop)],
    ["notify", notice, "--delivery", "banner"],
    ["card", JSON.stringify(decision)],
  ],
};
const choose = { task: "Morning", answer: "Morning it is." };
agentTest(
  "CLI settings, file-change loop and an actionable inbox card reach an open workbench",
  [configure, choose],
  async ({ page, workspace, send, settled }) => {
    const state = await settled(await send(configure.task));
    expect(state.viewer.preferences).toEqual(preferences);
    expect(state.notifications).toMatchObject([
      { botId: "cos", title: notice, delivery: "silent" },
    ]);
    await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute("content", "dark");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Settings").click();
    await expect(page.getByRole("switch", { name: "Show banners" })).toBeChecked({
      checked: false,
    });
    await button("Close").click();
    expect(state.loops).toMatchObject([{ ...loop, botId: "cos", enabled: true }]);
    const hook = await readFile(
      join(workspace, `.cohub/hooks/trigger-${state.loops[0].id}.yml`),
      "utf8",
    );
    expect(hook).toContain("cobo hook fs");
    expect(hook).toContain("bots/cos/deliverables/");
    await button("Loops").click();
    const row = page.getByRole("article", { name: loop.title });
    await expect(row).toContainText("When deliverables change");
    await expect(row.getByRole("switch")).toBeChecked();
    await button("Close").click();
    const messages = page.locator(".messages");
    await expect(messages.getByRole("heading", { name: decision.component.title })).toBeVisible();
    const { id, messageId, blockId } = state.decisions[0];
    expect(state.thread).toMatchObject([
      { role: "user" },
      { id: messageId, role: "assistant", parts: [{ blockId, spec: decision }] },
    ]);
    await button("Decisions 1").click();
    const inbox = page.getByRole("dialog", { name: "Inbox" });
    await expect(inbox).toContainText(decision.component.title);
    await expect(inbox.getByRole("article").filter({ hasText: notice })).toContainText("Quiet");
    const sent = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/interactions");
    await inbox.getByRole("button", { name: choose.task }).click();
    const response = await sent;
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON()).toEqual({
      type: "decision.resolve",
      messageId,
      blockId,
      optionId: "am",
    });
    const resolved = await response.json();
    expect(resolved.decisions).toMatchObject([{ id, status: "resolved", optionId: "am" }]);
    const user = resolved.thread.at(-1);
    expect(user).toMatchObject({
      role: "user",
      status: "streaming",
      parts: [{ text: choose.task }],
    });
    await button("Close").click();
    const done = await settled(user.id);
    expect(done.thread).toHaveLength(4);
    await expect(messages.locator("article.assistant").last().locator(".prose")).toHaveText(
      choose.answer,
    );
  },
);
