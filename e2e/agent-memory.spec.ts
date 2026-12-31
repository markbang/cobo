import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { WorkbenchSnapshot } from "../packages/protocol/src";
import type { MemoryStep } from "../packages/server/test/agent-memory-fixture";

const button = (root: Page | Locator, name: string) =>
  root.getByRole("button", { name, exact: true });
const first = "我喜欢先看结论";
const second = "我习惯上午开会";
const fresh = "我偏好下午写作";
const personal = "复盘先列风险";
const edits: (MemoryStep & { answer: string })[] = [
  {
    task: `团队共享：请记住：${first}。团队共享：${second}。`,
    answer: "记住了。",
    tool: { action: "remember", text: first },
    pass: [second],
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
    pass: [first, second, fresh],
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

test("legacy Agent chats upgrade in place; CLI and read-only passes update open notes without reviving deletions", async ({
  page,
}) => {
  const dir = await mkdtemp(join(tmpdir(), "cobo-memory-"));
  const workspace = join(dir, "space");
  const db = join(dir, "cobo.sqlite");
  await mkdir(workspace);
  const server = spawn(
    "bun",
    ["packages/server/test/natural-fixture.ts", workspace, JSON.stringify(edits), db],
    {
      stdio: ["pipe", "pipe", "inherit"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    },
  );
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
    const disk = async (slug?: string) =>
      JSON.parse(
        await readFile(join(workspace, slug ? `bots/${slug}` : "", "memory/cobo.json"), "utf8"),
      );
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
    async function send({ task, answer }: (typeof edits)[number]) {
      await page.getByRole("textbox", { name: "消息" }).fill(task);
      await button(page, "发送").click();
      await expect(messages.locator("article.assistant").last().locator(".prose")).toHaveText(
        answer,
      );
      await expect(messages.getByRole("link", { name: /^下载 / })).toHaveCount(0);
    }

    let refreshes = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/workbench") refreshes++;
    });
    await send(edits[0]);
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
    await close();
    await button(page, "CoS").click();

    await send(edits[1]);
    await send(edits[2]);
    await open();
    await expect(note(first)).toHaveCount(0);
    await forget(second);
    await close();
    await send(edits[3]);
    await open();
    await expect(note(fresh)).toBeVisible();
    await expect(drawer.getByRole("article")).toHaveCount(1);
    const shared = await disk();
    expect(shared.entries).toMatchObject([{ text: fresh }]);
    expect(JSON.stringify(shared)).not.toContain(first);
    expect(JSON.stringify(shared)).not.toContain(second);
    await own();
    await forget(personal);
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
    expect(JSON.stringify(state)).not.toMatch(
      /Memory pass:|memorySessionId|old-cos|old-pm|cobo\.json/,
    );
    expect(await page.pageErrors()).toEqual([]);
  } finally {
    server.kill();
    await rm(dir, { recursive: true, force: true });
  }
});
