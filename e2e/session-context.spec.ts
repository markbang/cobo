import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { WorkbenchSnapshot } from "../packages/protocol/src";
import type { Step } from "../packages/server/test/natural-fixture";
import { agentTest, expectDelta } from "./parity";

test.use({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });

async function openSettings(page: Page) {
  if (await page.locator(".switch-member").isVisible())
    await page.locator(".switch-member").click();
  await page.getByRole("button", { name: /^(设置|Settings)$/ }).click();
}
const resetButton = (page: Page) =>
  page.getByRole("button", { name: /^(重置上下文|Reset context)$/ });
const messages = (page: Page) => page.locator(".messages article.assistant .prose");

const explanation =
  /保留聊天记录|Keeps chat history|成员共用你的工作区|Teammates share your workspace/;

async function reset(page: Page, before: WorkbenchSnapshot, slug = "cos") {
  await openSettings(page);
  await confirmReset(page, before, slug);
}

async function confirmReset(page: Page, before: WorkbenchSnapshot, slug: string) {
  const dialog = page.getByRole("dialog");
  await expect(dialog).not.toContainText(explanation);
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
  await expect(dialog.locator(".panel-context").getByRole("status")).toHaveText(
    /^(上下文已重置。|Context reset\.)$/,
  );
  await dialog.getByRole("button", { name: /^(关闭|Close)$/ }).click();
}

const preference = "周报用短句";
const day = { task: "周报哪天发？", answer: "周五。" };
const hour = {
  task: "换成英文，几点发？",
  commands: [["preferences", "set", JSON.stringify({ locale: "en" })]],
  answer: "At noon.",
};
const style = {
  task: "How should I write it?",
  answer: "Use short sentences.",
  rotated: true,
  core: { shared: [], personal: [preference] },
};
agentTest(
  "execution consent gates teammate context, persists across reload and requires approval again after revoke",
  [day, hour, style],
  async ({ page, send, settled, snapshot, reload, trace }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const key = `cobo-agent-v2:${(await snapshot()).viewer.id}`;
    const consent = () => page.evaluate((name) => localStorage.getItem(name), key);
    const dialog = page.getByRole("dialog");
    const close = () => dialog.getByRole("button", { name: /^(关闭|Close)$/ }).click();
    const details = () =>
      page.getByRole("button", { name: /^(成员详情|Teammate details) · CoS$/ }).click();
    const context = dialog.getByRole("radio", { name: /^(上下文|Context)$/ });
    const field = page.getByRole("textbox", { name: /^(消息|Message)$/ });
    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST") posts.push(new URL(request.url()).pathname);
    });
    async function checkAccess(granted: boolean) {
      await expect(page.locator(".compose-area")).toHaveText(await field.inputValue());
      await expect(page.getByRole("main")).not.toContainText(
        /已授权|首次执行前|Teammates can run commands|allow command and file access/,
      );
      expect(await consent()).toBe(granted ? "yes" : null);
      await details();
      await expect(dialog).toBeVisible();
      await expect(context).toHaveCount(granted ? 1 : 0);
      await expect(resetButton(page)).toHaveCount(0);
      await close();
    }
    async function decline(task: string, prompt: RegExp) {
      const before = [...posts];
      await field.fill(task);
      const declined = page.waitForEvent("dialog");
      page.once("dialog", (confirmation) => confirmation.dismiss());
      await page.getByRole("button", { name: /^(发送|Send)$/ }).click();
      const confirmation = await declined;
      expect(confirmation.type()).toBe("confirm");
      expect(confirmation.message()).toMatch(prompt);
      await expect(field).toHaveValue(task);
      await checkAccess(false);
      expect(posts).toEqual(before);
    }

    await checkAccess(false);
    await decline(day.task, /^允许所有成员在你的专属工作区执行命令/);
    expect((await snapshot()).thread).toEqual([]);
    const firstPrompt = page.waitForEvent("dialog");
    await settled(await send(day.task));
    expect((await firstPrompt).message()).toMatch(/^允许所有成员/);
    await checkAccess(true);
    await reload();
    await checkAccess(true);
    await settled(await send(hour.task));
    await expect(messages(page)).toHaveText([day.answer, hour.answer]);
    await checkAccess(true);
    await details();
    const memory = dialog.getByRole("radio", { name: "Memory" });
    await expect(memory).toBeChecked();
    await expect(dialog.locator(".panel-notes .empty")).toHaveText("No memories yet");
    await dialog.getByRole("button", { name: "Add memory" }).click();
    const note = dialog.getByRole("textbox", { name: "Add memory" });
    await expect(note).toHaveAccessibleDescription(/Don’t save passwords/);
    await note.fill(preference);
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.getByRole("article")).toHaveText(new RegExp(preference));
    await context.check();
    await expect(dialog.getByRole("article")).toHaveCount(0);
    await expect(resetButton(page)).toHaveAccessibleDescription("CoS");
    await memory.check();
    await expect(dialog.locator(".note")).toHaveText(preference);
    await context.check();
    const saved = await snapshot();
    expect(saved.memory).toMatchObject([{ botId: "cos", text: preference }]);
    await confirmReset(page, saved, "cos");
    await reload();
    await expect(messages(page)).toHaveText([day.answer, hour.answer]);
    await openSettings(page);
    await dialog.getByRole("button", { name: "Revoke task access in this browser" }).click();
    await expect(resetButton(page)).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: /Revoke/ })).toHaveCount(0);
    await close();
    await decline(style.task, /^Allow all teammates to run commands/);
    await expect(messages(page)).toHaveText([day.answer, hour.answer]);
    page.once("dialog", (confirmation) => confirmation.accept());
    const renewed = page.waitForEvent("dialog");
    const before = await settled(await send(style.task));
    expect((await renewed).message()).toMatch(/^Allow all teammates to run commands/);
    expect(before.thread).toHaveLength(6);
    expect(before.thread.slice(0, 4)).toEqual(saved.thread);
    expect(before.memory).toEqual(saved.memory);
    const prompts = await trace();
    expect(prompts).toHaveLength(3);
    expect(prompts[1].sessionId).toBe(prompts[0].sessionId);
    expectDelta(prompts[1], hour.task);
    expect(prompts[2].sessionId).not.toBe(prompts[1].sessionId);
    await checkAccess(true);
  },
);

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
const remember = {
  task: "周报用什么风格？",
  answer: "短句。",
  core: { shared: [preference], personal: [] },
};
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
  [prepare, remember, android, newsletter, title, resume, confirm],
  async ({ page, workspace, send, settled, trace, reload }) => {
    const saved = await settled(await send(prepare.task));
    const guide = join(workspace, "AGENTS.md");
    const conventions = await readFile(guide, "utf8");
    expect(conventions).toContain("Shared team conventions");
    const file = join(workspace, "bots/cos/ROLE.md");
    await settled(await send(remember.task));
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
    const [start, prefs, a, b, last, recovered] = await trace();
    for (const prompt of [prefs, a, b, last]) expect(prompt.sessionId).toBe(start.sessionId);
    expect(start.envelope.roleVersion).toBeTruthy();
    expect(start.envelope.preferences).toBeUndefined();
    expect(prefs.envelope.roleVersion).toBe(start.envelope.roleVersion);
    expect(prefs.envelope.preferences).toEqual(remember.core);
    expect(b.envelope.preferences).toEqual(remember.core);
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
      ...line(4, android.task),
      before: [line(3, remember.answer)],
      after: [line(5, android.answer)],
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
    expectDelta(next, confirm.task);
    expect(await readFile(guide, "utf8")).toBe(conventions);
  },
);

agentTest(
  "a mounted v3 Mod without delta support keeps the complete assignment on every turn",
  [{ ...day, legacyMod: true }, confirm],
  async ({ send, settled, trace }) => {
    await settled(await send(day.task));
    await settled(await send(confirm.task));
    const [first, second] = await trace();
    expect(second.sessionId).toBe(first.sessionId);
    expect(first.envelope.bot.slug).toBe("cos");
    expect(second.envelope).toEqual({
      ...first.envelope,
      task: confirm.task,
      outputDir: expect.not.stringMatching(first.envelope.outputDir),
    });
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
      if (i > 0 && ids[i] === ids[i - 1]) expectDelta(prompts[i], lifecycle[i].task);
      else if (i === 0) {
        expect(envelope.bot.slug).toBe("cos");
        expect(envelope.bootstrap).toBeUndefined();
      } else {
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
    await openSettings(page);
    await expect(resetButton(page)).toHaveCount(0);
    await page.getByRole("button", { name: "关闭", exact: true }).click();
    const id = await send(ongoing.task);
    await openSettings(page);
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
          await expect(dialog).not.toContainText(explanation);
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
