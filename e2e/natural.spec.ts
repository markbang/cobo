import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, test } from "@playwright/test";
import type { WorkbenchSnapshot } from "../packages/protocol/src";

const question = {
  task: "帮我核对一下，今天有几项安排？",
  beforeTool: "我先核对今天的日程。",
  afterTool: "今天有两项。",
  answer: "今天有两项。上午登记，下午复核。",
};
const csv = {
  task: "请写成 CSV 文件清单.csv",
  answer: "[file]",
  file: { name: "清单.csv", content: "时间,事项\n上午,登记\n下午,复核\n" },
};
const followUp = { task: "再核对一下，下午做什么？", answer: "下午复核。", lookup: true };
const thanks = { task: "谢谢", answer: "不客气！" };
const markdown = {
  task: "再写一份 Markdown 文件清单.md",
  answer: "[file]",
  file: { name: "清单.md", content: "# 今天的安排\n\n- 上午登记\n- 下午复核\n" },
};

test("native Agent streams across a tool call and delivers only requested files", async ({
  page,
}) => {
  const workspace = await mkdtemp(join(tmpdir(), "cobo-natural-"));
  const script = JSON.stringify([question, csv, followUp, markdown, thanks]);
  const server = spawn("bun", ["packages/server/test/natural-fixture.ts", workspace, script], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  try {
    const [origin] = await once(createInterface({ input: server.stdout }), "line");
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const events = page.waitForResponse(`${origin}/api/events`);
    page.once("dialog", (dialog) => dialog.accept());
    await page.goto(origin);
    expect((await events).headers()["content-type"]).toContain("text/event-stream");
    const messages = page.locator(".messages");
    const replies = messages.locator("article.assistant");
    const links = replies.getByRole("link", { name: /^下载 / });
    let replyId: string;
    let turns = 0;
    async function state(status: "streaming" | "complete") {
      const response = await page.request.get(`${origin}/api/workbench`);
      expect(response.ok()).toBe(true);
      const snapshot: WorkbenchSnapshot = await response.json();
      expect(snapshot.thread).toHaveLength(2 * turns);
      expect(snapshot.thread.at(-1)).toMatchObject({ id: replyId, role: "assistant", status });
      return snapshot;
    }
    async function send(task: string) {
      await page.getByRole("textbox", { name: "消息" }).fill(task);
      const sent = page.waitForResponse(`${origin}/api/messages`);
      await page.getByRole("button", { name: "发送", exact: true }).click();
      const response = await sent;
      expect(response.ok()).toBe(true);
      const initial: WorkbenchSnapshot = await response.json();
      expect(initial.agent).toBe(true);
      turns++;
      replyId = initial.thread.at(-1)!.id;
      expect(initial.thread.at(-1)).toMatchObject({
        role: "assistant",
        status: "streaming",
        parts: [],
      });
    }
    async function plain(answer: string, fileCount: number) {
      await expect(replies.last().locator(".prose")).toHaveText(answer);
      const snapshot = await state("complete");
      expect(snapshot.thread.at(-1)?.parts).toEqual([{ type: "markdown", text: answer }]);
      expect(snapshot.artifacts).toHaveLength(fileCount);
      await expect(links).toHaveCount(fileCount);
    }
    async function deliver({ task, file: { name, content } }: typeof csv, count: number) {
      await send(task);
      const card = replies.last();
      const label = `预览 ${name}`;
      const toggle = card.getByRole("button", { name: label, exact: true });
      await expect(toggle).toBeVisible();
      await expect(links).toHaveCount(count);
      await expect(messages).not.toContainText(/\[file\]|\[answer\]|PRIVATE_TOOL/);
      const snapshot = await state("complete");
      expect(snapshot.artifacts).toHaveLength(count);
      expect(snapshot.thread.at(-1)?.parts).toMatchObject([
        { type: "interaction", spec: { component: { kind: "artifact", title: name } } },
      ]);
      const paths = await readdir(workspace, { recursive: true, withFileTypes: true });
      expect(paths.filter((entry) => entry.isFile())).toHaveLength(initialFiles.length + count);
      const file = paths.find((entry) => entry.name === name)!;
      const bytes = Buffer.from(content);
      expect(await readFile(join(file.parentPath, name))).toEqual(bytes);
      const preview = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/preview"));
      await toggle.click();
      const response = await preview;
      expect(response.ok()).toBe(true);
      expect(response.headers()["x-cobo-preview"]).toBe(
        name.endsWith(".csv") ? "code" : "markdown",
      );
      expect(await response.body()).toEqual(bytes);
      const region = card.getByRole("region", { name: label, exact: true });
      if (name.endsWith(".csv")) {
        await expect(region.locator("pre code")).toHaveText(content);
      } else {
        await expect(region.getByRole("heading", { name: "今天的安排" })).toBeVisible();
        await expect(region.getByRole("listitem")).toHaveText(["上午登记", "下午复核"]);
      }
      const downloaded = page.waitForEvent("download");
      await card.getByRole("link", { name: `下载 ${name}` }).click();
      const download = await downloaded;
      expect(download.suggestedFilename()).toBe(name);
      expect(await readFile(await download.path())).toEqual(bytes);
    }

    async function workspaceFiles() {
      const paths = await readdir(workspace, { recursive: true, withFileTypes: true });
      return paths
        .filter((entry) => entry.isFile())
        .map((file) => join(file.parentPath, file.name))
        .sort();
    }
    const initialFiles = await workspaceFiles();
    expect(initialFiles).toEqual([
      join(workspace, "bots/cos/memory/cobo.json"),
      join(workspace, "bots/pm/memory/cobo.json"),
      join(workspace, "memory/cobo.json"),
    ]);
    await send(question.task);
    await expect(replies.getByText(question.beforeTool, { exact: true })).toBeVisible();
    expect((await state("streaming")).artifacts).toEqual([]);
    await page.screenshot({ path: test.info().outputPath("before-tool.png") });
    server.stdin.write("tool\n");
    await expect(replies.getByText(question.afterTool, { exact: true })).toBeVisible();
    expect((await state("streaming")).artifacts).toEqual([]);
    await expect(messages).not.toContainText("PRIVATE_TOOL");
    await page.screenshot({ path: test.info().outputPath("after-tool.png") });
    server.stdin.write("finish\n");
    await plain(question.answer, 0);
    expect(await workspaceFiles()).toEqual(initialFiles);

    async function askAfterFile({ task, answer }: typeof thanks, count: number) {
      const previous = await readdir(workspace, { recursive: true });
      await send(task);
      await plain(answer, count);
      expect(await readdir(workspace, { recursive: true })).toEqual(previous);
    }
    await deliver(csv, 1);
    await askAfterFile(followUp, 1);
    await deliver(markdown, 2);
    await askAfterFile(thanks, 2);
    expect(await page.pageErrors()).toEqual([]);
  } finally {
    server.kill();
    await rm(workspace, { recursive: true, force: true });
  }
});
