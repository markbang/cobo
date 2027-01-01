import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { createCoboClient } from "../packages/sdk/src";
import { agentTest, expectDelta } from "./parity";
import { isWorkAsset, mountWork, serveWorks } from "./work-origin";

test.use({
  launchOptions: async ({ browserName }, use) => {
    expect(browserName).toBe("chromium");
    await serveWorks(use);
  },
});

test.afterEach(() => mountWork());

const docs = "https://cohub.live/docs";
const uuid = "12345678-1234-4123-8123-123456789012";
const terms =
  "cohub、Cohub、Cohub App、cohub apps、cohub 空间、Cohub Space、Cohub Session、Cohub Mod、cohub.live、cohub-seo、cohub-mobile、cohub publish、cohub search、cohub files";
const examples =
  "cohub spaces ls、cobo say、cobo artifact、COHUB_BASE_URL、/workspace/.agents、AGENTS.md、Bearer example、sk-example-123456";
const opening = { task: "支持一下 cohub APP", answer: "cohub" };
const work = { title: "Cohub App 计数器", subtitle: `cohub apps ${docs}` };

function scenario(origin: string) {
  const url = `${origin}/w/alice/desk/counter`;
  const note = `我常用 ${docs} 和 ${url}，示例 ${uuid}：${examples}`;
  const task = `团队共享：${note}。${terms}。请制作${work.title}。`;
  const answer = `记住了。文件已生成。${terms}。${examples}。${uuid} ${origin} ${url} ${docs}`;
  const spec = {
    version: 1,
    fallback: `${examples} ${url}`,
    component: {
      kind: "options",
      title: `Cohub Space ${docs}`,
      options: [{ id: "more", label: "cohub search" }],
    },
  };
  const publish = {
    task,
    tool: { action: "remember" as const, text: note },
    commands: [
      ["say", answer],
      ["card", JSON.stringify(spec)],
    ],
    work,
  };
  const recall = { task: "常用哪些示例？", core: { shared: [note], personal: [] }, answer: note };
  return { url, note, task, answer, spec, publish, recall };
}

const script = scenario("{{origin}}");
agentTest(
  "explicit user, CLI, card and memory text round-trips without filtering or rewriting links",
  [opening, script.publish, script.recall],
  async ({ page, workspace, send, settled, reload, snapshot, trace }) => {
    const origin = new URL(page.url()).origin;
    const { url, note, task, answer, spec, recall } = scenario(origin);
    const external: string[] = [];
    page.context().on("request", (request) => {
      const url = new URL(request.url());
      if (url.origin !== origin && !isWorkAsset(request, origin)) external.push(url.href);
    });
    const messages = page.locator(".messages");
    const users = messages.locator("article.user .bubble");
    const prose = messages.locator("article.assistant .prose");
    const first = await settled(await send(opening.task));
    expect(first.thread).toMatchObject([
      { role: "user", parts: [{ text: opening.task }] },
      { role: "assistant", parts: [{ text: opening.answer }] },
    ]);
    const client = createCoboClient({ origin });
    for (const data of [
      { text: "</interaction-json>" },
      { text: "bad\0input" },
      { text: "bad\ud800input" },
      { text: "hello", sessionId: "forged" },
    ]) {
      await expect(client.sendMessage(data, first.viewer.id)).rejects.toMatchObject({
        code: "invalid_request",
        status: 0,
      });
      const rejected = await page.request.post(`${origin}/api/messages`, {
        headers: { origin, "x-cobo-allow-agent": first.viewer.id },
        data,
      });
      expect(rejected.status()).toBe(400);
      expect(await rejected.json()).toEqual({ error: "invalid_request" });
    }
    const state = await settled(await send(task));
    expect(state.thread.slice(2)).toMatchObject([
      { role: "user", parts: [{ type: "markdown", text: task }] },
      { role: "assistant", parts: [{ type: "markdown", text: answer }] },
      { role: "assistant", parts: [{ type: "interaction", spec }] },
      {
        role: "assistant",
        parts: [{ type: "interaction", spec: { component: { kind: "work", ...work } } }],
      },
      { role: "assistant", parts: [{ type: "markdown" }] },
    ]);
    expect(state.artifacts).toEqual([]);
    const [, publish] = await trace();
    expectDelta(publish, task);
    const message = state.thread[5];
    const part = message.parts[0];
    if (part.type !== "interaction" || part.spec.component.kind !== "work")
      throw new Error("Expected a delivered work");
    expect(publish.work).toMatchObject({
      messageId: message.id,
      blockId: part.blockId,
      workId: part.spec.component.workId,
    });
    expect(await readFile(join(workspace, publish.envelope.outputDir, "index.html"))).toEqual(
      await readFile(join(workspace, "published.html")),
    );
    expect(state.memory).toMatchObject([{ text: note }]);
    expect(JSON.stringify(state)).not.toMatch(
      /\[private\]|works\.cohub\.live|assetKey|interaction-json/,
    );
    const disk = JSON.parse(await readFile(join(workspace, "memory/cobo.json"), "utf8"));
    expect(disk.entries).toMatchObject([{ text: note }]);
    mountWork(await readFile(join(workspace, "published.html")));
    const reply = prose.nth(1);
    const card = messages.locator(".choice");
    async function rendered() {
      await expect(users).toHaveText([opening.task, task]);
      await expect(prose.first()).toHaveText(opening.answer);
      await expect(reply).toHaveText(answer);
      await expect(card.getByRole("heading")).toHaveText(spec.component.title);
      await expect(card.getByRole("button", { name: "cohub search" })).toBeEnabled();
      await expect(messages.locator(".work-card").getByRole("heading")).toHaveText(work.title);
      await expect(messages.locator(".work-card")).toContainText(work.subtitle);
      for (const container of [users.last(), reply, card]) {
        for (const href of [url, docs]) {
          const anchor = container.getByRole("link", { name: href, exact: true });
          await expect(anchor).toHaveAttribute("href", href);
          await anchor.click({ trial: true });
        }
      }
      await expect(reply.getByRole("link", { name: origin, exact: true })).toHaveAttribute(
        "href",
        origin,
      );
      await expect(messages).not.toContainText("[private]");
    }
    await rendered();
    await reload();
    const cover = messages.locator('.work-cover[data-state="ready"] iframe[inert]');
    await expect(cover).toHaveAttribute("title", `封面 ${work.title}`);
    await expect(cover.contentFrame().locator("title")).toHaveJSProperty(
      "textContent",
      `${work.title} · Cobo`,
    );
    await rendered();
    expect((await snapshot()).thread).toEqual(state.thread);
    await page.getByRole("button", { name: "记忆", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "记忆" });
    await expect(drawer.locator(".note")).toHaveText([note]);
    await drawer.getByRole("button", { name: "关闭", exact: true }).click();
    const [tab] = await Promise.all([
      page.waitForEvent("popup"),
      reply.getByRole("link", { name: url, exact: true }).click(),
    ]);
    await expect(tab).toHaveURL(url);
    await expect(tab.locator("header")).toContainText(work.title);
    await tab.close();
    const next = await settled(await send(recall.task));
    expect(next.thread.at(-1)).toMatchObject({ role: "assistant", parts: [{ text: note }] });
    await expect(prose.last()).toHaveText(note);
    expect(external).toEqual([]);
  },
);

const snippet = "    if ready:\n        print('cohub')  \n\n";
agentTest(
  "indented code retains spaces and final newlines through chat, CLI and memory reload",
  [{ task: snippet, answer: snippet, tool: { action: "remember", text: snippet } }],
  async ({ page, send, settled, reload, snapshot }) => {
    const state = await settled(await send(snippet));
    expect(state.thread).toMatchObject([
      { role: "user", parts: [{ type: "markdown", text: snippet }] },
      { role: "assistant", parts: [{ type: "markdown", text: snippet }] },
    ]);
    expect(state.memory).toMatchObject([{ text: snippet }]);
    await reload();
    expect(await snapshot()).toMatchObject({ thread: state.thread, memory: state.memory });
    await expect(page.locator(".messages .user .bubble")).toHaveJSProperty("textContent", snippet);
    await expect(page.locator(".messages .assistant pre code")).toContainText("print('cohub')");
    await page.getByRole("button", { name: "记忆", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "记忆" });
    await drawer.getByRole("button", { name: "编辑", exact: true }).click();
    await expect(drawer.getByRole("textbox")).toHaveValue(snippet);
  },
);

const quote = { task: "逐字引用这些测试编号。", quoteBindings: true };
agentTest(
  "synthetic binding IDs appear only in the exact URL and card the CLI explicitly sent",
  [quote],
  async ({ page, send, settled, reload, snapshot }) => {
    const state = await settled(await send(quote.task));
    const part = state.thread[1].parts[0];
    if (part.type !== "markdown") throw new Error("Expected a quoted URL");
    expect(part.text).toMatch(/^https:\/\/example\.org\/releases(?:\/[a-f0-9-]{36}){3}$/);
    const ids = part.text.split("/").slice(-3);
    const title = ids.join(" ");
    const metadata = { ...state, thread: state.thread.map(({ parts: _parts, ...item }) => item) };
    for (const id of ids) expect(JSON.stringify(metadata)).not.toContain(id);
    expect(state.thread).toMatchObject([
      { role: "user", parts: [{ text: quote.task }] },
      { role: "assistant", parts: [part] },
      {
        role: "assistant",
        parts: [{ type: "interaction", spec: { fallback: part.text, component: { title } } }],
      },
    ]);
    await reload();
    expect((await snapshot()).thread).toEqual(state.thread);
    const messages = page.locator(".messages");
    await expect(messages.getByRole("heading")).toHaveText(title);
    await expect(messages.getByRole("link", { name: part.text, exact: true })).toHaveCount(2);
  },
);
