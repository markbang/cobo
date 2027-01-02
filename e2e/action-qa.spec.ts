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

async function failAndRetry(
  target: Locator,
  path: string,
  scope: Locator,
  pending: () => Promise<void>,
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
  await pending();
  await checkWidths(page);
  await route.abort("connectionfailed");
  const alert = scope.getByRole("alert");
  await expect(alert).toBeVisible();
  await expect(target).toBeEnabled();
  await rolledBack();
  await checkWidths(page);
  const [reply] = await Promise.all([page.waitForResponse(url), target.click()]);
  expect(reply.ok()).toBe(true);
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
  await expect(alert).toHaveCount(0);
  return reply.json();
}

for (const locale of ["zh-CN", "en"] as const) {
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
