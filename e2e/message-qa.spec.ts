import { expect, type Page, type Request, type Route } from "@playwright/test";
import type { WorkbenchSnapshot } from "../packages/protocol/src";
import { defaultPersona } from "../packages/server/src/personas";
import { agentTest } from "./parity";

type Agent = Parameters<Parameters<typeof agentTest>[2]>[0];
const messages = "**/api/messages";
const field = (page: Page) => page.getByRole("textbox", { name: "消息" });
const bubbles = (page: Page) => page.locator(".messages article.user .bubble");
const answer = "已经核对。";

function observe(page: Page) {
  const posts: Request[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/messages") posts.push(request);
  });
  return posts;
}

async function hold(page: Page, url = messages) {
  const gate = Promise.withResolvers<Route>();
  await page.route(url, gate.resolve, { times: 1 });
  return gate;
}

async function submit(page: Page, task: string) {
  await field(page).fill(task);
  await page.getByRole("button", { name: "发送", exact: true }).click();
}

function key(request: Request, viewer: string, text: string) {
  expect(request.method()).toBe("POST");
  expect(request.postDataJSON()).toEqual({ botId: "cos", text });
  const headers = request.headers();
  expect(headers["x-cobo-viewer"]).toBe(viewer);
  expect(headers["x-cobo-allow-agent"]).toBe(viewer);
  expect(headers["idempotency-key"]).toMatch(/^[\w-]{1,128}$/);
  return headers["idempotency-key"];
}

function receipt(text: string, clientRequestId: string) {
  return { role: "user", botId: "cos", clientRequestId, parts: [{ type: "markdown", text }] };
}

async function pending(page: Page) {
  return page.evaluate(() =>
    Object.values(sessionStorage).flatMap((value) =>
      value.includes('"clientRequestId"') ? JSON.parse(value) : [],
    ),
  );
}

async function complete(agent: Agent, page: Page, task: string, id: string) {
  await expect(page.locator("article.assistant .prose")).toHaveText([answer]);
  const state = await agent.settled((await agent.snapshot()).thread[0].id);
  expect(state.thread).toMatchObject([receipt(task, id), { role: "assistant" }]);
  expect((await agent.trace()).map(({ envelope }) => envelope.task)).toEqual([task]);
  await expect(bubbles(page)).toHaveCount(1);
  await expect(bubbles(page)).toHaveJSProperty("textContent", task);
  await expect.poll(() => pending(page)).toEqual([]);
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(await page.pageErrors()).toEqual([]);
}

const long = "按顺序核对：\n" + "  逐条记录优先级。\n".repeat(45) + "最后列风险。";
const next = "保留换行。\n  只列两项。";
agentTest(
  "cancel preserves the draft; two sends render at the bottom before the first reaches the API",
  [
    { task: long, mergedTasks: [next], answer },
    { task: next, live: "steer", answer: "收到。" },
  ],
  async ({ page, advance, settled, snapshot }) => {
    await page.setViewportSize({ width: 390, height: 720 });
    const posts = observe(page);
    const gate = await hold(page);
    const declined = page.waitForEvent("dialog");
    page.once("dialog", (dialog) => dialog.dismiss());
    await submit(page, long);
    expect((await declined).type()).toBe("confirm");
    await expect(field(page)).toHaveValue(long);
    await expect(bubbles(page)).toHaveCount(0);
    expect(await pending(page)).toEqual([]);
    expect(posts).toHaveLength(0);

    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "发送", exact: true }).click();
    const first = await gate.promise;
    for (const [i, text] of [long, next].entries()) {
      if (i) {
        await field(page).fill(text);
        await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
        await expect(bubbles(page)).toHaveCount(1);
        await field(page).press("Control+Enter");
      }
      await expect(field(page)).toHaveValue("");
      await expect(bubbles(page)).toHaveCount(i + 1);
      await expect(bubbles(page).nth(i)).toHaveJSProperty("textContent", text);
      await expect(bubbles(page).nth(i)).toBeInViewport();
      const scroll = page.locator(".history .scroll");
      await expect
        .poll(() =>
          scroll.evaluate((el) => {
            const bottom = el.scrollHeight - el.clientHeight;
            return bottom > 0 && Math.abs(bottom - el.scrollTop) <= 1;
          }),
        )
        .toBe(true);
    }
    const before = await snapshot();
    expect(before.thread).toEqual([]);
    expect(posts).toHaveLength(1);
    const id = key(posts[0], before.viewer.id, long);
    const queue = await pending(page);
    expect(queue).toEqual([
      { botId: "cos", text: long, clientRequestId: id, createdAt: expect.any(Number) },
      {
        botId: "cos",
        text: next,
        clientRequestId: expect.any(String),
        createdAt: expect.any(Number),
      },
    ]);
    await first.continue();
    await expect(page.locator("article.assistant .prose")).toHaveText(["收到。"]);
    const second = key(posts[1], before.viewer.id, next);
    expect(second).toBe(queue[1].clientRequestId);
    expect(second).not.toBe(id);
    advance("continue");
    const done = await settled((await snapshot()).thread[0].id);
    expect(done.thread.slice(0, 2)).toMatchObject([receipt(long, id), receipt(next, second)]);
    await expect(bubbles(page)).toHaveText([long, next]);
    await expect.poll(() => pending(page)).toEqual([]);
    expect(posts).toHaveLength(2);
  },
);

const starter = defaultPersona("cos", "zh-CN", "agent").starters[0];
agentTest(
  "reload A: a starter accepted without HTTP or SSE acknowledgement is reconciled, never resent",
  [{ task: starter, hold: true, answer }],
  async (agent) => {
    // The fixture tab is already streaming. Gate the sender's first subscription before navigation.
    const page = await agent.page.context().newPage();
    const stream = await hold(page, "**/api/events");
    const gate = await hold(page);
    const posts = observe(page);
    await page.goto(agent.page.url());
    await stream.promise;
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: starter }).click();
    const first = await gate.promise;
    await expect(bubbles(page)).toHaveText([starter]);
    await expect(field(page)).toHaveValue("");
    const accepted = await first.fetch();
    expect(accepted.status()).toBe(200);
    const state = await agent.snapshot();
    const id = key(posts[0], state.viewer.id, starter);
    expect(state.thread).toMatchObject([receipt(starter, id)]);
    expect(await pending(page)).toMatchObject([{ clientRequestId: id, text: starter }]);
    const [initial] = await Promise.all([page.waitForResponse("**/api/workbench"), page.reload()]);
    expect((await initial.json()).thread).toEqual(state.thread);
    await expect(bubbles(page)).toHaveText([starter]);
    await expect.poll(() => pending(page)).toEqual([]);
    agent.advance("continue");
    await complete(agent, page, starter, id);
    expect(posts).toHaveLength(1);
  },
);

agentTest(
  "reload B: a missing send resumes once with its key; the late original joins the same live turn",
  [{ task: next, hold: true, answer }],
  async (agent) => {
    const { page } = agent;
    const posts = observe(page);
    const gate = await hold(page);
    page.once("dialog", (dialog) => dialog.accept());
    await submit(page, next);
    const original = (await gate.promise).request();
    const before = await agent.snapshot();
    expect(before.thread).toEqual([]);
    const id = key(original, before.viewer.id, next);
    expect(await pending(page)).toMatchObject([{ clientRequestId: id, text: next }]);
    const recovery = await hold(page);
    const [initial] = await Promise.all([
      page.waitForResponse("**/api/workbench"),
      page.waitForRequest(messages, { timeout: 5000 }),
      agent.reload(),
    ]);
    expect((await initial.json()).thread).toEqual([]);
    const replay = await recovery.promise;
    const [resumed, late] = await Promise.all([
      page.waitForResponse(messages, { timeout: 5000 }),
      page.request.fetch(original),
      replay.continue(),
    ]);
    expect(resumed.status()).toBe(200);
    expect(key(resumed.request(), before.viewer.id, next)).toBe(id);
    const state: WorkbenchSnapshot = await resumed.json();
    expect(state.thread).toMatchObject([{ ...receipt(next, id), status: "streaming" }]);
    expect(late.status()).toBe(200);
    expect((await late.json()).thread).toEqual(state.thread);
    const streaming = await page.request.fetch(original);
    expect(streaming.status()).toBe(200);
    expect((await streaming.json()).thread).toEqual(state.thread);
    agent.advance("continue");
    await complete(agent, page, next, id);
    expect(posts).toHaveLength(2);
  },
);

const retry = `原文：${"x".repeat(140)}\n  第二行。`;
agentTest(
  "disconnected send retries in place with the original text and key, without overflow",
  [{ task: retry, answer }],
  async (agent) => {
    const { page } = agent;
    const posts = observe(page);
    await page.route(messages, (route) => route.abort("internetdisconnected"), { times: 1 });
    page.once("dialog", (dialog) => dialog.accept());
    await submit(page, retry);
    const user = page.locator("article.user");
    await expect(user.getByRole("alert")).toBeVisible();
    await expect(field(page)).toHaveValue("");
    await expect(bubbles(page)).toHaveJSProperty("textContent", retry);
    const button = user.getByRole("button", { name: /重试/ });
    for (const width of [320, 390, 840, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(button).toBeInViewport();
      expect(
        await page
          .locator("html, .history .scroll, .bubble")
          .evaluateAll((nodes) => nodes.every((el) => el.scrollWidth === el.clientWidth)),
      ).toBe(true);
    }
    const before = await agent.snapshot();
    expect(before.thread).toEqual([]);
    expect(posts).toHaveLength(1);
    const id = key(posts[0], before.viewer.id, retry);
    await button.click();
    await complete(agent, page, retry, id);
    expect(posts).toHaveLength(2);
    expect(key(posts[1], before.viewer.id, retry)).toBe(id);
  },
);

agentTest(
  "a disconnected head blocks the queued follow-up until retry, preserving both keys and turn order",
  [
    { task: retry, commands: [["say", "先核对。"]], hold: true },
    { task: next, live: "race", answer },
  ],
  async ({ page, snapshot, trace, settled }) => {
    const posts = observe(page);
    const gate = await hold(page);
    page.once("dialog", (dialog) => dialog.accept());
    await submit(page, retry);
    const first = await gate.promise;
    await expect(field(page)).toHaveValue("");
    await submit(page, next);
    await expect(bubbles(page)).toHaveText([retry, next]);
    const viewer = (await snapshot()).viewer.id;
    const id = key(first.request(), viewer, retry);
    const queue = await pending(page);
    expect(queue).toMatchObject([
      { clientRequestId: id, text: retry },
      { clientRequestId: expect.any(String), text: next },
    ]);
    const secondId = queue[1].clientRequestId;
    expect(secondId).not.toBe(id);
    const frames = await page.evaluateHandle(() => {
      const label = (selector: string) => {
        const node = document.querySelector<HTMLElement>(selector);
        return node?.checkVisibility({ opacityProperty: true, visibilityProperty: true })
          ? node.innerText
          : null;
      };
      const read = () => ({
        mast: label(".mast [role=status]"),
        roster: label(".rail .roster [aria-current] .muted"),
      });
      const onAlert = (visible: boolean) =>
        new Promise<ReturnType<typeof read>>((resolve) => {
          function sample() {
            if (!!label("article.user [role=alert]") === visible) resolve(read());
            else requestAnimationFrame(sample);
          }
          requestAnimationFrame(sample);
        });
      const failed = onAlert(true);
      return { queued: read(), failed, retried: failed.then(() => onAlert(false)) };
    });
    const thinking = { mast: "思考中", roster: "思考中" };
    expect(await frames.evaluate(({ queued }) => queued)).toEqual(thinking);
    await first.abort("internetdisconnected");
    const failed = page.locator("article.user").first();
    await expect(failed.getByRole("alert")).toBeVisible();
    expect(await frames.evaluate(({ failed }) => failed)).toEqual({
      mast: "已完成",
      roster: expect.stringMatching(/^已完成/),
    });
    await expect(bubbles(page)).toHaveText([retry, next]);
    expect(await pending(page)).toEqual(queue);
    expect((await snapshot()).thread).toEqual([]);
    expect(posts).toHaveLength(1);

    const retryGate = await hold(page);
    await failed.getByRole("button", { name: /重试/ }).click();
    const replay = await retryGate.promise;
    expect(key(replay.request(), viewer, retry)).toBe(id);
    expect(await frames.evaluate(({ retried }) => retried)).toEqual(thinking);
    await frames.dispose();
    const followUp = await hold(page);
    await expect(bubbles(page)).toHaveText([retry, next]);
    expect((await snapshot()).thread).toEqual([]);
    expect(posts).toHaveLength(2);
    await replay.continue();
    const replies = page.locator("article.assistant .prose");
    await expect(replies).toHaveText(["先核对。"]);
    const second = await followUp.promise;
    expect(key(second.request(), viewer, next)).toBe(secondId);
    await second.continue();
    await expect(replies).toHaveText(["先核对。", answer]);
    const [head, , tail] = (await snapshot()).thread;
    await settled(head.id);
    const done = await settled(tail.id);
    expect(done.thread).toMatchObject([
      receipt(retry, id),
      { role: "assistant" },
      receipt(next, secondId),
      { role: "assistant" },
    ]);
    const turns = await trace();
    expect(turns).toHaveLength(2);
    expect(turns[0].envelope.task).toBe(retry);
    expect(turns[1].envelope.task).toContain(JSON.stringify(next));
    await expect(bubbles(page)).toHaveText([retry, next]);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect.poll(() => pending(page)).toEqual([]);
    expect(posts).toHaveLength(3);
  },
);

agentTest(
  "retry after a lost receipt rejoins the accepted turn even before SSE reconnects",
  [{ task: retry, hold: true, answer }],
  async (agent) => {
    const page = await agent.page.context().newPage();
    const reconnect = Promise.withResolvers<void>();
    await page.route("**/api/events", async (route) => {
      await reconnect.promise;
      await route.continue();
    });
    const gate = await hold(page);
    const posts = observe(page);
    await page.goto(agent.page.url());
    page.once("dialog", (dialog) => dialog.accept());
    await submit(page, retry);
    const first = await gate.promise;
    expect((await first.fetch()).status()).toBe(200);
    const accepted = await agent.snapshot();
    const id = key(first.request(), accepted.viewer.id, retry);
    expect(accepted.thread).toMatchObject([{ ...receipt(retry, id), status: "streaming" }]);
    await first.abort("connectionreset");
    const user = page.locator("article.user");
    await expect(user.getByRole("alert")).toBeVisible();
    const [resumed] = await Promise.all([
      page.waitForResponse(messages, { timeout: 5000 }),
      user.getByRole("button", { name: /重试/ }).click(),
    ]);
    expect(resumed.status()).toBe(200);
    expect(key(resumed.request(), accepted.viewer.id, retry)).toBe(id);
    expect((await resumed.json()).thread).toEqual(accepted.thread);
    await expect.poll(() => pending(page)).toEqual([]);
    await expect(bubbles(page)).toHaveText([retry]);
    await expect(user.getByRole("alert")).toHaveCount(0);
    reconnect.resolve();
    agent.advance("continue");
    await complete(agent, page, retry, id);
    expect(posts).toHaveLength(2);
  },
);

agentTest(
  "revoking consent prevents automatic submission or prompts on reload",
  [{ task: next, answer }],
  async (agent) => {
    await agent.settled(await agent.send(next));
    const page = await agent.page.context().newPage();
    const posts = observe(page);
    const gate = await hold(page);
    await page.goto(agent.page.url());
    const dialogs: string[] = [];
    page.on("dialog", (dialog) => {
      dialogs.push(dialog.type());
      return dialog.dismiss();
    });
    await submit(page, retry);
    const original = (await gate.promise).request();
    const viewer = (await agent.snapshot()).viewer.id;
    const id = key(original, viewer, retry);
    expect(await pending(page)).toMatchObject([{ clientRequestId: id }]);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: /撤销此浏览器/ }).click();
    expect(
      await page.evaluate((name) => localStorage.getItem(name), `cobo-agent-v2:${viewer}`),
    ).toBeNull();
    const connected = page.waitForResponse("**/api/events");
    await page.reload();
    await connected;
    await expect(field(page)).toBeVisible();
    expect(dialogs).toEqual([]);
    await submit(page, "需要重新确认。");
    expect(dialogs).toEqual(["confirm"]);
    await expect(field(page)).toHaveValue("需要重新确认。");
    expect(posts).toHaveLength(1);
    expect((await agent.snapshot()).thread).toHaveLength(2);
    expect(await agent.trace()).toHaveLength(1);
    expect(await page.pageErrors()).toEqual([]);
  },
);
