import { writeFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { portraitTest } from "./avatar/fixture";
import { expectPlaying, shown, watchPortrait } from "./avatar/frames";

const portrait = (page: Page) => page.locator(".mast h1 button");
const capture = (page: Page, name: string) =>
  page.screenshot({ path: test.info().outputPath(`${name}.png`) });

async function record(page: Page, action: () => Promise<void>) {
  const watch = await portrait(page).evaluateHandle(watchPortrait);
  let metrics;
  try {
    await action();
  } finally {
    metrics = await watch.evaluate((stop) => stop());
    await writeFile(test.info().outputPath("avatar-frames.json"), JSON.stringify(metrics));
  }
  expect(metrics.initial).toMatchObject({ width: 40, height: 40 });
  expect(metrics.cls).toBe(0);
  expect(metrics.errors).toEqual([]);
  expect(metrics.frames.length).toBeGreaterThan(0);
  return metrics.frames;
}

portraitTest(
  "slow split GIF and native Range video keep the previous decoded frame",
  async ({ page, ids, push, hold, requests }) => {
    const mast = portrait(page);
    await shown(mast, ids.idle);
    expect(new Set(requests.map(({ id }) => id))).toEqual(new Set([ids.still, ids.idle]));
    const frames = await record(page, async () => {
      for (const [slot, duration, previous] of [
        ["thinking", 1200, ids.idle],
        ["working", 8300, ids.thinking],
      ] as const) {
        const video = slot === "working";
        const url = new URL(`/api/avatars/${ids[slot]}`, page.url()).href;
        const release = hold(ids[slot]);
        const header = page.waitForResponse(url);
        push(slot);
        const response = await header;
        expect(response.status()).toBe(video ? 206 : 200);
        expect(response.request().resourceType()).toBe(video ? "media" : "image");
        expect(response.headers()).toMatchObject({
          "cache-control": "private, no-store",
          "content-security-policy":
            "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; sandbox",
          "cross-origin-resource-policy": "same-origin",
          "x-content-type-options": "nosniff",
        });
        if (video) expect(response.request().headers().range).toMatch(/^bytes=0-/);
        const deadline = await page.evaluate((ms) => performance.now() + ms, duration);
        await page.waitForFunction((end) => performance.now() >= end, deadline);
        await capture(page, `partial-${slot}`);
        await shown(mast, previous);
        release();
        const media = await shown(mast, ids[slot]);
        if (video) await expectPlaying(media);
        await capture(page, `ready-${slot}`);
      }
      const invalid = await page.request.get(
        new URL(`/api/avatars/${ids.working}`, page.url()).href,
        { headers: { Range: "bytes=999999-" } },
      );
      expect(invalid.status()).toBe(416);
      expect(invalid.headers()["content-range"]).toMatch(/^bytes \*\/\d+$/);
    });
    for (const [state, old, next, delay] of [
      ["思考中", ids.idle, ids.thinking, 1000],
      ["处理中", ids.thinking, ids.working, 8000],
    ] as const) {
      const samples = frames.filter((frame) => frame.state === state);
      expect([...new Set(samples.flatMap((frame) => frame.visible))]).toEqual([old, next]);
      const switched = samples.findIndex((frame) => frame.visible[0] === next);
      expect(samples[switched].time - samples[0].time).toBeGreaterThan(delay);
      expect(samples.slice(switched).every((frame) => frame.visible[0] === next)).toBe(true);
    }
  },
);

portraitTest(
  "rapid changes never resume stale video or reload a warm slot",
  async ({ page, ids, push, requests, hold }) => {
    const mast = portrait(page);
    const status = page.locator(".mast [role=status]");
    await shown(mast, ids.idle);
    let warm = 0;
    const all = await record(page, async () => {
      push("thinking");
      await shown(mast, ids.thinking);
      const release = hold(ids.working);
      const partial = page.waitForResponse(`**/api/avatars/${ids.working}`);
      push("working");
      await partial;
      push("done");
      await shown(mast, ids.idle);
      release();
      push("thinking");
      await shown(mast, ids.thinking);
      push("working");
      const webm = await shown(mast, ids.working);
      await expectPlaying(webm);
      push("waiting");
      const mp4 = await shown(mast, ids.waiting, 16);
      await expectPlaying(mp4);
      push("error");
      await shown(mast, ids.error);
      const loaded = requests.slice();
      warm = await page.evaluate(() => performance.now());
      for (const [state, name] of [
        ["done", "已完成"],
        ["thinking", "思考中"],
        ["working", "处理中"],
        ["done", "已完成"],
        ["thinking", "思考中"],
        ["working", "处理中"],
        ["waiting", "等你拍板"],
        ["working", "处理中"],
        ["error", "未完成"],
      ] as const) {
        push(state);
        await expect(status).toHaveText(name);
        await page.evaluate(() => new Promise(requestAnimationFrame));
      }
      await capture(page, "resident-error");
      expect(requests).toEqual(loaded);
      await expect(mast.locator("img,video")).toHaveCount(6);
      for (const video of [webm, mp4]) {
        await expect(video).toBeHidden();
        await expect(video).toHaveJSProperty("paused", true);
      }
    });
    const frames = all.filter((frame) => frame.time >= warm);
    const states = {
      已完成: ids.idle,
      思考中: ids.thinking,
      处理中: ids.working,
      等你拍板: ids.waiting,
      未完成: ids.error,
    };
    expect(new Set(frames.map((frame) => frame.state))).toEqual(new Set(Object.keys(states)));
    for (const frame of frames) {
      const id = states[frame.state as keyof typeof states];
      expect(frame.visible).toEqual([id]);
      expect(frame.playing).toEqual([ids.working, ids.waiting].includes(id) ? [id] : []);
    }
  },
);

portraitTest(
  "a failed download falls back to still and retries on re-entry and online",
  async ({ page, ids, push, requests, cdp, hold }) => {
    const mast = portrait(page);
    await shown(mast, ids.idle);
    await record(page, async () => {
      for (const slot of ["thinking", "working"] as const) {
        const url = new URL(`/api/avatars/${ids[slot]}`, page.url()).href;
        const failed = page.waitForEvent("requestfailed", (req) => req.url() === url);
        if (slot === "thinking") {
          const release = hold(ids[slot]);
          const partial = page.waitForResponse(url);
          push(slot);
          await partial;
          release("interrupt");
        } else {
          await page.route(url, (route) => route.abort("connectionreset"), { times: 1 });
          push(slot);
        }
        await failed;
        await shown(mast, ids.still);
        await capture(page, `failed-${slot}`);
        if (slot === "thinking") {
          push("done");
          await shown(mast, ids.idle);
          push(slot);
        } else {
          const conditions = { latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
          await cdp.send("Network.emulateNetworkConditions", { ...conditions, offline: true });
          await page.waitForFunction(() => !navigator.onLine);
          await cdp.send("Network.emulateNetworkConditions", { ...conditions, offline: false });
          await page.waitForFunction(() => navigator.onLine);
        }
        const media = await shown(mast, ids[slot]);
        if (slot === "working") await expectPlaying(media);
        expect(requests.filter(({ id }) => id === ids[slot])).toHaveLength(2);
        await capture(page, `recovered-${slot}`);
      }
    });
  },
);

portraitTest(
  "replaced, removed, covered and offscreen avatars release resident videos",
  async ({ page, ids, push, change, bot }) => {
    const mast = portrait(page);
    await shown(mast, ids.idle);
    push("working");
    const first = await shown(mast, ids.working);
    await expectPlaying(first);
    const old = await first.elementHandle();
    push("thinking");
    await shown(mast, ids.thinking);
    await change("working", "waiting");
    push("thinking");
    await expect(first).toHaveCount(0);
    expect(await old!.evaluate((el: HTMLVideoElement) => !el.isConnected && el.paused)).toBe(true);
    const replacement = bot.appearance!.working!.id;
    expect(replacement).not.toBe(ids.working);
    push("working");
    const video = await shown(mast, replacement, 16);
    await expectPlaying(video);
    const hidden = mast.locator(`:is(img,video):not([src$="/${ids.still}"])`);
    for (const cover of ["modal", "offscreen"] as const) {
      const handle = await video.elementHandle();
      if (cover === "modal") await mast.click();
      else
        await mast.evaluate((el) => {
          el.style.transform = "translateY(-200vh)";
        });
      await expect(hidden).toHaveCount(0);
      expect(await handle!.evaluate((el: HTMLVideoElement) => !el.isConnected && el.paused)).toBe(
        true,
      );
      if (cover === "modal") await page.keyboard.press("Escape");
      else await mast.evaluate((el) => el.style.removeProperty("transform"));
      await expectPlaying(await shown(mast, replacement, 16));
    }
    await change("working");
    push("working");
    await expect(video).toHaveCount(0);
    await shown(mast, ids.still);
    push("waiting");
    await expectPlaying(await shown(mast, ids.waiting, 16));
    await change();
    push("waiting");
    await expect(mast.locator("img,video")).toHaveCount(0);
    await expect(mast.locator("svg")).toBeInViewport({ ratio: 1 });
    await capture(page, "preset");
  },
);

portraitTest(
  "switching members and signing out discard every resident layer",
  async ({ page, ids, push, requests }) => {
    const mast = portrait(page);
    await shown(mast, ids.idle);
    push("working");
    const video = await shown(mast, ids.working);
    await expectPlaying(video);
    const handle = await video.elementHandle();
    const before = requests.slice();
    const team = page.locator(".rail .roster");
    await team.getByRole("button", { name: "PM", exact: true }).click();
    await expect(mast.locator("img,video")).toHaveCount(0);
    await expect(mast.locator("svg")).toBeVisible();
    expect(await handle!.evaluate((el: HTMLVideoElement) => !el.isConnected && el.paused)).toBe(
      true,
    );
    expect(requests).toEqual(before);
    await team.getByRole("button", { name: "CoS", exact: true }).click();
    await expectPlaying(await shown(mast, ids.working));
    const current = await video.elementHandle();
    await page.route("**/api/workbench", (route) =>
      route.fulfill({ status: 401, json: { error: "unauthorized" } }),
    );
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.getByRole("link", { name: "登录" })).toBeVisible();
    await expect(page.locator('video,img[src*="/api/avatars/"]')).toHaveCount(0);
    expect(await current!.evaluate((el: HTMLVideoElement) => !el.isConnected && el.paused)).toBe(
      true,
    );
  },
);

portraitTest(
  "all viewport, language and theme combinations fit with motion, reduced motion and forced colors",
  async ({ page, ids, push, preferences }) => {
    const mast = portrait(page);
    await shown(mast, ids.idle);
    const matrix = [];
    for (const locale of ["zh-CN", "en"] as const) {
      for (const theme of ["light", "dark"] as const) {
        Object.assign(preferences, { locale, theme });
        push("working");
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
        await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute("content", theme);
        for (const width of [320, 390, 840, 1440]) {
          await page.setViewportSize({ width, height: width < 840 ? 844 : 900 });
          for (const [reducedMotion, forcedColors] of [
            ["no-preference", "none"],
            ["no-preference", "active"],
            ["reduce", "active"],
            ["reduce", "none"],
          ] as const) {
            await page.emulateMedia({ reducedMotion, forcedColors });
            if (reducedMotion === "reduce") {
              await shown(mast, ids.still);
              await expect(mast.locator(`:is(img,video):not([src$="/${ids.still}"])`)).toHaveCount(
                0,
              );
              await expect(page.locator("video")).toHaveCount(0);
            } else await expectPlaying(await shown(mast, ids.working));
            const widths = await page
              .locator("html, .mast, .conversation")
              .evaluateAll((els) => els.map((el) => el.scrollWidth - el.clientWidth));
            const bounds = await mast.locator(":scope > :first-child").boundingBox();
            matrix.push({ locale, theme, width, reducedMotion, forcedColors, widths, bounds });
            expect(widths).toEqual([0, 0, 0]);
            expect(bounds).toMatchObject({ width: 40, height: 40 });
            if (forcedColors === "active" || width === 320)
              await capture(page, `${locale}-${theme}-${width}-${reducedMotion}-${forcedColors}`);
          }
        }
      }
    }
    await writeFile(test.info().outputPath("matrix.json"), JSON.stringify(matrix));
  },
);
