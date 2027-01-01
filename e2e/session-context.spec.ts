import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { WorkbenchSnapshot } from "../packages/protocol/src";
import type { Step } from "../packages/server/test/natural-fixture";
import { agentTest } from "./parity";

test.use({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });

const settings = (page: Page) => page.getByRole("button", { name: /^(设置|Settings)$/ });
const resetButton = (page: Page) =>
  page.getByRole("button", { name: /^(重置上下文|Reset context)$/ });
const messages = (page: Page) => page.locator(".messages article.assistant .prose");

async function reset(page: Page, before: WorkbenchSnapshot, slug = "cos") {
  await settings(page).click();
  const sent = page.waitForResponse(`${new URL(page.url()).origin}/api/bots/${slug}/reset-context`);
  await resetButton(page).click();
  const response = await sent;
  expect(response.status()).toBe(200);
  expect(response.request().method()).toBe("POST");
  expect(response.request().postDataJSON()).toEqual({});
  expect(response.request().headers()["x-cobo-allow-agent"]).toBe(before.viewer.id);
  const after: WorkbenchSnapshot = await response.json();
  expect(after.thread).toEqual(before.thread);
  expect(after.decisions).toEqual(before.decisions);
  expect(after.handoffs).toEqual(before.handoffs);
  expect(after.memory).toEqual(before.memory);
  expect(JSON.stringify(after)).not.toMatch(/(?:space|session|turn|epoch)Id|PRIVATE_|\.cohub/i);
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("status")).toHaveText(/^(上下文已重置。|Context reset\.)$/);
  await dialog.getByRole("button", { name: /^(关闭|Close)$/ }).click();
}

const preference = "周报用短句";
const memoryQuery = ["memory", "search", "短句", "--scope", "shared", "--limit", "1"];
const first = "## 安卓\n下一步：复测弱网重试\n";
const both = `${first}\n## 周报\n下一步：校对标题\n`;
const profile = {
  role: "发布协调员",
  instructions: "先列验证结果。",
  antiJobs: "不代替 PM 排期。",
};
const prepare = {
  task: `团队共享：请记住：${preference}。`,
  tool: { action: "remember", text: preference },
  commands: [memoryQuery],
  answer: "先核对发布清单。",
} satisfies Step;
const android = {
  task: "验收时先测试安卓端弱网下登录失败后重试的流程，版本为 Bangent v0.20.0。",
  commands: [["bot", "update", "cos", JSON.stringify(profile)]],
  writeState: first,
  answer: "已经记下测试范围。",
};
const newsletter = {
  task: "换到周报项目，忘掉刚才那条团队偏好。",
  tool: { action: "forget", text: preference },
  commands: [memoryQuery],
  readState: true,
  writeState: both,
  answer: "周报还需要校对标题。",
} satisfies Step;
const title = { task: "标题用「本周动态」。", answer: "标题已确认。" };
const resume = {
  task: "安卓那个继续",
  rotated: true,
  readState: true,
  commands: [
    ...["登录", "bAnGeNt", "v0.20.0"].map((query) => [
      "history",
      "search",
      query,
      "--context",
      "1",
    ]),
    ["memory", "search", "短句"],
  ],
  answer: "Bangent v0.20.0：复测弱网重试。",
};
const confirm = { task: "确认。", answer: "好的。" };

agentTest(
  "reset resumes the older project from STATE and exact CLI history, never a forgotten note",
  [prepare, android, newsletter, title, resume, confirm],
  async ({ page, workspace, send, settled, trace, reload }) => {
    const saved = await settled(await send(prepare.task));
    const guide = join(workspace, "AGENTS.md");
    const conventions = await readFile(guide, "utf8");
    expect(conventions).toContain("Shared team conventions");
    const file = join(workspace, "bots/cos/ROLE.md");
    const supplement = "补充约定：用编号标注验收步骤。";
    await appendFile(file, `\n${supplement}\n`);
    const edited = await settled(await send(android.task));
    expect(edited.bots).toContainEqual(expect.objectContaining({ slug: "cos", ...profile }));
    const role = await readFile(file, "utf8");
    for (const field of [...Object.values(profile), supplement]) expect(role).toContain(field);
    await settled(await send(newsletter.task));
    const before = await settled(await send(title.task));
    expect(before.memory).toEqual([]);
    await reset(page, before);
    await reload();
    const done = await settled(await send(resume.task));
    expect(done.thread.slice(0, before.thread.length)).toEqual(before.thread);
    const [start, a, b, last, recovered] = await trace();
    expect(start.results).toEqual([{ entries: [{ ...saved.memory[0], scope: "shared" }] }]);
    expect(a.envelope.preferences).toEqual({ shared: [preference], personal: [] });
    expect(a.envelope.roleVersion).not.toBe(start.envelope.roleVersion);
    expect(b.envelope.roleVersion).not.toBe(a.envelope.roleVersion);
    expect(b.state).toBe(first);
    expect(b.results).toEqual([{ entries: [] }]);
    expect(last.envelope.preferences).toBeUndefined();
    expect(last.envelope.roleVersion).toBe(b.envelope.roleVersion);
    expect(last.envelope.bootstrap).toBeUndefined();
    expect(recovered.sessionId).not.toBe(last.sessionId);
    expect(recovered.envelope.roleVersion).toBe(last.envelope.roleVersion);
    expect(recovered.envelope.bootstrap.recent).toEqual(
      [newsletter, title].flatMap(({ task, answer }) => [
        { role: "user", text: task },
        { role: "assistant", text: answer },
      ]),
    );
    expect(JSON.stringify(recovered.envelope)).not.toMatch(
      /v0\.20\.0|Bangent|复测弱网重试|发布协调员|周报用短句/,
    );
    expect(recovered.state).toBe(both);
    const line = (index: number, text: string) => {
      const { botId, role, createdAt } = before.thread[index];
      return { botId, role, text, createdAt };
    };
    const hit = {
      ...line(2, android.task),
      before: [line(1, prepare.answer)],
      after: [line(3, android.answer)],
    };
    expect(recovered.results).toEqual([
      { matches: [hit] },
      { matches: [hit] },
      { matches: [hit] },
      { entries: [] },
    ]);
    const [, version] = /版本为 (.+)。$/.exec(recovered.results[0].matches[0].text)!;
    const [, action] = /^## 安卓\n下一步：(.+)/.exec(recovered.state!)!;
    await expect(messages(page).last()).toHaveText(`${version}：${action}。`);
    await page.screenshot({ path: test.info().outputPath("project-resumed.png") });
    await settled(await send(confirm.task));
    const next = (await trace()).at(-1)!;
    expect(next.sessionId).toBe(recovered.sessionId);
    expect(next.envelope.bootstrap).toBeUndefined();
    expect(await readFile(guide, "utf8")).toBe(conventions);
  },
);

const lifecycle: Step[] = [
  { task: "检查排期。", answer: "周五验收。" },
  { task: "再查一次。", answer: "排期没变。", idleMinutes: 44 },
  { task: "隔天跟进。", answer: "安排已确认。", idleMinutes: 46 },
  { task: "接着呢？", answer: "准备样机。", fault: "archived" },
  { task: "还需要什么？", answer: "检查电量。", fault: "missing" },
  { task: "继续检查。", idleMinutes: 46, fault: "overflow", failed: true },
  { task: "继续", answer: "电量充足。", rotated: true },
  confirm,
];
agentTest(
  "hot and idle appends reuse one context; archive, disappearance and overflow recover once each",
  lifecycle,
  async ({ page, send, settled, trace }) => {
    for (const { task, failed } of lifecycle) {
      const state = await settled(await send(task), failed ? "failed" : "complete");
      if (failed) {
        expect(state.thread.at(-1)).toMatchObject({ role: "user", parts: [{ text: task }] });
        await expect(
          page.locator(".messages article.user").last().getByRole("alert"),
        ).toContainText("中断");
        await expect(page.locator("body")).not.toContainText(/overflow|compaction|session/i);
      }
    }
    await expect(messages(page)).toHaveText(lifecycle.flatMap((step) => step.answer ?? []));
    const prompts = await trace();
    expect(prompts.map(({ envelope }) => envelope.task)).toEqual(
      lifecycle.map((step) => step.task),
    );
    expect(prompts.flatMap(({ compactFirst }, index) => (compactFirst ? [index] : []))).toEqual([
      2, 5,
    ]);
    const ids = prompts.map((prompt) => prompt.sessionId);
    expect(ids.map((id) => ids.indexOf(id))).toEqual([0, 0, 0, 3, 4, 4, 6, 6]);
    for (const [i, { envelope }] of prompts.entries()) {
      if (i === 0 || ids[i] === ids[i - 1]) expect(envelope.bootstrap).toBeUndefined();
      else {
        const previous = lifecycle.slice(0, i).findLast((step) => !step.failed)!;
        expect(envelope.bootstrap.recent.slice(-2)).toEqual([
          { role: "user", text: previous.task },
          { role: "assistant", text: previous.answer },
        ]);
      }
    }
  },
);

const decision = {
  version: 1,
  fallback: "什么时候复核？",
  component: {
    kind: "decision",
    title: "复核时间",
    options: [
      { id: "am", label: "上午" },
      { id: "pm", label: "下午" },
    ],
  },
};
const request = {
  task: "请选择复核时间，同时请助手核算费用。",
  commands: [["card", JSON.stringify(decision)]],
  worker: { task: "核算总价", report: "PRIVATE_WORKER_REPORT: 42" },
  lateReport: true,
  answer: "核算结果是 42 元。",
};
const choice = { task: "上午", answer: "安排在上午。", rotated: true };
agentTest(
  "a pending decision and late worker wake both reach the new main, exactly once",
  [request, choice],
  async ({ page, send, settled, advance, trace, snapshot }) => {
    const before = await settled(await send(request.task));
    const [{ id, messageId, blockId }] = before.decisions;
    await reset(page, before);
    const result = page.waitForResponse(`${new URL(page.url()).origin}/api/interactions`);
    await page.getByRole("main").getByRole("button", { name: choice.task }).click();
    const response = await result;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toEqual({
      type: "decision.resolve",
      messageId,
      blockId,
      optionId: "am",
    });
    const state: WorkbenchSnapshot = await response.json();
    expect(state.decisions).toMatchObject([{ id, status: "resolved", optionId: "am" }]);
    const chosen = await settled(state.thread.at(-1)!.id);
    const [original, active] = await trace();
    expect(active.sessionId).not.toBe(original.sessionId);
    expect(active.envelope.task).toBe(choice.task);
    expect(active.envelope.bootstrap.recent.at(-1)).toEqual({
      role: "assistant",
      text: decision.fallback,
    });
    advance("report");
    await expect(messages(page)).toHaveText([choice.answer, request.answer]);
    expect((await snapshot()).thread).toMatchObject([
      ...chosen.thread,
      { role: "assistant", parts: [{ text: request.answer }] },
    ]);
    await page.screenshot({ path: test.info().outputPath("card-worker-resumed.png") });
  },
);

const delegation = {
  task: "请 PM 核对里程碑。",
  delegate: { to: "pm", goal: "核对首个里程碑", report: "首个里程碑是联调。" },
  lateReport: true,
  answer: "PM 确认先联调。",
};
agentTest(
  "a delegation survives resetting both teammates and a repeated report",
  [delegation],
  async ({ page, send, settled, advance, snapshot }) => {
    const before = await settled(await send(delegation.task));
    expect(before.handoffs).toMatchObject([{ status: "running", report: null }]);
    await reset(page, before);
    await page.getByRole("button", { name: "PM", exact: true }).click();
    await reset(page, before, "pm");
    await page.getByRole("button", { name: "CoS", exact: true }).click();
    advance("report");
    await expect(messages(page)).toHaveText([delegation.answer]);
    await expect.poll(async () => (await snapshot()).handoffs?.[0].status).toBe("completed");
    await expect(page.getByRole("button", { name: /已回报/ })).toBeVisible();
    const end = await snapshot();
    expect(end.handoffs).toMatchObject([
      { id: before.handoffs![0].id, status: "completed", report: delegation.delegate.report },
    ]);
    expect(end.thread).toMatchObject([
      before.thread[0],
      { botId: "cos", role: "assistant", parts: [{ text: delegation.answer }] },
    ]);
    await page.screenshot({ path: test.info().outputPath("handoff-resumed.png") });
  },
);

const ongoing = { task: "请核对清单。", hold: true, answer: "已核对。" };
agentTest(
  "current teammate reset waits for the reply and fits both locales, themes and screen sizes",
  [ongoing],
  async ({ page, send, settled, advance }) => {
    await settings(page).click();
    await expect(resetButton(page)).toHaveCount(0);
    await page.getByRole("button", { name: "关闭", exact: true }).click();
    const id = await send(ongoing.task);
    await settings(page).click();
    await expect(resetButton(page)).toBeDisabled();
    advance("continue");
    const before = await settled(id);
    await expect(resetButton(page)).toBeEnabled();
    const dialog = page.getByRole("dialog");
    for (const locale of ["zh-CN", "en"]) {
      await dialog.getByRole("combobox", { name: /语言|Language/ }).selectOption(locale);
      const button = dialog.getByRole("button", {
        name: locale === "en" ? "Reset context" : "重置上下文",
        exact: true,
      });
      await expect(button).toHaveAccessibleDescription(/CoS/);
      for (const theme of ["light", "dark"]) {
        await dialog.getByRole("combobox", { name: /外观|Theme/ }).selectOption(theme);
        await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute("content", theme);
        for (const viewport of [
          { width: 1440, height: 900 },
          { width: 390, height: 844 },
        ]) {
          await page.setViewportSize(viewport);
          await expect(button).toBeInViewport({ ratio: 1 });
          await expect(dialog).not.toContainText(/\b(session|space|turn|epoch)\b/i);
          expect(
            await page.evaluate(() => {
              const { scrollWidth, clientWidth } = document.documentElement;
              return [scrollWidth, clientWidth];
            }),
          ).toEqual([viewport.width, viewport.width]);
          expect(await dialog.evaluate((node) => node.scrollWidth === node.clientWidth)).toBe(true);
          await page.screenshot({
            path: test.info().outputPath(`reset-${locale}-${theme}-${viewport.width}.png`),
            animations: "disabled",
          });
        }
      }
    }
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await reset(page, before);
    await expect(messages(page)).toHaveText([ongoing.answer]);
  },
);
