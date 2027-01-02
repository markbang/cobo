import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { AvatarSlot, WorkbenchSnapshot } from "../packages/protocol/src";
import { agentTest } from "./parity";

const labels = {
  still: "静态",
  idle: "空闲",
  thinking: "思考中",
  working: "处理中",
  waiting: "等待",
  error: "异常",
};
const portrait = (page: Page) => page.locator(".mast h1 button");
const panel = (page: Page) => page.getByRole("dialog");
const input = (page: Page, slot: AvatarSlot) =>
  panel(page).getByLabel(`上传${labels[slot]}形象`, { exact: true });
const cos = (state: WorkbenchSnapshot) => state.bots!.find((bot) => bot.slug === "cos")!;
const capture = (page: Page, name: string) =>
  page.screenshot({ path: test.info().outputPath(`${name}.png`) });

// Compare the opaque center, not the changing backdrop in the transparent corners.
async function face(avatar: Locator) {
  const { x, y } = (await avatar.boundingBox())!;
  return avatar.page().screenshot({ clip: { x: x + 7, y: y + 7, width: 26, height: 26 } });
}

async function close(page: Page) {
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
}

const fixtures = {
  "ready.png": "image/png",
  "ponder.png": "image/png",
  "peek.gif": "image/gif",
  "orbit.webm": "video/webm",
  "loop.mp4": "video/mp4",
};

async function upload(page: Page, slot: AvatarSlot, file: keyof typeof fixtures) {
  const field = input(page, slot);
  await expect(field).toBeEnabled();
  // Chromium evicts the inspector response body for a disk-backed File PUT.
  const folder = file === "loop.mp4" ? "../packages/server/test/avatar-media" : "avatar";
  const buffer = await readFile(join(import.meta.dirname, folder, file));
  const mimeType = fixtures[file];
  const [response] = await Promise.all([
    page.waitForResponse(new URL(`/api/bots/cos/avatar/${slot}`, page.url()).href),
    field.setInputFiles({ name: file, mimeType, buffer }),
  ]);
  expect(response.status()).toBe(200);
  const state: WorkbenchSnapshot = await response.json();
  expect(response.request().method()).toBe("PUT");
  expect(response.request().headers()["content-type"]).toBe(mimeType);
  expect(response.request().headers()["x-cobo-avatar-owner"]).toBe(state.viewer.id);
  expect(response.request().headers()["x-cobo-allow-agent"]).toBeUndefined();
  const media = cos(state).appearance![slot]!;
  expect(media.mime).toBe(mimeType);
  return media.id;
}

async function shown(root: Locator, id: string, size = 64) {
  const media = root.locator(`:is(img, video)[src$="/api/avatars/${id}"]`);
  await expect(media).toBeVisible();
  await expect
    .poll(() =>
      media.evaluate((el, size) => {
        if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
        if (el instanceof HTMLVideoElement)
          return el.videoWidth === size && el.videoHeight === size && el.readyState >= 2;
        return el instanceof HTMLImageElement && el.complete && el.naturalWidth === size;
      }, size),
    )
    .toBe(true);
  return media;
}

async function checkWidths(page: Page) {
  const origin = new URL(page.url()).origin;
  for (const locale of ["zh-CN", "en"]) {
    for (const theme of ["dark", "light"]) {
      const response = await page.request.patch(`${origin}/api/preferences`, {
        data: { theme, locale },
      });
      await expect(response).toBeOK();
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute("content", theme);
      for (const width of [320, 390, 840, 1440]) {
        await page.setViewportSize({ width, height: width < 840 ? 844 : 900 });
        const boxes = page.locator("html, .mast, dialog[open], dialog[open] .drawer-content");
        await expect(boxes).toHaveCount(4);
        expect(
          await boxes.evaluateAll((els) => els.map((el) => el.scrollWidth - el.clientWidth)),
        ).toEqual([0, 0, 0, 0]);
        for (const [slot, label] of Object.entries(labels)) {
          const title = slot[0].toUpperCase() + slot.slice(1);
          const name = locale === "en" ? `Upload ${title} avatar` : `上传${label}形象`;
          await expect(panel(page).getByLabel(name, { exact: true })).toBeEnabled();
        }
        if (width === 390 || width === 1440)
          await capture(page, `details-${width}-${locale}-${theme}`);
      }
    }
  }
}

agentTest(
  "avatar changes in details and edit preserve the draft and restore the original preset",
  [{ task: "不启动对话" }],
  async ({ page, snapshot }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const start = await snapshot();
    const mast = portrait(page);
    const preset = mast.locator('svg[viewBox="0 0 48 48"]');
    await expect(preset).toBeInViewport({ ratio: 1 });
    const before = await face(preset);
    await mast.click();
    const invalid = page.waitForResponse(new URL("/api/bots/cos/avatar/still", page.url()).href);
    await input(page, "still").setInputFiles({
      name: "broken.png",
      mimeType: "image/png",
      buffer: Buffer.from("not a PNG"),
    });
    expect((await invalid).status()).toBe(400);
    await expect(panel(page).getByRole("alert")).toBeVisible();
    expect(cos(await snapshot()).appearance).toBeUndefined();
    const still = await upload(page, "still", "ready.png");
    await expect(panel(page).getByRole("alert")).toHaveCount(0);
    await shown(panel(page).locator(".member-photo"), still);
    const old = await upload(page, "idle", "ponder.png");
    await shown(panel(page).locator(".member-photo"), old);
    await panel(page).getByRole("button", { name: "编辑 CoS" }).click();
    const role = panel(page).getByRole("textbox", { name: "一句话角色" });
    await role.fill("行程校对");
    const idle = await upload(page, "idle", "peek.gif");
    expect(idle).not.toBe(old);
    const preview = panel(page).getByRole("button", { name: "预览空闲形象" });
    await preview.click();
    await shown(preview, idle);
    await expect(role).toHaveValue("行程校对");
    expect(cos(await snapshot()).role).toBe(cos(start).role);
    await panel(page).getByRole("button", { name: "移除空闲形象" }).click();
    await expect
      .poll(async () => cos(await snapshot()).appearance)
      .toEqual({ still: { id: still, mime: "image/png" } });
    await expect(role).toHaveValue("行程校对");
    await close(page);
    await shown(mast, still);
    await shown(page.locator(".welcome"), still);
    await shown(page.locator(".rail .roster [aria-current]"), still);
    await mast.click();
    await upload(page, "idle", "peek.gif");
    await checkWidths(page);
    await panel(page).getByRole("button", { name: "Restore preset avatar" }).click();
    await expect.poll(async () => cos(await snapshot()).appearance).toBeUndefined();
    await close(page);
    await expect(mast.locator("img,video")).toHaveCount(0);
    await expect(preset).toBeVisible();
    expect((await face(preset)).equals(before)).toBe(true);
    expect((await snapshot()).thread).toEqual([]);
    expect(
      await page.evaluate((id) => localStorage.getItem(`cobo-agent-v2:${id}`), start.viewer.id),
    ).toBeNull();
  },
);

function watchPortrait(button: Element) {
  const bounds = () => {
    const { x, y, width, height } = button.firstElementChild!.getBoundingClientRect();
    return { x, y, width, height };
  };
  const initial = bounds();
  const errors = new Set<string>();
  let cls = 0;
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const shift = entry as PerformanceEntry & { value: number; sources: { node: Node | null }[] };
      if (shift.sources.some(({ node }) => button.contains(node))) cls += shift.value;
    }
  });
  observer.observe({ type: "layout-shift" });
  const frames: { time: number; state: string; visible: string[] }[] = [];
  function sample(time: number) {
    if (!button.isConnected || JSON.stringify(bounds()) !== JSON.stringify(initial))
      errors.add("moved");
    const visible = [...button.querySelectorAll("img,video")]
      .filter((el) => {
        if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
        if (el instanceof HTMLVideoElement) return el.readyState >= 2 && el.videoWidth > 0;
        return el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0;
      })
      .map((el) => el.tagName);
    if (!visible.length) errors.add("blank or preset flash");
    if ([...document.querySelectorAll("video")].filter((video) => !video.paused).length > 1)
      errors.add("concurrent videos");
    frames.push({
      time,
      state: document.querySelector(".mast [role=status]")!.textContent,
      visible,
    });
    id = requestAnimationFrame(sample);
  }
  let id = requestAnimationFrame(sample);
  return () => {
    cancelAnimationFrame(id);
    observer.disconnect();
    return { initial, cls, errors: [...errors], frames };
  };
}

async function expectPlaying(video: Locator) {
  await expect
    .poll(() => video.evaluate((el: HTMLVideoElement) => !el.paused && el.currentTime > 0))
    .toBe(true);
  for (const property of ["muted", "defaultMuted", "playsInline", "loop"])
    await expect(video).toHaveJSProperty(property, true);
  await expect(video).toHaveJSProperty("controls", false);
}

const check = { task: "核对明天的安排。", hold: true, answer: "上午十点开会。" };
agentTest(
  "a silent AVC MP4 plays and loops inline while thinking",
  [check],
  async ({ page, send, advance, settled }) => {
    const mast = portrait(page);
    await mast.click();
    const id = await upload(page, "thinking", "loop.mp4");
    await close(page);
    const loaded = page.waitForResponse(new URL(`/api/avatars/${id}`, page.url()).href);
    const message = await send(check.task);
    await expect(page.locator(".mast [role=status]")).toHaveText("思考中");
    const response = await loaded;
    expect(response.request().resourceType()).toBe("media");
    expect(response.status()).toBe(206);
    expect(response.headers()["content-type"]).toBe("video/mp4");
    const video = await shown(mast, id, 16);
    await expectPlaying(video);
    const playback = await video.evaluate(async (el: HTMLVideoElement) => {
      const frameTime = () =>
        new Promise<number>((resolve) =>
          el.requestVideoFrameCallback((_, frame) => resolve(frame.mediaTime)),
        );
      const times = [await frameTime(), await frameTime(), await frameTime()];
      const { muted, defaultMuted, playsInline, loop, controls, duration } = el;
      return { times, muted, defaultMuted, playsInline, loop, controls, duration };
    });
    await writeFile(test.info().outputPath("mp4-playback.json"), JSON.stringify(playback));
    const [first, second, third] = playback.times;
    expect(second < first || third < second).toBe(true);
    await capture(page, "mp4-thinking");
    advance("continue");
    await settled(message);
    await expect(page.locator(".mast [role=status]")).toHaveText("已完成");
    await expect(video).toBeHidden();
  },
);

const review = {
  task: "请 PM 核对库存。",
  hold: true,
  delegate: { to: "pm", goal: "核对库存", report: "库存 42 件。" },
  answer: "PM 已核对，库存 42 件。",
};

for (const [width, colorScheme] of [
  [390, "light"],
  [390, "dark"],
  [1440, "light"],
  [1440, "dark"],
] as const) {
  const mobile = width === 390;
  test.describe(`avatar at ${width} ${colorScheme}`, () => {
    test.use({
      viewport: { width, height: mobile ? 844 : 900 },
      isMobile: mobile,
      hasTouch: mobile,
      colorScheme,
    });
    agentTest(
      "live handoff animates without blank frames or avatar layout shifts",
      [review],
      async ({ page, send, advance, settled }) => {
        const mast = portrait(page);
        const status = page.locator(".mast [role=status]");
        await mast.click();
        const still = await upload(page, "still", "ready.png");
        const idle = await upload(page, "idle", "peek.gif");
        const thinking = await upload(page, "thinking", "ponder.png");
        const working = await upload(page, "working", "orbit.webm");
        await close(page);
        const gif = await shown(mast, idle);
        const frame = await gif.screenshot();
        await expect.poll(async () => (await gif.screenshot()).equals(frame)).toBe(false);
        await capture(page, "before-idle");
        const watch = await mast.evaluateHandle(watchPortrait);
        async function reduce() {
          await page.emulateMedia({ reducedMotion: "reduce" });
          await shown(mast, still);
          await expect(mast.locator(`:is(img,video):not([src$="/${still}"])`)).toHaveCount(0);
          await expect
            .poll(() =>
              page.evaluate(() =>
                [...document.querySelectorAll("video")].every((video) => video.paused),
              ),
            )
            .toBe(true);
        }
        await reduce();
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await shown(mast, idle);
        const message = await send(review.task);
        await expect(status).toHaveText("思考中");
        await shown(mast, thinking);
        await capture(page, "thinking");
        const url = new URL(`/api/avatars/${working}`, page.url()).href;
        const gate = Promise.withResolvers<void>();
        await page.route(url, async (route) => {
          await gate.promise;
          await route.continue();
        });
        const request = page.waitForRequest(url);
        advance("continue");
        await request;
        await expect(status).toHaveText("处理中");
        await capture(page, "loading");
        const loaded = page.waitForResponse(url);
        gate.resolve();
        expect((await loaded).headers()).toMatchObject({
          "content-type": "video/webm",
          "cache-control": "private, no-store",
          "content-security-policy": expect.stringContaining("default-src 'none'"),
          "cross-origin-resource-policy": "same-origin",
          "x-content-type-options": "nosniff",
        });
        await settled(message);
        await expectPlaying(await shown(mast, working));
        await capture(page, "middle-working");
        await reduce();
        await capture(page, "reduced");
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await shown(mast, working);
        advance("report");
        await expect(status).toHaveText("已完成");
        await shown(mast, idle);
        await capture(page, "after-idle");
        const metrics = await watch.evaluate((stop) => stop());
        await writeFile(test.info().outputPath("avatar-frames.json"), JSON.stringify(metrics));
        expect(metrics.initial).toMatchObject({ width: 40, height: 40 });
        expect(metrics.cls).toBe(0);
        expect(metrics.errors).toEqual([]);
        expect(metrics.frames.some((frame) => frame.visible.includes("VIDEO"))).toBe(true);
      },
    );
  });
}

const interrupted = { task: "核对会议议程。", failed: true };
const decision = {
  version: 1,
  fallback: "请选择会议时间。",
  component: {
    kind: "decision",
    title: "几点开会？",
    options: [
      { id: "am", label: "上午" },
      { id: "pm", label: "下午" },
    ],
  },
};
const pending = { task: "让我选会议时间。", commands: [["card", JSON.stringify(decision)]] };
agentTest(
  "unconfigured avatars retain the original vector through every status without requesting media",
  [review, interrupted, pending],
  async ({ page, send, advance, settled }) => {
    let requests = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.startsWith("/api/avatars/")) requests++;
    });
    const mast = portrait(page);
    const avatar = mast.locator('svg[viewBox="0 0 48 48"]');
    const initial = await avatar.boundingBox();
    expect(initial).toMatchObject({ width: 40, height: 40 });
    const original = await face(avatar);
    async function verify(status: string) {
      await expect(page.locator(".mast [role=status]")).toHaveText(status);
      await expect(mast.locator("img,video")).toHaveCount(0);
      expect(await avatar.boundingBox()).toEqual(initial);
      expect((await face(avatar)).equals(original)).toBe(true);
    }
    const id = await send(review.task);
    await verify("思考中");
    advance("continue");
    await settled(id);
    await verify("处理中");
    advance("report");
    await expect(page.locator(".messages")).toContainText(review.answer);
    await verify("已完成");
    await settled(await send(interrupted.task), "failed");
    await verify("未完成");
    await settled(await send(pending.task));
    await verify("等你拍板");
    expect(requests).toBe(0);
  },
);

agentTest(
  "interruption and pending decision use their own slots, falling back to still on a failed load",
  [interrupted, pending],
  async ({ page, send, settled, reload }) => {
    const mast = portrait(page);
    await mast.click();
    const still = await upload(page, "still", "ready.png");
    await upload(page, "working", "orbit.webm");
    const waiting = await upload(page, "waiting", "peek.gif");
    await close(page);
    await settled(await send(interrupted.task), "failed");
    await expect(page.locator(".mast [role=status]")).toHaveText("未完成");
    await shown(mast, still);
    await mast.click();
    const error = await upload(page, "error", "ponder.png");
    await close(page);
    await shown(mast, error);
    await settled(await send(pending.task));
    await expect(page.locator(".mast [role=status]")).toHaveText("等你拍板");
    await shown(mast, waiting);
    const url = new URL(`/api/avatars/${waiting}`, page.url()).href;
    await page.route(url, (route) => route.abort());
    const failure = page.waitForEvent("requestfailed", (request) => request.url() === url);
    await reload();
    await failure;
    await shown(mast, still);
    await expect(mast.locator("video")).toHaveCount(0);
  },
);
