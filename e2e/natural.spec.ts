import { createHash } from "node:crypto";
import { appendFile, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { agentTest, expectDelta } from "./parity";

const question = {
  task: "帮我核对一下，今天有几项安排？",
  opening: "我先核对今天的日程。",
  answer: "今天有两项。上午登记，下午复核。",
};
const csv = {
  task: "请写成 CSV 文件清单.csv",
  file: { name: "清单.csv", content: "时间,事项\n上午,登记\n下午,复核\n" },
};
const followUp = { task: "再核对一下，下午做什么？", answer: "下午复核。" };
const thanks = { task: "谢谢", answer: "不客气！" };
const markdown = {
  task: "再写一份 Markdown 文件清单.md",
  file: { name: "清单.md", content: "# 今天的安排\n\n- 上午登记\n- 下午复核\n" },
};

agentTest(
  "native Agent delivers two complete CLI replies mid-turn and files only on request",
  [question, csv, followUp, markdown, thanks],
  async ({ page, workspace, send, advance, snapshot, settled, trace }) => {
    const messages = page.locator(".messages");
    const replies = messages.locator("article.assistant");
    const files = replies.locator(".artifact");
    const links = replies.getByRole("link", { name: /^下载/ });
    const markdownReply = (text: string) => ({
      role: "assistant",
      status: "complete",
      parts: [{ type: "markdown", text }],
    });
    async function plain(userId: string, answer: string, fileCount: number) {
      await expect(replies.last().locator(".prose")).toHaveText(answer);
      const state = await settled(userId);
      expect(state.thread.at(-1)).toMatchObject(markdownReply(answer));
      expect(state.artifacts).toHaveLength(fileCount);
      await expect(files).toHaveCount(fileCount);
      await expect(links).toHaveCount(0);
    }
    async function deliver({ task, file: { name, content } }: typeof csv, count: number) {
      const preview = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/preview"));
      const id = await send(task);
      const card = replies.last();
      const open = card.getByRole("button", { name: `打开 ${name}`, exact: true });
      await expect(open).toBeVisible();
      await expect(files).toHaveCount(count);
      await expect(links).toHaveCount(0);
      await expect(messages).not.toContainText(/\[file\]|\[answer\]|PRIVATE_TOOL/);
      const state = await settled(id);
      expect(state.artifacts).toHaveLength(count);
      expect(state.thread.at(-1)?.parts).toMatchObject([
        { type: "interaction", spec: { component: { kind: "artifact", title: name } } },
      ]);
      const paths = await readdir(workspace, { recursive: true, withFileTypes: true });
      expect(paths.filter((entry) => entry.isFile())).toHaveLength(installedFiles.length + count);
      const file = paths.find((entry) => entry.name === name)!;
      const bytes = Buffer.from(content);
      expect(await readFile(join(file.parentPath, name))).toEqual(bytes);
      const response = await preview;
      const { id: messageId, parts } = state.thread.at(-1)!;
      const part = parts[0];
      if (part.type !== "interaction" || part.spec.component.kind !== "artifact")
        throw new Error("Expected a delivered artifact");
      const delivery = (await trace()).at(-1)!;
      expectDelta(delivery, task);
      expect(file.parentPath).toBe(join(workspace, delivery.envelope.outputDir));
      expect(part.spec.component.artifactId).toBe(delivery.artifactId);
      const path = `/api/artifacts/${part.spec.component.artifactId}`;
      const query = new URLSearchParams({ messageId, blockId: part.blockId });
      expect(response.url()).toBe(`${new URL(page.url()).origin}${path}/preview?${query}`);
      expect(response.ok()).toBe(true);
      expect(response.headers()["x-cobo-preview"]).toBe(
        name.endsWith(".csv") ? "code" : "markdown",
      );
      expect(await response.body()).toEqual(bytes);
      const excerpt = card.getByRole("region", { name: `预览 ${name}`, exact: true });
      await expect(excerpt).toContainText("下午");
      await open.click();
      const drawer = page.getByRole("dialog", { name, exact: true });
      const region = drawer.getByRole("region", { name: "预览", exact: true });
      if (name.endsWith(".csv")) {
        await expect(region.locator("pre code")).toHaveText(content);
      } else {
        await expect(region.getByRole("heading", { name: "今天的安排" })).toBeVisible();
        await expect(region.getByRole("listitem")).toHaveText(["上午登记", "下午复核"]);
      }
      const link = drawer.getByRole("link", { name: "下载", exact: true });
      await expect(link).toHaveAttribute("href", `${path}?${query}`);
      const downloaded = page.waitForEvent("download");
      await link.click();
      const download = await downloaded;
      expect(download.suggestedFilename()).toBe(name);
      expect(await readFile(await download.path())).toEqual(bytes);
      await drawer.getByRole("button", { name: "关闭" }).click();
      await expect(drawer).toHaveCount(0);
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
    const id = await send(question.task);
    const busy = { id, role: "user", status: "streaming" };
    await expect(replies.locator(".prose")).toHaveText([question.opening]);
    const first = await snapshot();
    expect(first.thread).toMatchObject([busy, markdownReply(question.opening)]);
    expect(first.artifacts).toEqual([]);
    await page.screenshot({ path: test.info().outputPath("first-delivery.png") });
    advance("continue");
    await expect(replies.locator(".prose")).toHaveText([question.opening, question.answer]);
    await expect(messages.getByRole("article", { name: "CoS", exact: true })).toHaveCount(2);
    await expect(replies.locator(".byline, time")).toHaveCount(0);
    await expect(page.locator(".starters")).toHaveCount(0);
    const second = await snapshot();
    expect(second.thread).toMatchObject([busy, first.thread[1], markdownReply(question.answer)]);
    expect(second.artifacts).toEqual([]);
    await page.getByRole("textbox", { name: "消息" }).fill(csv.task);
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
    await page.screenshot({ path: test.info().outputPath("second-delivery.png") });
    advance("finish");
    const completed = await settled(id);
    expect(completed.thread).toEqual([
      { ...first.thread[0], status: "complete" },
      ...second.thread.slice(1),
    ]);
    await expect(files).toHaveCount(0);
    await expect(links).toHaveCount(0);
    const system = ".agents/SYSTEM.md";
    const rolePath = "bots/cos/ROLE.md";
    const guide = join(workspace, "AGENTS.md");
    const installedFiles = [
      join(workspace, system),
      guide,
      join(workspace, rolePath),
      ...initialFiles,
    ];
    expect(await workspaceFiles()).toEqual(installedFiles);
    const conventions = await readFile(guide, "utf8");
    expect(conventions).toContain("Shared team conventions");
    const custom = "\nUse full project names.\n";
    await appendFile(guide, custom);
    const role = await readFile(join(workspace, rolePath), "utf8");
    const bot = completed.bots!.find((member) => member.slug === "cos")!;
    expect(role).toContain(bot.instructions);
    expect(role).toContain(bot.antiJobs);
    const [prompt] = await trace();
    expect(prompt.compactFirst).toBe(false);
    expect(prompt.envelope).toEqual({
      delivery: "cli",
      bot: { slug: "cos", name: bot.name },
      rolePath,
      roleVersion: createHash("sha256").update(role).digest("hex"),
      statePath: "bots/cos/STATE.md",
      task: question.task,
      outputDir: expect.stringMatching(/^bots\/cos\/deliverables\/[a-f0-9-]{36}$/),
    });
    expect(await readFile(join(workspace, system))).toEqual(
      await readFile(join("packages/cobo-cli/platform-mod", system)),
    );

    async function askAfterFile({ task, answer }: typeof thanks, count: number) {
      const previous = await readdir(workspace, { recursive: true });
      await plain(await send(task), answer, count);
      expect(await readdir(workspace, { recursive: true })).toEqual(previous);
    }
    await deliver(csv, 1);
    await askAfterFile(followUp, 1);
    await deliver(markdown, 2);
    await askAfterFile(thanks, 2);
    await expect(replies).toHaveCount(6);
    expect((await snapshot()).thread).toHaveLength(11);
    expect(await readFile(guide, "utf8")).toBe(conventions + custom);
    const prompts = await trace();
    expect(prompts).toHaveLength(5);
    expect(prompts[0]).toEqual(prompt);
    for (const [i, step] of [csv, followUp, markdown, thanks].entries()) {
      const next = prompts[i + 1];
      expect(next.sessionId).toBe(prompt.sessionId);
      expect(next.compactFirst).toBe(false);
      expectDelta(next, step.task);
    }
  },
);

const silent = { task: "没有变化就不用回复。" };
const interrupted = { task: "再核查一次。", failed: true };
agentTest(
  "silent and interrupted turns settle on the user item without surfacing private notes",
  [silent, interrupted, thanks],
  async ({ page, send, settled }) => {
    const replies = page.locator(".messages article.assistant");
    const first = await send(silent.task);
    const quiet = await settled(first);
    expect(quiet.thread).toMatchObject([{ id: first, role: "user", status: "complete" }]);
    await expect(replies).toHaveCount(0);
    const second = await send(interrupted.task);
    const failed = await settled(second, "failed");
    expect(failed.thread).toMatchObject([
      quiet.thread[0],
      { id: second, role: "user", status: "failed" },
    ]);
    await expect(page.locator(".messages article.user").last().getByRole("alert")).toContainText(
      "中断",
    );
    await expect(replies).toHaveCount(0);
    const recovered = await settled(await send(thanks.task));
    expect(recovered.thread).toHaveLength(4);
    expect(recovered.artifacts).toEqual([]);
    await expect(replies.locator(".prose")).toHaveText([thanks.answer]);
  },
);
