import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import type { WorkbenchSnapshot } from "../packages/protocol/src";
import { defaultPersona } from "../packages/server/src/personas";
import { agentTest } from "./parity";

test.use({ viewport: { width: 1440, height: 900 }, locale: "zh-CN" });

const status = (page: Page) => page.locator(".mast [role=status]");
const sendButton = (page: Page) => page.getByRole("button", { name: "发送", exact: true });
const messages = "**/api/messages";
const interactions = "**/api/interactions";
const answer = "核对完成。";

async function avatar(
  page: Page,
  viewer: string,
  slot: "idle" | "thinking" | "waiting" | "working",
) {
  const gif = slot === "thinking";
  const response = await page.request.put(
    new URL(`/api/bots/cos/avatar/${slot}`, page.url()).href,
    {
      headers: {
        origin: new URL(page.url()).origin,
        "x-cobo-avatar-owner": viewer,
        "content-type": gif ? "image/gif" : "image/png",
      },
      data: await readFile(join(import.meta.dirname, "avatar", gif ? "peek.gif" : "ready.png")),
    },
  );
  await expect(response).toBeOK();
  const state: WorkbenchSnapshot = await response.json();
  return `/api/avatars/${state.bots!.find((bot) => bot.slug === "cos")!.appearance![slot]!.id}`;
}

async function shown(page: Page, path: string) {
  const image = page.locator(`.mast h1 img[src$="${path}"]`);
  await expect(image).toBeVisible();
  await expect(image).toHaveJSProperty("naturalWidth", 64);
}

async function hold(page: Page, path: string) {
  const gate = Promise.withResolvers<Route>();
  await page.route(path, gate.resolve, { times: 1 });
  return gate;
}

function sameWrite(first: Route, retry: Route) {
  const key = first.request().headers()["idempotency-key"];
  expect(key).toBeTruthy();
  expect(retry.request().headers()["idempotency-key"]).toBe(key);
  expect(retry.request().postDataJSON()).toEqual(first.request().postDataJSON());
}

// Sample in the browser, before Playwright's click or alert assertions can consume more frames.
async function firstFrame(page: Page, trigger: "click" | "alert") {
  const sample = await page.evaluateHandle((trigger) => {
    function read() {
      const visible = (el: Element) =>
        el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      const text = (selector: string) => {
        const node = document.querySelector(selector);
        return node && visible(node) ? node.textContent : null;
      };
      const images = [...document.querySelectorAll<HTMLImageElement>(".mast h1 img")];
      const path = (img: HTMLImageElement) => new URL(img.src).pathname;
      return {
        status: text(".mast [role=status]"),
        roster: text(".rail .roster [aria-current] .muted"),
        sources: images.map(path),
        shown: images.filter((img) => visible(img) && img.naturalWidth > 0).map(path),
      };
    }
    const frame = new Promise<ReturnType<typeof read>>((resolve) => {
      const sample = () => requestAnimationFrame(() => resolve(read()));
      if (trigger === "click")
        document.addEventListener("click", sample, { capture: true, once: true });
      else {
        const observer = new MutationObserver(() => {
          if (!document.querySelector("main [role=alert]")) return;
          observer.disconnect();
          sample();
        });
        observer.observe(document.body, { subtree: true, childList: true });
      }
    });
    return { frame };
  }, trigger);
  return async (expected: string) => {
    const frame = await sample.evaluate(({ frame }) => frame);
    await sample.dispose();
    const record = JSON.stringify({ trigger, expected, ...frame });
    await appendFile(test.info().outputPath("frames.jsonl"), `${record}\n`);
    return frame;
  };
}

async function submit(
  target: Locator,
  path: string,
  media: string,
  warm = false,
  label = "思考中",
) {
  const page = target.page();
  const gate = await hold(page, path);
  const sample = await firstFrame(page, "click");
  await target.click();
  const route = await gate.promise;
  expect(route.request().method()).toBe("POST");
  const frame = await sample(media);
  expect(frame).toMatchObject({ status: label, sources: expect.arrayContaining([media]) });
  if (page.viewportSize()!.width >= 840) expect(frame.roster).toBe(label);
  if (warm) expect(frame.shown).toEqual([media]);
  await shown(page, media);
  await expect(status(page)).toHaveText(label);
  await expect(page.getByRole("alert")).toHaveCount(0);
  return route;
}

async function fail(page: Page, route: Route, rejected: boolean, label: string, media: string) {
  const sample = await firstFrame(page, "alert");
  if (rejected) await route.fulfill({ status: 400, json: { error: "invalid_request" } });
  else await route.abort("connectionreset");
  await expect(page.getByRole("main").getByRole("alert")).toBeVisible();
  const frame = await sample(media);
  expect(frame).toMatchObject({ status: label, shown: [media] });
  expect(frame.roster).toContain(label);
}

async function checkReset(page: Page, disabled: boolean) {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const reset = page.getByRole("button", { name: "重置上下文" });
  if (disabled) await expect(reset).toBeDisabled();
  else await expect(reset).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
}

async function settleOverStream(page: Page, route: Route) {
  await checkReset(page, true);
  await expect(await route.fetch()).toBeOK();
  await expect(page.getByText(answer, { exact: true })).toBeVisible();
  await expect(status(page)).toHaveText("已完成");
  await checkReset(page, false);
}

async function loseReply(page: Page, route: Route) {
  await Promise.all([
    page.waitForEvent("requestfailed", (request) => request === route.request()),
    route.abort("connectionreset"),
  ]);
  await expect(page.getByRole("alert")).toHaveCount(0);
}

const task = "核对库存";
agentTest(
  "send and both retries switch on the click frame; a receipt on the stream beats a lost HTTP reply",
  [
    { task: "开始", answer: "好。" },
    { task, answer },
  ],
  async ({ page, send, settled }) => {
    const initial = await settled(await send("开始"));
    const thinking = await avatar(page, initial.viewer.id, "thinking");
    const idle = await avatar(page, initial.viewer.id, "idle");
    await shown(page, idle);
    await page.getByRole("textbox", { name: "消息" }).fill(task);
    const first = await submit(sendButton(page), messages, thinking);
    await expect(sendButton(page)).toBeDisabled();
    const bubble = page.locator("article.user").last();
    await expect(bubble).toHaveText(task);
    const retry = bubble.getByRole("button", { name: "重试" });
    await fail(page, first, false, "已完成", idle);
    await expect(bubble.getByRole("alert")).toContainText("未确认送达");
    const second = await submit(retry, messages, thinking, true);
    sameWrite(first, second);
    await fail(page, second, true, "已完成", idle);
    await expect(bubble.getByRole("alert")).toContainText("发送失败");
    const last = await submit(retry, messages, thinking, true);
    sameWrite(first, last);
    await settleOverStream(page, last);
    await shown(page, idle);
    await loseReply(page, last);
    await expect(page.locator("article.user")).toHaveText(["开始", task]);
  },
);

const starter = defaultPersona("cos", "zh-CN", "agent").starters[0];
agentTest(
  "a starter and its reload replay stay local to the sender in the mobile switcher",
  [{ task: starter, answer }],
  async ({ page, snapshot, reload }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const viewer = (await snapshot()).viewer.id;
    const thinking = await avatar(page, viewer, "thinking");
    await shown(page, await avatar(page, viewer, "idle"));
    page.once("dialog", (dialog) => dialog.accept());
    const first = await submit(page.getByRole("button", { name: starter }), messages, thinking);
    await page.addInitScript(() => {
      const observer = new MutationObserver(() => {
        if (!document.querySelector("article.user")) return;
        observer.disconnect();
        requestAnimationFrame(() => {
          performance.mark("first-bubble", {
            detail: document.querySelector(".mast [role=status]")?.textContent,
          });
        });
      });
      observer.observe(document, { childList: true, subtree: true });
    });
    const recovery = await hold(page, messages);
    await reload();
    const replay = await recovery.promise;
    sameWrite(first, replay);
    await expect(page.locator("article.user")).toHaveText([starter]);
    await expect
      .poll(() =>
        page.evaluate(
          () => (performance.getEntriesByName("first-bubble")[0] as PerformanceMark)?.detail,
        ),
      )
      .toBe("思考中");
    await expect(status(page)).toHaveText("思考中");
    await shown(page, thinking);
    const switcher = page.getByRole("button", { name: /^切换成员/ });
    const drawer = page.getByRole("dialog");
    const cos = drawer.getByRole("button", { name: "CoS", exact: true });
    const pm = drawer.getByRole("button", { name: "PM", exact: true });
    await switcher.click();
    await expect(cos).toContainText("思考中");
    await expect(pm).toContainText("随时待命");
    await pm.click();
    await expect(status(page)).toHaveText("随时待命");
    await expect(page.locator(".mast h1 img, .welcome img")).toHaveCount(0);
    await switcher.click();
    await cos.click();
    await shown(page, thinking);
    await replay.continue();
    await expect(page.getByText(answer, { exact: true })).toBeVisible();
  },
);

const choice = "上午";
function question(kind: "options" | "decision") {
  const options = [
    { id: "am", label: choice },
    { id: "pm", label: "下午" },
  ];
  const card = {
    version: 1,
    fallback: "上午或下午？",
    component: { kind, title: "何时核对？", options },
  };
  return { task, commands: [["card", JSON.stringify(card)]] };
}

for (const kind of ["decision", "options"] as const) {
  agentTest(
    `${kind} changes the portrait immediately, unlocks on failure and retries the same choice`,
    [question(kind), { task: choice, answer }],
    async ({ page, send, settled }) => {
      const initial = await settled(await send(task));
      const decision = kind === "decision";
      const label = decision ? "等你拍板" : "已完成";
      const thinking = await avatar(page, initial.viewer.id, "thinking");
      const previous = await avatar(page, initial.viewer.id, decision ? "waiting" : "idle");
      await shown(page, previous);
      const card = page.locator("main .choice");
      const target = card.getByRole("button", { name: choice });
      const first = await submit(target, interactions, thinking);
      await expect(target).toBeDisabled();
      await expect(target).toHaveAttribute("aria-busy", "true");
      await fail(page, first, decision, label, previous);
      await expect(card.getByRole("alert")).toContainText("重试");
      await expect(target).toBeEnabled();
      const retry = await submit(target, interactions, thinking, true);
      sameWrite(first, retry);
      await settleOverStream(page, retry);
      if (decision) await expect(page.locator("main .resolved")).toContainText(choice);
      else await expect(target).toBeEnabled();
      await loseReply(page, retry);
    },
  );
}

agentTest(
  "a follow-up and a card click never downgrade a working member",
  [{ ...question("options"), hold: true, answer }],
  async ({ page, send, advance, settled, snapshot }) => {
    const viewer = (await snapshot()).viewer.id;
    await avatar(page, viewer, "thinking");
    const working = await avatar(page, viewer, "working");
    const id = await send(task);
    await expect(status(page)).toHaveText("处理中");
    await shown(page, working);
    const option = page.locator("main .choice").getByRole("button", { name: choice });
    const action = await submit(option, interactions, working, true, "处理中");
    await page.getByRole("textbox", { name: "消息" }).fill("只看现货");
    const next = await submit(sendButton(page), messages, working, true, "处理中");
    await next.abort();
    await action.abort();
    await expect(page.getByRole("alert")).toHaveCount(2);
    await expect(status(page)).toHaveText("处理中");
    advance("continue");
    await settled(id);
    await expect(status(page)).toHaveText("已完成");
  },
);
