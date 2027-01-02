import { writeFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { agentTest } from "./parity";

const names = ["聊天", "动态", "交付物", "盯办", "记忆"];
const panel = (page: Page, index: number) =>
  index === 0
    ? page.locator("main.conversation")
    : page.getByRole("dialog", { name: names[index], exact: true });
const brief = { task: "下午有什么安排？", answer: "三点复核送印清单。" };
const checklist = {
  task: "请记住：晨报先看日程。发我送印清单，提醒我复核，盯办后续变更。",
  tool: { action: "remember" as const, text: "晨报先看日程" },
  commands: [
    [
      "loop",
      "create",
      JSON.stringify({ title: "复核清单", trigger: { kind: "change", source: "deliverables" } }),
    ],
    ["notify", "送印前请复核清单，确认纸张、色彩、出血、裁切线和页码。", "--delivery", "silent"],
  ],
  file: { name: "清单.md", content: "# 送印清单\n\n- 打样\n- 确认色彩\n- 复核页码" },
};

async function scrollRoundTrip(page: Page) {
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 260 });
  const buttons = page.locator(".dock:visible").getByRole("button");
  const positions = [];
  for (const index of [0, 1, 2, 3, 4, 0, 3, 1, 4, 2]) {
    await buttons.nth(index).tap();
    const view = panel(page, index);
    await expect(view).toBeInViewport({ ratio: 1 });
    const body = view.locator(index ? ".drawer-content" : ".history .scroll").first();
    const top = 12 + index * 4;
    if (!positions[index]) {
      await body.evaluate((el, top) => el.scrollTo({ top, behavior: "instant" }), top);
      await expect(body).toHaveJSProperty("scrollTop", top);
      positions[index] = await body.evaluateHandle((el) => el);
    } else {
      expect(await body.evaluate((el, original) => el === original, positions[index])).toBe(true);
      expect(await body.evaluate((el) => el.scrollTop), names[index]).toBe(top);
    }
  }
}

// Observe rendered geometry and real hit targets, including frames between Playwright actions.
function watchDock() {
  const dock = document.querySelector(".dock")!;
  const bounds = dock.getBoundingClientRect();
  const buttons = [...dock.querySelectorAll("button")];
  const points = buttons.map((button) => {
    const box = button.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  });
  const errors = new Set<string>();
  const active = () => buttons.findIndex((el) => el.matches('[aria-current="page"]'));
  const offset = (selector: string) => {
    const el = document.querySelector(selector);
    if (el?.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
      return el.getBoundingClientRect().left;
    return null;
  };
  function sample() {
    if (document.querySelector("dialog:modal, .work-panel[aria-modal=true]")) errors.add("modal");
    if (document.documentElement.scrollWidth !== innerWidth) errors.add("overflow");
    const visible = [...document.querySelectorAll("main.conversation, .work-panel")].some((el) => {
      const rect = el.getBoundingClientRect();
      return (
        rect.left < innerWidth &&
        rect.right > 0 &&
        el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      );
    });
    if (!visible) errors.add("blank content");
    const box = dock.getBoundingClientRect();
    if (
      document.querySelectorAll(".dock").length !== 1 ||
      box.top !== bounds.top ||
      box.width !== bounds.width ||
      !dock.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    )
      errors.add("dock moved or hidden");
    if (points.some(({ x, y }, i) => !buttons[i].contains(document.elementFromPoint(x, y))))
      errors.add("dock blocked");
    if (dock.querySelectorAll('[aria-current="page"]').length !== 1)
      errors.add("ambiguous selection");
    return {
      time: Date.now(),
      active: active(),
      chat: offset("main.conversation"),
      inbox: offset(".work-panel:has(.panel-updates)"),
      memory: offset(".work-panel:has(.panel-notes)"),
      indicator: dock
        .getAnimations({ subtree: true })
        .some(
          (a) =>
            a.playState === "running" &&
            (!(a instanceof CSSTransition) || a.transitionProperty !== "background-color"),
        ),
    };
  }
  const frames = [sample()];
  const taps: typeof frames = [];
  const onTap = () => taps.push(sample());
  dock.addEventListener("click", onTap, true);
  let id = requestAnimationFrame(frame);
  function frame() {
    frames.push(sample());
    id = requestAnimationFrame(frame);
  }
  return {
    points,
    next: () => new Promise<number>((resolve) => requestAnimationFrame(() => resolve(active()))),
    stop() {
      cancelAnimationFrame(id);
      dock.removeEventListener("click", onTap, true);
      return { frames, taps, errors: [...errors] };
    },
  };
}

async function exerciseMotion(page: Page) {
  const watch = await page.evaluateHandle(watchDock);
  const points = await watch.evaluate((w) => w.points);
  async function tap(index: number) {
    const { x, y } = points[index];
    await page.touchscreen.tap(x, y);
    expect(await watch.evaluate((w) => w.next()), names[index]).toBe(index);
  }
  const session = await page.context().newCDPSession(page);
  const film: { time: number; data: string }[] = [];
  session.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    film.push({ time: metadata.timestamp! * 1000, data });
    void session.send("Page.screencastFrameAck", { sessionId });
  });
  await session.send("Page.startScreencast", { format: "png" });
  await tap(4);
  await expect(panel(page, 4)).toBeInViewport({ ratio: 1 });
  await session.send("Page.stopScreencast");
  await session.detach();
  await page.screenshot({ path: test.info().outputPath("memory.png") });
  await tap(1);
  await expect(panel(page, 1)).toBeInViewport({ ratio: 1 });
  for (const index of [4, 1, 3, 2, 0]) await tap(index);
  await expect(panel(page, 0)).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath("chat.png") });
  const trace = await watch.evaluate((w) => w.stop());
  const { frames, taps, errors } = trace;
  await writeFile(
    test.info().outputPath("motion.json"),
    JSON.stringify({ ...trace, film: film.map((f) => f.time) }),
  );
  expect(errors).toEqual([]);
  expect(taps.map((f) => f.active)).toEqual([0, 4, 1, 4, 1, 3, 2]);
  const forward = frames.filter(
    (f) => f.time < taps[1].time && f.active === 4 && f.memory !== null && f.memory > 0.5,
  );
  expect(forward.length).toBeGreaterThan(1);
  expect(forward[0].memory).toBeGreaterThan(forward.at(-1)!.memory!);
  expect(forward.some((f) => f.indicator)).toBe(true);
  const middle = film.filter((f) => f.time >= forward[0].time && f.time <= forward.at(-1)!.time);
  expect(middle.length).toBeGreaterThan(0);
  await writeFile(
    test.info().outputPath("sliding.png"),
    Buffer.from(middle[Math.floor(middle.length / 2)].data, "base64"),
  );
  const back = frames.filter(
    (f) => f.time < taps[2].time && f.active === 1 && f.inbox !== null && f.inbox < -0.5,
  );
  expect(back.length).toBeGreaterThan(1);
  expect(back[0].inbox).toBeLessThan(back.at(-1)!.inbox!);
  expect(taps[3].memory).toBeGreaterThan(0.5);
  expect(
    frames.some(
      (f) =>
        f.time >= taps[3].time &&
        f.time <= taps[4].time &&
        f.active === 1 &&
        f.inbox !== null &&
        f.inbox < -0.5,
    ),
  ).toBe(true);
  expect(frames.at(-1)).toMatchObject({ active: 0, chat: 0 });
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

for (const width of [320, 390]) {
  test.describe(`dock at ${width}`, () => {
    test.use({
      viewport: { width, height: 844 },
      isMobile: true,
      hasTouch: true,
      colorScheme: width === 390 ? "dark" : "light",
    });
    agentTest(
      "five views retain independent scroll offsets",
      [checklist],
      async ({ page, send, settled }) => {
        await settled(await send(checklist.task));
        await expect(page.locator("main .artifact-title")).toContainText("清单.md");
        await scrollRoundTrip(page);
      },
    );
    agentTest(
      "the same dock redirects a moving panel in either direction",
      [brief],
      async ({ page, send, settled }) => {
        await settled(await send(brief.task));
        await expect(page.getByText(brief.answer)).toBeVisible();
        await exerciseMotion(page);
      },
    );
  });
}

test.describe("accessible navigation", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  for (const [forcedColors, reducedMotion] of [
    ["none", "reduce"],
    ["active", "reduce"],
    ["active", "no-preference"],
  ] as const) {
    agentTest(
      `immediate selection with forced colors: ${forcedColors}, reduced motion: ${reducedMotion}`,
      [brief],
      async ({ page, send, settled }) => {
        await page.emulateMedia({ forcedColors, reducedMotion });
        await settled(await send(brief.task));
        const buttons = page.locator(".dock").getByRole("button");
        const watch = await page.evaluateHandle(watchDock);
        if (forcedColors === "active")
          await page.screenshot({ path: test.info().outputPath("forced-colors.png") });
        for (const index of [4, 1, 0]) {
          await buttons.nth(index).tap();
          expect(await watch.evaluate((w) => w.next())).toBe(index);
          await expect(panel(page, index)).toBeInViewport({ ratio: 1 });
          if (forcedColors === "active") {
            const outlines = await buttons.evaluateAll((nodes) =>
              nodes.map((el) => {
                const style = getComputedStyle(el);
                return {
                  width: parseFloat(style.outlineWidth),
                  style: style.outlineStyle,
                  visible:
                    el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
                    style.outlineColor !== "rgba(0, 0, 0, 0)",
                };
              }),
            );
            expect(outlines).toHaveLength(5);
            const selected = outlines[index];
            expect(selected).toMatchObject({ style: "solid", visible: true });
            expect(selected.width).toBeGreaterThanOrEqual(2);
            for (const [i, other] of outlines.entries())
              if (i !== index) expect(selected.width).toBeGreaterThan(other.width);
          }
        }
        const { frames, errors } = await watch.evaluate((w) => w.stop());
        expect(errors).toEqual([]);
        for (const frame of frames)
          expect(
            frame.active === 0 ? frame.chat : frame.active === 1 ? frame.inbox : frame.memory,
          ).toBe(0);
      },
    );
  }
});

const delivery = { task: "发我送印清单。", file: checklist.file };
agentTest(
  "an open file stays on top across rotation and restores both focus targets",
  [delivery],
  async ({ page, send, settled }) => {
    await settled(await send(delivery.task));
    const portrait = { width: 390, height: 844 };
    const landscape = { width: 844, height: 390 };
    const trigger = page
      .getByRole("navigation", { name: "工作台" })
      .getByRole("button", { name: "交付物" });
    const library = panel(page, 2);
    const open = library.getByRole("button", { name: "打开 清单.md" });
    const preview = page.getByRole("dialog", { name: "清单.md" });
    const close = preview.getByRole("button", { name: "关闭" });
    for (const [from, to] of [
      [portrait, landscape],
      [landscape, portrait],
    ]) {
      await page.setViewportSize(from);
      await trigger.click();
      await expect(library).toBeInViewport({ ratio: 1 });
      await expect(page.locator("dialog:modal")).toHaveCount(from.width >= 840 ? 1 : 0);
      await open.click();
      await expect(close).toBeFocused();
      await expect(preview.getByRole("heading", { name: "送印清单" })).toBeVisible();
      await page.setViewportSize(to);
      await expect(preview).toBeInViewport({ ratio: 1 });
      await expect(close).toBeFocused();
      await expect(page.locator("dialog:modal").and(preview)).toHaveCount(1);
      await close.click({ trial: true });
      await page.screenshot({ path: test.info().outputPath(`preview-${to.width}.png`) });
      if (to.width >= 840) await close.click();
      else await page.keyboard.press("Escape");
      await expect(preview).toBeHidden();
      await expect(page.locator("dialog:modal")).toHaveCount(to.width >= 840 ? 1 : 0);
      await expect(library).toBeInViewport({ ratio: 1 });
      await expect(open).toBeFocused();
      if (to.width >= 840) await page.keyboard.press("Escape");
      else await library.getByRole("button", { name: "关闭" }).click();
      await expect(library).toBeHidden();
      await expect(page.locator("dialog:modal")).toHaveCount(0);
      await expect(trigger).toBeFocused();
    }
  },
);

agentTest(
  "desktop tools still open modal side panels across the 840px breakpoint",
  [brief],
  async ({ page, send, settled }) => {
    await settled(await send(brief.task));
    const tools = page.locator(".mast .tools");
    const dock = page.locator(".dock");
    for (const width of [840, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(tools).toBeInViewport({ ratio: 1 });
      const trigger = tools.getByRole("button", { name: "记忆" });
      await trigger.click();
      const memory = panel(page, 4);
      await expect(page.locator("dialog:modal:focus-within")).toHaveAccessibleName("记忆");
      await expect(page.locator(".dock:visible")).toHaveCount(0);
      await expect(memory).toBeInViewport({ ratio: 1 });
      const box = (await memory.boundingBox())!;
      expect(box.x).toBeGreaterThan(0);
      expect(box.x + box.width).toBe(width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      await page.setViewportSize({ width: 839, height: 900 });
      await expect(page.locator("dialog:modal")).toHaveCount(0);
      await expect(dock).toHaveCount(1);
      await expect(dock).toBeInViewport({ ratio: 1 });
      await expect(memory).toBeInViewport({ ratio: 1 });
      await page.setViewportSize({ width, height: 900 });
      await expect(page.locator("dialog:modal:focus-within")).toHaveAccessibleName("记忆");
      await page.keyboard.press("Escape");
      await expect(trigger).toBeFocused();
    }
  },
);
