import { expect, type Locator, type Page, type Route } from "@playwright/test";
import type { WorkbenchSnapshot } from "../packages/protocol/src";
import { agentTest } from "./parity";

const feedback = expect.configure({ soft: true, timeout: 1500 });
const button = (root: Page | Locator, name: string) =>
  root.getByRole("button", { name, exact: true });

async function checkWidths(page: Page) {
  for (const width of [320, 390, 840, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    const overflow = await page
      .locator("html, .scroll, main .decision, dialog[open], dialog[open] .drawer-content")
      .evaluateAll((nodes) =>
        nodes
          .filter((el) => el.scrollWidth !== el.clientWidth)
          .map((el) => [el.className || el.tagName, el.scrollWidth, el.clientWidth]),
      );
    expect(overflow, `horizontal overflow at ${width}px`).toEqual([]);
  }
}

async function withHeldFeed(page: Page, reload: () => Promise<void>, run: () => Promise<void>) {
  const gate = Promise.withResolvers<Route>();
  const events = "**/api/events";
  // Keep interception active when the one-shot write route is removed.
  await page.route(events, gate.resolve);
  await Promise.all([
    reload(),
    gate.promise.then(async (stream) => {
      try {
        await run();
      } finally {
        await stream.continue();
      }
    }),
  ]);
  await page.unroute(events, gate.resolve);
}

async function accept(route: Route): Promise<WorkbenchSnapshot> {
  const response = await route.fetch();
  await expect(response).toBeOK();
  return response.json();
}

async function failAndRetry(
  target: Locator,
  path: string,
  scope: Locator,
  pending: (route: Route) => Promise<void | WorkbenchSnapshot>,
  rolledBack: () => Promise<void>,
  viewer?: string,
): Promise<WorkbenchSnapshot> {
  const page = target.page();
  const url = new URL(`/api/${path}`, page.url()).href;
  const gate = Promise.withResolvers<Route>();
  await page.route(url, gate.resolve, { times: 1 });
  await target.click();
  const route = await gate.promise;
  const first = route.request();
  const accepted = await pending(route);
  await checkWidths(page);
  await route.abort("connectionfailed");
  const alert = scope.getByRole("alert");
  await expect(alert).toBeVisible();
  await expect(target).toBeEnabled();
  await rolledBack();
  await checkWidths(page);
  const [reply] = await Promise.all([page.waitForResponse(url), target.click()]);
  expect(reply.request().method()).toBe(first.method());
  expect(reply.request().postData()).toBe(first.postData());
  if (viewer) {
    const attempts = [first, reply.request()];
    const keys = attempts.map((request) => request.headers()["idempotency-key"]);
    expect.soft(keys[0], `${path}: Idempotency-Key`).toBeTruthy();
    expect.soft(keys[1]).toBe(keys[0]);
    expect
      .soft(attempts.map((request) => request.headers()["x-cobo-viewer"]))
      .toEqual([viewer, viewer]);
  }
  expect(reply.ok(), `${path} retry: HTTP ${reply.status()}`).toBe(true);
  await expect(alert).toHaveCount(0);
  const result: WorkbenchSnapshot = await reply.json();
  if (accepted) {
    expect(result.thread).toEqual(accepted.thread);
    expect(result.decisions).toEqual(accepted.decisions);
    expect(result.memory).toEqual(accepted.memory);
  }
  return result;
}

function review(locale: "zh-CN" | "en") {
  const zh = locale === "zh-CN";
  const theme = zh ? "light" : "dark";
  const title = zh ? "何时复核？" : "When should we review?";
  const choice = zh ? "上午" : "Morning";
  const other = zh ? "下午" : "Afternoon";
  const card = {
    version: 1,
    fallback: `${title} ${choice} / ${other}`,
    component: {
      kind: "decision",
      title,
      options: [
        { id: "am", label: choice },
        { id: "pm", label: other },
      ],
    },
  };
  const configure = {
    task: zh ? "安排复核" : "Schedule a review",
    commands: [
      ["preferences", "set", JSON.stringify({ locale, theme, notifications: true })],
      ["card", JSON.stringify(card)],
    ],
  };
  const answer = zh ? "已安排上午复核。" : "Morning review scheduled.";
  return { zh, theme, title, choice, other, configure, answer };
}

for (const locale of ["zh-CN", "en"] as const) {
  const { zh, theme, title, choice, other, configure, answer } = review(locale);
  agentTest(
    `${locale} ${theme}: decisions, notes and profile edits show progress, recover and retry in place`,
    [configure, { task: choice, answer }],
    async ({ page, send, settled, snapshot, reload }) => {
      const initial = await settled(await send(configure.task));
      const viewer = initial.viewer.id;
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(page.locator("html")).toHaveCSS("color-scheme", theme);
      const decision = page.locator("main .decision");
      const select = button(decision, choice);
      const resolved = await failAndRetry(
        select,
        "interactions",
        decision,
        async () => {
          await feedback(select).toHaveAttribute("aria-pressed", "true");
          await expect(button(decision, other)).not.toHaveAttribute("aria-pressed", "true");
        },
        async () => {
          await expect(select).not.toHaveAttribute("aria-pressed", "true");
          await expect(button(decision, other)).toBeEnabled();
          expect((await snapshot()).decisions).toMatchObject([{ status: "pending" }]);
        },
        viewer,
      );
      const confirmed = await settled(resolved.thread.at(-1)!.id);
      await expect(page.getByText(answer, { exact: true })).toBeVisible();
      await expect(page.locator("main .resolved")).toHaveText(`${title} · ${choice}`);
      expect(confirmed.decisions).toMatchObject([{ status: "resolved", optionId: "am" }]);
      expect(confirmed.thread).toHaveLength(4);

      const drawer = page.getByRole("dialog");
      const save = button(drawer, zh ? "保存" : "Save");
      const saving = () =>
        feedback(drawer.getByText(zh ? /保存中|正在保存/ : /Saving/)).toBeVisible();
      const first = "周报 · Monday";
      const edited = "周报 · Tuesday\n09:00";
      const draft = drawer.getByRole("textbox");
      const note = drawer.getByRole("article").locator(".note");
      await button(page, zh ? "记忆" : "Memory").click();
      await button(drawer, zh ? "添加记忆" : "Add memory").click();
      await draft.fill(first);
      const { memory } = await failAndRetry(
        save,
        "memory",
        drawer,
        saving,
        async () => {
          await expect(draft).toHaveValue(first);
          await expect(note).toHaveCount(0);
          expect((await snapshot()).memory).toEqual([]);
        },
        viewer,
      );
      await expect(note).toHaveText([first]);
      expect(memory).toMatchObject([{ text: first }]);
      const path = `memory/${memory[0].id}`;
      await button(drawer, zh ? "编辑" : "Edit").click();
      await draft.fill(edited);
      await failAndRetry(save, path, drawer, saving, async () => {
        await expect(draft).toHaveValue(edited);
        expect((await snapshot()).memory).toEqual(memory);
      });
      await expect(note).toHaveText([edited]);
      await button(drawer, zh ? "忘记" : "Forget").click();
      await failAndRetry(
        button(drawer, zh ? "确认忘记" : "Confirm forget"),
        path,
        drawer,
        () => feedback(drawer.getByText(zh ? /忘记中|正在忘记/ : /Forgetting/)).toBeVisible(),
        async () => {
          await expect(note).toHaveText([edited]);
          expect((await snapshot()).memory).toMatchObject([{ id: memory[0].id, text: edited }]);
        },
      );
      await expect(note).toHaveCount(0);
      await button(drawer, zh ? "关闭" : "Close").click();

      await button(page, zh ? "成员详情 · CoS" : "Teammate details · CoS").click();
      await button(drawer, zh ? "编辑 CoS" : "Edit CoS").click();
      const name = drawer.getByRole("textbox", { name: zh ? "名称" : "Name" });
      const instructions = drawer.getByRole("textbox", { name: zh ? "工作指令" : "Instructions" });
      const updated = { name: "Review lead", instructions: "先列问题\nThen list actions." };
      await name.fill(updated.name);
      await instructions.fill(updated.instructions);
      await failAndRetry(save, "bots/cos", drawer, saving, async () => {
        await expect(name).toHaveValue(updated.name);
        await expect(instructions).toHaveValue(updated.instructions);
        await expect(page.locator(".identity h1")).toHaveText("CoS");
        expect((await snapshot()).bots).toEqual(confirmed.bots);
      });
      await expect(drawer).toBeHidden();
      await reload();
      await expect(page.getByRole("heading", { level: 1, name: updated.name })).toBeVisible();
      await expect(page.locator("main .resolved")).toHaveText(`${title} · ${choice}`);
      const final = await snapshot();
      expect(final.bots?.find((bot) => bot.slug === "cos")).toMatchObject(updated);
      expect(final.memory).toEqual([]);
    },
  );
}

const { title, choice, configure, answer } = review("zh-CN");
agentTest(
  "a lost decision receipt replays the settled choice without a second turn",
  [configure, { task: choice, answer }],
  async ({ page, send, settled, snapshot, reload, trace }) => {
    const initial = await settled(await send(configure.task));
    const decision = page.locator("main .decision");
    const select = button(decision, choice);
    await withHeldFeed(page, reload, async () => {
      await failAndRetry(
        select,
        "interactions",
        decision,
        async (route) => {
          const accepted = await accept(route);
          const confirmed = await settled(accepted.thread.at(-1)!.id);
          expect(confirmed.decisions).toMatchObject([
            { id: initial.decisions[0].id, status: "resolved", optionId: "am" },
          ]);
          expect(confirmed.thread).toHaveLength(4);
          return confirmed;
        },
        async () => {
          await expect(select).not.toHaveAttribute("aria-pressed", "true");
        },
        initial.viewer.id,
      );
      await expect(page.locator("main .resolved")).toHaveText(`${title} · ${choice}`);
    });
    await expect(page.getByText(answer, { exact: true })).toBeVisible();
    const final = await snapshot();
    expect(final.decisions).toMatchObject([{ status: "resolved", optionId: "am" }]);
    expect(final.thread).toHaveLength(4);
    expect((await trace()).map(({ envelope }) => envelope.task)).toEqual([configure.task, choice]);
  },
);

const greeting = { task: "开始周报", answer: "好。" };
agentTest(
  "a lost memory receipt replays the original entry without a duplicate",
  [greeting],
  async ({ page, send, settled, snapshot, reload, trace }) => {
    const initial = await settled(await send(greeting.task));
    const drawer = page.getByRole("dialog");
    const text = "周报 · Monday";
    await withHeldFeed(page, reload, async () => {
      await button(page, "记忆").click();
      await button(drawer, "添加记忆").click();
      const draft = drawer.getByRole("textbox");
      await draft.fill(text);
      await failAndRetry(
        button(drawer, "保存"),
        "memory",
        drawer,
        async (route) => {
          const saved = await accept(route);
          expect(saved.memory).toMatchObject([{ text }]);
          return saved;
        },
        async () => {
          await expect(draft).toHaveValue(text);
          await expect(drawer.getByRole("article")).toHaveCount(0);
        },
        initial.viewer.id,
      );
      await expect(drawer.getByRole("article").locator(".note")).toHaveText([text]);
    });
    expect((await snapshot()).memory).toMatchObject([{ text }]);
    expect(await trace()).toHaveLength(1);
  },
);
