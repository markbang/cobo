import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { WorkbenchSnapshot } from "../packages/protocol/src";
import { createCoboClient } from "../packages/sdk/src";
import type { MemoryStep } from "../packages/server/test/agent-memory-fixture";
import type { PromptTrace } from "../packages/server/test/natural-fixture";
import { expectDelta } from "./parity";

const button = (root: Page | Locator, name: string) =>
  root.getByRole("button", { name, exact: true });
const first = "我喜欢先看结论";
const second = "我习惯上午开会";
const fresh = "我偏好下午写作";
const personal = "复盘先列风险";
type Step = MemoryStep & { answer: string };
const edits: Step[] = [
  {
    task: `团队共享：请记住：${first}。团队共享：${second}。`,
    answer: "记住了。",
    tool: { action: "remember", text: first },
    pass: [{ scope: "shared", text: second }],
  },
  {
    task: "按我的偏好，复盘怎么安排？",
    answer: "上午复盘，先说结论和风险。",
    core: { shared: [first, second], personal: [personal] },
  },
  { task: `请忘掉：${first}。`, answer: "已经忘掉了。", tool: { action: "forget", text: first } },
  {
    task: `团队共享：${first}。团队共享：${second}。团队共享：${fresh}。`,
    answer: "好的。",
    core: { shared: [], personal: [personal] },
    pass: [first, second, fresh].map((text) => ({ scope: "shared", text })),
  },
];

function bindings(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT slug, main_session_id AS main, memory_session_id AS memory FROM bots ORDER BY slug",
      )
      .all();
  } finally {
    db.close();
  }
}

async function start(script: Step[], legacy = false) {
  const dir = await mkdtemp(join(tmpdir(), "cobo-memory-"));
  const workspace = join(dir, "space");
  const db = join(dir, "cobo.sqlite");
  await mkdir(workspace);
  const server = spawn(
    "bun",
    [
      "packages/server/test/natural-fixture.ts",
      workspace,
      JSON.stringify(script),
      ...(legacy ? [db] : []),
    ],
    {
      stdio: ["pipe", "pipe", "inherit"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    },
  );
  const disk = async (slug?: string) =>
    JSON.parse(
      await readFile(join(workspace, slug ? `bots/${slug}` : "", "memory/cobo.json"), "utf8"),
    );
  return { dir, db, server, disk };
}

const privateData =
  /PRIVATE_|Memory pass:|(?:space|session|turn|worker)Id|old-cos|old-pm|personal-alice|cobo\.json|COHUB_|\.cohub|\.agents|\/workspace\/|\/mods\//i;

async function send(page: Page, { task, answer, tool }: Step) {
  const origin = new URL(page.url()).origin;
  await page.getByRole("textbox", { name: "消息" }).fill(task);
  const sent = page.waitForResponse(`${origin}/api/messages`);
  await button(page, "发送").click();
  const response = await sent;
  expect(response.ok()).toBe(true);
  const initial: WorkbenchSnapshot = await response.json();
  const index = initial.thread.length - 1;
  const user = initial.thread[index];
  expect(initial.agent).toBe(true);
  expect(user).toMatchObject({
    role: "user",
    botId: "cos",
    status: "streaming",
    parts: [{ type: "markdown", text: task }],
  });
  expect(JSON.stringify(initial)).not.toMatch(privateData);

  // Replay from the POST cursor to inspect even transient frames without refreshing the panel.
  const client = createCoboClient({ origin });
  const reply = {
    role: "assistant",
    botId: "cos",
    status: "complete",
    parts: [{ type: "markdown", text: answer }],
  };
  let cursor = initial.cursor;
  let delivered = false;
  let completed = false;
  for await (const state of client.watch(initial, AbortSignal.timeout(10_000))) {
    expect(state.cursor).toBe(++cursor);
    expect(state.notifications).toEqual([]);
    expect(JSON.stringify(state)).not.toMatch(privateData);
    const current = state.thread[index];
    const replies = state.thread.slice(index + 1);
    expect(current).toMatchObject({ id: user.id, role: "user", parts: user.parts });
    if (replies.length) {
      expect(replies).toMatchObject([reply]);
      if (tool) {
        const entries = state.memory.filter((entry) => entry.text === tool.text);
        if (tool.action === "forget") expect(entries).toEqual([]);
        else {
          expect(entries).toHaveLength(1);
          expect(entries[0].botId).toBe(tool.action === "learn" ? "cos" : undefined);
        }
      }
      if (current.status === "streaming") delivered = true;
    }
    if (current.status === "complete") {
      expect(replies).toMatchObject([reply]);
      completed = true;
      break;
    }
    expect(current.status).toBe("streaming");
  }
  expect({ delivered, completed }).toEqual({ delivered: true, completed: true });
  const messages = page.locator(".messages");
  await expect(messages.locator("article.assistant").last().locator(".prose")).toHaveText(answer);
  await expect(messages).not.toContainText(privateData);
  await expect(messages.getByRole("link", { name: /^下载 / })).toHaveCount(0);
}

test("a scheduling question gets one CLI reply while a silent pass saves the routine for the next turn", async ({
  page,
}) => {
  const routine = "我每周三下午固定带团队复盘";
  const question: Step = {
    task: `${routine}，帮我排下周日程？`,
    answer: "周一对齐目标，周三下午团队复盘，周五验收。",
    pass: [{ scope: "personal", text: routine }],
  };
  const clientHours = "我习惯下午见客户";
  const suggestion = "周三下午有团队复盘，建议改约周四。";
  const followUp: Step = {
    task: `${clientHours}。周三下午适合约客户吗？`,
    answer: suggestion,
    tool: { action: "learn", text: clientHours },
    core: { shared: [], personal: [routine] },
  };
  const { dir, server, disk } = await start([question, followUp]);
  try {
    const [origin] = await once(createInterface({ input: server.stdout }), "line");
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const events = page.waitForResponse(`${origin}/api/events`);
    const dialogs: string[] = [];
    page.on("dialog", (dialog) => {
      dialogs.push(dialog.message());
      return dialog.accept();
    });
    await page.goto(origin);
    expect((await events).headers()["content-type"]).toContain("text/event-stream");
    const replies = page.locator(".messages article.assistant");
    await send(page, question);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(dialogs).toEqual([expect.stringMatching(/^允许所有成员在你的专属工作区执行命令/)]);
    await expect(replies).toHaveCount(1);
    expect((await disk("cos")).entries).toEqual([]);
    await button(page, "记忆").click();
    const drawer = page.getByRole("dialog", { name: "记忆" });
    await drawer.getByRole("radio", { name: /CoS/ }).check();
    await expect(drawer.getByRole("article")).toHaveCount(0);
    const requests: string[] = [];
    page.on("request", (request) => requests.push(new URL(request.url()).pathname));
    server.stdin.write("pass\n");
    await expect(drawer.getByRole("article").locator(".note")).toHaveText([routine]);
    expect(requests).not.toContain("/api/workbench");
    expect((await disk("cos")).entries).toMatchObject([{ text: routine }]);
    expect((await disk()).entries).toEqual([]);
    await button(drawer, "关闭").click();
    await expect(replies).toHaveCount(1);
    await expect(replies.locator(".prose")).toHaveText([question.answer]);
    await send(page, followUp);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(dialogs).toHaveLength(1);
    expect((await disk("cos")).entries).toMatchObject([{ text: routine }, { text: clientHours }]);
    expect((await disk()).entries).toEqual([]);
    await button(page, "记忆").click();
    await drawer.getByRole("radio", { name: /CoS/ }).check();
    await expect(drawer.getByRole("article").filter({ hasText: clientHours })).toBeVisible();
    expect(requests).not.toContain("/api/workbench");
    await button(drawer, "关闭").click();
    await expect(replies).toHaveCount(2);
    await expect(page.locator(".messages")).not.toContainText(
      /记忆|记住|已保存|Memory pass:|cobo\.json/,
    );
    await expect(replies.getByRole("link")).toHaveCount(0);
    const state: WorkbenchSnapshot = await (
      await page.request.get(`${origin}/api/workbench`)
    ).json();
    expect(state.thread).toHaveLength(4);
    expect(
      state.thread.filter(({ role }) => role === "assistant").map(({ parts }) => parts),
    ).toEqual([
      [{ type: "markdown", text: question.answer }],
      [{ type: "markdown", text: suggestion }],
    ]);
    expect(state.thread.every((item) => item.status === "complete")).toBe(true);
    expect(JSON.stringify(state)).not.toMatch(privateData);
    expect(state.notifications).toEqual([]);
    expect(state.artifacts).toEqual([]);
    expect(state.memory).toMatchObject([
      { botId: "cos", text: routine },
      { botId: "cos", text: clientHours },
    ]);
    expect(await page.pageErrors()).toEqual([]);
  } finally {
    server.kill();
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy Agent chats upgrade in place; CLI and read-only passes update open notes without reviving deletions", async ({
  page,
}) => {
  const { dir, db, server, disk } = await start(edits, true);
  try {
    const [origin] = await once(createInterface({ input: server.stdout }), "line");
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(bindings(db)).toEqual([
      { slug: "cos", main: "old-cos", memory: null },
      { slug: "editor", main: null, memory: null },
      { slug: "pm", main: "old-pm", memory: null },
    ]);
    const events = page.waitForResponse(`${origin}/api/events`);
    page.once("dialog", (dialog) => dialog.accept());
    await page.goto(origin);
    expect((await events).headers()["content-type"]).toContain("text/event-stream");
    const messages = page.locator(".messages");
    await expect(messages).toContainText("旧会话的周报已核对。");
    await expect(button(page, "校对员")).toBeVisible();
    await button(page, "PM").click();
    await expect(messages).toContainText("旧项目的验收已完成。");
    await button(page, "CoS").click();
    const upgraded = bindings(db);
    expect(upgraded).toMatchObject([{ main: "old-cos" }, { slug: "editor" }, { main: "old-pm" }]);
    const sessions = upgraded.flatMap(({ main, memory }) => [main, memory]);
    expect(sessions.every(Boolean)).toBe(true);
    expect(new Set(sessions).size).toBe(6);

    const drawer = page.getByRole("dialog", { name: "记忆" });
    const open = () => button(page, "记忆").click();
    const close = () => button(drawer, "关闭").click();
    const own = () => drawer.getByRole("radio", { name: /CoS/ }).check();
    const note = (text: string) => drawer.getByRole("article").filter({ hasText: text });
    async function save(text: string, old?: string) {
      if (old) await button(note(old), "编辑").click();
      else await button(drawer, "添加记忆").click();
      await drawer.getByRole("textbox").fill(text);
      await button(drawer, "保存").click();
      await expect(note(text)).toBeVisible();
    }
    async function forget(text: string) {
      await button(note(text), "忘记").click();
      await button(note(text), "确认忘记").click();
      await expect(note(text)).toHaveCount(0);
    }

    let refreshes = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/workbench") refreshes++;
    });
    await send(page, edits[0]);
    await open();
    await expect(note(first)).toBeVisible();
    await expect(note(second)).toHaveCount(0);
    expect((await disk()).entries).toMatchObject([{ text: first }]);
    // Only release the Memory Chat response once the foreground tool result is visible.
    server.stdin.write("pass\n");
    await expect(note(second)).toBeVisible();
    expect(refreshes).toBe(0);
    expect((await disk()).entries).toMatchObject([{ text: first }, { text: second }]);
    await page.screenshot({
      path: test.info().outputPath("memory-after-pass.png"),
      animations: "disabled",
    });

    await save("周报周一发");
    await save("周报周二发", "周报周一发");
    expect((await disk()).entries.at(-1)).toMatchObject({ text: "周报周二发" });
    await own();
    await save("复盘先列计划");
    await save(personal, "复盘先列计划");
    expect((await disk("cos")).entries).toMatchObject([{ text: personal }]);
    await page.reload();
    await open();
    await expect(note("周报周二发")).toBeVisible();
    await expect(note(personal)).toHaveCount(0);
    await forget("周报周二发");
    await own();
    await expect(note(personal)).toBeVisible();
    await close();
    await button(page, "PM").click();
    await open();
    await expect(note(second)).toBeVisible();
    await drawer.getByRole("radio", { name: /PM/ }).check();
    await expect(note(personal)).toHaveCount(0);
    const pmNote = "项目复盘先核对里程碑";
    await save(pmNote);
    expect((await disk("pm")).entries).toMatchObject([{ text: pmNote }]);
    await close();
    async function checkPersonal(name: string, text: string) {
      await button(page, `成员详情 · ${name}`).click();
      const details = page.getByRole("dialog", { name: "成员详情" });
      await expect(details.getByRole("radio", { name: "记忆" })).toBeChecked();
      await expect(details.locator(".note")).toHaveText([text]);
      await button(details, "关闭").click();
    }
    await checkPersonal("PM", pmNote);
    await button(page, "CoS").click();
    await checkPersonal("CoS", personal);

    await send(page, edits[1]);
    await send(page, edits[2]);
    await open();
    await expect(note(first)).toHaveCount(0);
    await forget(second);
    await close();
    await send(page, edits[3]);
    const prompts: PromptTrace[] = JSON.parse(await readFile(join(dir, "prompts.json"), "utf8"));
    expect(prompts).toHaveLength(edits.length);
    for (const { sessionId, envelope } of prompts) {
      expect(sessionId).toBe("old-cos");
      expect(envelope).not.toHaveProperty("memory");
      expect(envelope).not.toHaveProperty("bootstrap");
    }
    expect(prompts[1].envelope.preferences).toEqual({
      shared: [second, first],
      personal: [personal],
    });
    expectDelta(prompts[2], edits[2].task);
    expect(prompts[3].envelope.preferences).toEqual({ shared: [], personal: [personal] });
    await open();
    await expect(note(fresh)).toBeVisible();
    await expect(drawer.getByRole("article")).toHaveCount(1);
    const shared = await disk();
    expect(shared.entries).toMatchObject([{ text: fresh }]);
    expect(JSON.stringify(shared)).not.toContain(first);
    expect(JSON.stringify(shared)).not.toContain(second);
    await own();
    await expect(note(pmNote)).toHaveCount(0);
    await forget(personal);
    await close();
    await button(page, "PM").click();
    await open();
    await drawer.getByRole("radio", { name: /PM/ }).check();
    await forget(pmNote);
    await page.reload();
    await open();
    await expect(note(fresh)).toBeVisible();
    await own();
    await expect(drawer.getByRole("article")).toHaveCount(0);
    expect((await disk("cos")).entries).toEqual([]);
    expect(bindings(db)).toEqual(upgraded);
    const state: WorkbenchSnapshot = await (
      await page.request.get(`${origin}/api/workbench`)
    ).json();
    expect(state.thread).toHaveLength(2 + edits.length * 2);
    expect(state.thread.every((item) => item.status === "complete")).toBe(true);
    expect(state.bots).toContainEqual(
      expect.objectContaining({ slug: "editor", name: "校对员", instructions: "检查错别字。" }),
    );
    expect(state.artifacts).toEqual([]);
    expect(state.memory).toMatchObject([{ text: fresh }]);
    expect(JSON.stringify(state)).not.toMatch(privateData);
    expect(await page.pageErrors()).toEqual([]);
  } finally {
    server.kill();
    await rm(dir, { recursive: true, force: true });
  }
});
