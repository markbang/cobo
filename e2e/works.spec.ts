import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  expect,
  test,
  type FrameLocator,
  type Locator,
  type Page,
  type Request,
  type Response,
} from "@playwright/test";
import { checkIcons, isIconRequest } from "./icons";
import { agentTest } from "./parity";
import { isWorkAsset, mountWork, serveWorks } from "./work-origin";

const canonical = "/w/alice/desk/counter";
const internal =
  /PRIVATE_|interaction-json|cohub|(?:space|session|turn)Id|assetKey|accessToken|fixture-alice|Bearer |\/workspace\/|bots\/cos\/|\.agents/i;
const title = "Counter" + "Z".repeat(111) + "👩‍💻";
const subtitle = "计数".repeat(119) + "🧑‍🚀";
const job = {
  task: "制作一个公开的互动计数器，并附上链接。",
  work: { title: title + "123", subtitle: subtitle + "456" },
};

async function surface(page: Page, locale: string, dark: boolean, name?: string) {
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  expect(await page.content()).not.toMatch(internal);
  const overflow = await page
    .locator("html, .scroll, .work-card, dialog[open], .drawer-content")
    .evaluateAll((nodes) =>
      nodes
        .filter((el) => el.scrollWidth !== el.clientWidth)
        .map((el) => [el.tagName, el.className, el.scrollWidth, el.clientWidth]),
    );
  expect(overflow, name ?? page.url()).toEqual([]);
  const tone = await page.evaluate(() => {
    const html = getComputedStyle(document.documentElement);
    const body = getComputedStyle(document.body);
    const canvas = document.createElement("canvas").getContext("2d")!;
    function luminance(color: string) {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
      if (!a) return null;
      return (r * 0.2126 + g * 0.7152 + b * 0.0722) / 255;
    }
    return {
      paper: luminance(body.backgroundColor) ?? luminance(html.backgroundColor),
      ink: luminance(body.color),
    };
  });
  expect(tone.paper).not.toBeNull();
  expect(tone.ink).not.toBeNull();
  expect(dark ? tone.ink! - tone.paper! : tone.paper! - tone.ink!).toBeGreaterThan(0.4);
  if (name) {
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
  }
}

const denied = [
  "autoplay",
  "microphone",
  "camera",
  "geolocation",
  "clipboard-read",
  "clipboard-write",
  "fullscreen",
  "encrypted-media",
  "web-share",
];

function checkPolicy(response: Response, cover: boolean) {
  const headers = response.headers();
  expect(headers["cache-control"]).toContain("no-store");
  expect(headers["referrer-policy"]).toBe("no-referrer");
  expect(headers["x-frame-options"]).toBe("SAMEORIGIN");
  expect(headers["x-content-type-options"]).toBe("nosniff");
  const policy = headers["content-security-policy"].split("; ");
  expect(policy).toEqual(
    expect.arrayContaining([
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'self'",
      expect.stringMatching(/^style-src 'sha256-[a-zA-Z0-9+/=]+'$/),
      "img-src 'self'",
      "frame-src 'self' https://works.cohub.live",
    ]),
  );
  if (cover) {
    expect(policy).toContain("sandbox allow-scripts allow-same-origin");
    expect(headers["permissions-policy"].split(", ")).toEqual(
      expect.arrayContaining(denied.map((feature) => `${feature}=()`)),
    );
  }
}

async function checkCover(container: Locator, id: string, locale: string) {
  const cover = container.locator(".work-cover");
  await expect(cover).toHaveAttribute("data-state", "ready");
  await expect(cover).toBeInViewport({ ratio: 1 });
  const shell = cover.locator("iframe[inert][tabindex='-1']");
  await expect(shell).toHaveAttribute("src", `/w/${id}?embed=1&lang=${locale}&cover=1`);
  await expect(shell).toHaveAttribute("sandbox", "allow-scripts allow-same-origin");
  await expect(shell).toHaveAttribute("referrerpolicy", "no-referrer");
  expect((await shell.getAttribute("allow"))!.split("; ")).toEqual(
    expect.arrayContaining(denied.map((feature) => `${feature} 'none'`)),
  );
  await expect(shell).toHaveCSS("opacity", "1");
  const frame = shell.contentFrame().locator("main > iframe[inert][tabindex='-1']");
  await expect(frame).toHaveAttribute("src", `/api/works/${id}/content?cover=1&lang=${locale}`);
  await expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts allow-same-origin");
  await expect(frame).not.toHaveAttribute("allow");
  const counter = frame.contentFrame();
  await expect(counter.locator("html")).toHaveAttribute("lang", locale);
  await expect(counter.locator("output")).toHaveText("0");
  await expect(counter.locator("button")).toHaveText("+1");
  await expect(container).toHaveCSS("pointer-events", "auto");
  const box = await cover.evaluate((el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    const hit = document.elementFromPoint(x + width / 2, y + height / 2);
    return {
      width,
      height,
      preview: hit === el.closest(".work-card")!.querySelector(".work-preview"),
    };
  });
  expect(box.preview).toBe(true);
  expect(box.width).toBeGreaterThan(200);
  expect(box.width / box.height).toBeCloseTo(16 / 10, 2);

  // A loaded child document can still be hidden by the skeleton or a failed paint.
  const png = await cover.screenshot({ animations: "disabled" });
  const contrast = await cover.page().evaluate(
    async (data) => {
      const bitmap = await createImageBitmap(
        new Blob([new Uint8Array(data)], { type: "image/png" }),
      );
      const ctx = new OffscreenCanvas(64, 64).getContext("2d")!;
      ctx.drawImage(bitmap, 32 - bitmap.width / 2, 32 - bitmap.height / 2);
      const red = ctx.getImageData(0, 0, 64, 64).data.filter((_, i) => i % 4 === 0);
      return Math.max(...red) - Math.min(...red);
    },
    [...png],
  );
  expect(contrast).toBeGreaterThan(100);
}

const readyCover = '.work-cover[data-state="ready"] iframe';

// A web cover requests its shell, content and redirected asset; previews also redirect to the canonical page.
const webCoverRequests = 3;
const webPreviewRequests = 4;

function workLoads(page: Page) {
  const { origin } = new URL(page.url());
  const loads = { covers: 0, previews: 0 };
  page.on("request", (request) => {
    // The cross-origin asset itself has no cover flag; its content redirect does.
    const url = new URL((request.redirectedFrom() ?? request).url());
    if (url.origin !== origin || !/^\/(?:w|api\/works)\//.test(url.pathname)) return;
    if (url.searchParams.get("cover") === "1") loads.covers++;
    else loads.previews++;
  });
  return loads;
}

async function reloadWorks(page: Page, reload: () => Promise<void>) {
  // Count from the new document, not the publishing page's in-flight cover.
  const loads = page
    .waitForEvent("framenavigated", (frame) => frame === page.mainFrame())
    .then(() => workLoads(page));
  await reload();
  return loads;
}

async function pinCover(shell: Locator) {
  await expect(shell).toHaveCSS("opacity", "1");
  const original = await shell.evaluateHandle((node: HTMLIFrameElement) => ({
    node,
    host: node.parentElement,
    frame: node.contentWindow,
    doc: node.contentDocument,
  }));
  return async () => {
    expect(
      await original.evaluate(
        ({ node, host, frame, doc }, selector) =>
          node.isConnected &&
          node.parentElement === host &&
          node.matches(selector) &&
          frame !== null &&
          node.contentWindow === frame &&
          doc !== null &&
          node.contentDocument === doc,
        readyCover,
      ),
      "the ready cover must retain its iframe, browsing context and document",
    ).toBe(true);
  };
}

async function play(shell: FrameLocator | Page, locale: string, keyboard = false) {
  const frame = shell.locator("iframe");
  await expect(frame).toHaveAttribute(
    "sandbox",
    "allow-scripts allow-same-origin allow-forms allow-popups allow-downloads allow-modals allow-pointer-lock allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation",
  );
  await expect(frame).toHaveAttribute(
    "allow",
    "fullscreen; clipboard-write; microphone; autoplay; encrypted-media; web-share",
  );
  await expect(frame).toHaveAttribute(
    "src",
    /^\/api\/works\/[a-f0-9-]{36}\/content\?lang=(en|zh-CN)$/,
  );
  const counter = frame.contentFrame();
  await expect(counter.locator("html")).toHaveAttribute("lang", locale);
  await expect(counter.getByRole("status")).toHaveText("0");
  const increment = counter.getByRole("button", { name: "+1" });
  await expect(increment).toBeInViewport();
  if (keyboard) await increment.press("Enter");
  else await increment.click();
  await expect(counter.getByRole("status")).toHaveText("1");
  expect(await shell.locator("html").evaluate((el) => el.scrollWidth === el.clientWidth)).toBe(
    true,
  );
}

const errors = {
  401: ["请先登录查看", "Sign in to view this work"],
  403: ["无权查看", "You don’t have access"],
  404: ["作品不可用", "Work unavailable"],
  503: ["暂时无法加载作品", "Couldn’t load this work"],
};

async function visit(page: Page, url: string, status: 200 | keyof typeof errors) {
  const response = await page.goto(url);
  expect(response?.status(), url).toBe(status);
  expect(response!.headers()["cache-control"]).toContain("no-store");
  if (status !== 200) {
    await expect(page.locator("iframe")).toHaveCount(0);
    const language = new URL(url).searchParams.get("lang") === "en" ? 1 : 0;
    await expect(page.getByRole("heading")).toHaveText(errors[status][language]);
    await expect(page.locator("body")).not.toContainText(title);
  }
  return response!;
}

test.use({
  launchOptions: async ({ browserName }, use) => {
    expect(browserName).toBe("chromium");
    await serveWorks(use);
  },
});

test.afterEach(() => mountWork());

test("private text work resumes at the canonical page after signing in", async ({ page }) => {
  const server = spawn("bun", ["packages/server/test/work-fixture.ts"], {
    stdio: ["ignore", "pipe", "inherit"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  try {
    const [url] = await once(createInterface({ input: server.stdout }), "line");
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/w\/[a-f0-9-]{36}$/);
    const query = "?lang=zh-CN&part=a%2Bb&part=2";
    await visit(page, url + query + "&cover=1", 401);
    await visit(page, url + query, 401);
    await page.getByRole("link", { name: "登录", exact: true }).click();
    await expect(page).toHaveURL(`${new URL(url).origin}/w/alex/studio/poem${query}`);
    await expect(page.getByRole("article")).toContainText("一只白鹭站在桥下");
    await expect(page.getByRole("article")).toContainText("Under the bridge");
    await expect(page.locator("iframe")).toHaveCount(0);
    const response = await visit(page, url + query + "&cover=1", 200);
    expect(response.request().redirectedFrom()).toBeNull();
    expect(response.headers()["content-security-policy"]).toContain("; sandbox allow-same-origin");
    await expect(page.locator("header, iframe")).toHaveCount(0);
    await expect(page.getByRole("article")).toContainText("一只白鹭站在桥下");
  } finally {
    server.kill();
  }
});

const history = {
  task: "列出 48 个计数器读数。",
  answer: Array.from({ length: 48 }, (_, i) => `${i + 1}. 读数 ${i}`).join("\n"),
};
agentTest(
  "ready covers survive scrolling and empty content failures leave the full work usable",
  [{ task: job.task, work: { title: "互动计数器", subtitle: "从零开始" } }, history],
  async ({ page, workspace, send, settled, reload }) => {
    const { origin } = new URL(page.url());
    const unexpected: string[] = [];
    page.context().on("request", (request) => {
      if (new URL(request.url()).origin !== origin && !isWorkAsset(request, origin))
        unexpected.push(request.url());
    });
    const state = await settled(await send(job.task));
    const part = state.thread[1].parts[0];
    if (part.type !== "interaction" || part.spec.component.kind !== "work")
      throw new Error("Expected a work card");
    const { workId } = part.spec.component;
    mountWork(await readFile(join(workspace, "published.html")));
    const loads = await reloadWorks(page, reload);
    const chat = page.locator(".messages .work-card");
    const cover = chat.locator(".work-cover");
    const panel = page.getByRole("dialog", { name: "交付物" });
    const hosts = [await pinCover(chat.locator(readyCover))];
    expect(loads.covers).toBe(webCoverRequests);
    async function retained() {
      for (const check of hosts) await check();
      expect(loads.covers).toBe(2 * webCoverRequests);
    }
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await checkCover(chat, workId, "zh-CN");
      await surface(page, "zh-CN", false, `chat-${width}`);
      await page.getByRole("button", { name: "交付物", exact: true }).click();
      if (width === 1440) hosts.push(await pinCover(panel.locator(readyCover)));
      await checkCover(panel, workId, "zh-CN");
      await surface(page, "zh-CN", false, `deliverables-${width}`);
      await panel.getByRole("button", { name: "关闭", exact: true }).click();
      await expect(panel).not.toBeVisible();
      await retained();
    }
    await page.setViewportSize({ width: 320, height: 680 });
    await checkCover(chat, workId, "zh-CN");
    await surface(page, "zh-CN", false);
    await retained();
    await settled(await send(history.task));
    await expect(cover).not.toBeInViewport();
    await page.getByRole("button", { name: "交付物", exact: true }).click();
    await checkCover(panel, workId, "zh-CN");
    await retained();
    await panel.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(panel).not.toBeVisible();
    await expect(cover).not.toBeInViewport();
    await retained();
    await cover.scrollIntoViewIfNeeded();
    await checkCover(chat, workId, "zh-CN");
    await page.setViewportSize({ width: 840, height: 800 });
    await cover.scrollIntoViewIfNeeded();
    await checkCover(chat, workId, "zh-CN");
    await surface(page, "zh-CN", false);
    await retained();

    const inner = `${origin}/api/works/${workId}/content?cover=1&lang=zh-CN`;
    for (const status of [401, 403, 404, 503]) {
      let attempts = 0;
      await page.route(inner, (route) => {
        attempts++;
        return route.fulfill({ status, body: "" });
      });
      await reload();
      await expect(cover).not.toBeInViewport();
      await expect(cover).toHaveAttribute("data-state", "offscreen");
      expect(attempts).toBe(0);
      await cover.scrollIntoViewIfNeeded();
      await expect(cover).toHaveAttribute("data-state", "failed");
      await expect(cover).toHaveText("封面不可用");
      await expect(cover.locator("iframe")).toHaveCount(0);
      await chat.getByRole("button", { name: /^预览作品 / }).click();
      const drawer = page.getByRole("dialog", { name: "互动计数器" });
      await play(drawer.locator("iframe").contentFrame(), "zh-CN");
      await page.keyboard.press("Shift+Tab");
      await expect(drawer.getByRole("button", { name: "关闭预览" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(drawer).toHaveCount(0);
      await expect(cover).toHaveAttribute("data-state", "failed");
      expect(attempts).toBe(1);
      await page.unroute(inner);
    }
    expect(unexpected).toEqual([]);
  },
);

test.describe("mobile cover residency", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    baseURL: async ({ baseURL }, use) => {
      const server = spawn("bun", ["packages/server/test/cover-fixture.ts"], {
        stdio: ["ignore", "pipe", "inherit"],
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      });
      try {
        const [origin] = await once(createInterface({ input: server.stdout }), "line");
        expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect(origin).not.toBe(baseURL);
        await use(origin);
      } finally {
        server.kill();
      }
    },
  });

  async function publish(page: Page, count: number) {
    await page.goto("/api/auth/login");
    const loads = workLoads(page);
    const chat = page.locator(".messages .work-cover");
    await tab("交付物");
    await tab("聊天");
    for (let i = 0; i < count; i++) {
      await page.getByRole("textbox", { name: "消息" }).fill(i % 2 ? "私密作品" : "作品");
      await page.getByRole("button", { name: "发送", exact: true }).tap();
      await expect(page.getByText("我把过桥时看到的风景写成了三行诗。")).toHaveCount(i + 1);
      await expect(chat.nth(i)).toHaveAttribute("data-state", "ready");
    }
    const links = await page
      .locator(".messages .work-card a")
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("href")));
    expect(new Set(links).size).toBe(2);
    async function tab(name: string) {
      const target = page.locator(".dock:visible").getByRole("button", { name });
      await target.tap();
      await expect(target).toHaveAttribute("aria-current", "page");
      const view = name === "聊天" ? page.getByRole("main") : page.getByRole("dialog", { name });
      await expect(view).toBeInViewport({ ratio: 1 });
    }
    const deliveries = page.getByRole("dialog", { name: "交付物" }).locator(".work-cover");
    return { chat, deliveries, loads, tab };
  }

  async function show(cover: Locator) {
    await cover.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
    await expect(cover).toBeInViewport({ ratio: 1 });
    await expect(cover).toHaveAttribute("data-state", "ready");
    const shell = cover.locator("iframe");
    await expect(shell.contentFrame().locator("article")).toContainText("一只白鹭站在桥下");
    const box = (await cover.boundingBox())!;
    expect(box.width / box.height).toBeCloseTo(16 / 10, 2);
  }

  test("both hosts keep their documents and load once across round trips and all five tabs", async ({
    page,
  }) => {
    const { chat, deliveries, loads, tab } = await publish(page, 4);
    const retained: Awaited<ReturnType<typeof pinCover>>[] = [];
    async function traverse(covers: Locator, fromEnd: boolean) {
      const order = fromEnd ? [3, 2, 1, 0] : [0, 1, 2, 3];
      for (const i of order) {
        const cover = covers.nth(i);
        await show(cover);
        retained.push(await pinCover(cover.locator("iframe")));
      }
      await expect(covers.nth(order[0])).not.toBeInViewport();
      await show(covers.nth(order[0]));
      await expect(covers.nth(order[3])).not.toBeInViewport();
      await show(covers.nth(order[3]));
      for (const check of retained) await check();
    }
    await traverse(chat, true);
    expect(loads).toEqual({ covers: 4, previews: 0 });
    await tab("动态");
    const hidden = page.locator(".work-panel[inert] .work-cover");
    await expect(hidden).toHaveCount(4);
    await expect(hidden.locator("iframe")).toHaveCount(0);
    // Redirect on first intersection in the browser, without racing a timer over Playwright.
    const memory = page.locator(".dock").getByRole("button", { name: "记忆" });
    await hidden.first().evaluate(
      (cover, next) => {
        const observer = new IntersectionObserver(([entry]) => {
          if (!entry.isIntersecting || cover.closest("[inert]")) return;
          observer.disconnect();
          (next as HTMLButtonElement).click();
        });
        observer.observe(cover);
      },
      await memory.elementHandle(),
    );
    await page.locator(".dock").getByRole("button", { name: "交付物" }).tap();
    await expect(memory).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("dialog", { name: "记忆" })).toBeInViewport({ ratio: 1 });
    await expect(hidden).toHaveCount(4);
    await expect(hidden.locator("iframe")).toHaveCount(0);
    expect(loads).toEqual({ covers: 4, previews: 0 });
    await tab("交付物");
    await traverse(deliveries, false);
    expect(loads).toEqual({ covers: 8, previews: 0 });
    await tab("盯办");
    await tab("记忆");
    await tab("聊天");
    await show(chat.first());
    await surface(page, "zh-CN", false, "retained-chat");
    await tab("交付物");
    await show(deliveries.last());
    await surface(page, "zh-CN", false, "retained-deliverables");
    for (const check of retained) await check();
    expect(loads).toEqual({ covers: 8, previews: 0 });
  });

  test("sixteen visited hosts share a desk-wide budget of twelve cover frames", async ({
    page,
  }) => {
    const { chat, deliveries, tab } = await publish(page, 8);
    const frames = page.locator(".work-cover iframe");
    expect(await frames.count()).toBe(8);
    await tab("交付物");
    await expect(deliveries).toHaveCount(8);
    for (const cover of await deliveries.all()) {
      await show(cover);
      expect(await frames.count()).toBeLessThanOrEqual(12);
    }
    await expect(frames).toHaveCount(12);
    const evicted = await chat.evaluateAll((covers) =>
      covers.findIndex((cover) => !cover.querySelector("iframe")),
    );
    expect(evicted).toBeGreaterThanOrEqual(0);
    await tab("聊天");
    await show(chat.nth(evicted));
    expect(await frames.count()).toBeLessThanOrEqual(12);
  });
});

function scenario(mobile: boolean, locale: "zh-CN" | "en", dark: boolean) {
  const english = locale === "en";
  const options = {
    locale,
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    colorScheme: dark ? "dark" : "light",
    isMobile: mobile,
    hasTouch: mobile,
  } as const;
  test.describe(`${mobile ? "phone" : "desktop"} ${locale} ${options.colorScheme}`, () => {
    test.use(options);
    agentTest(
      "publish, share and play a work in chat, deliverables and a fresh browser",
      [job],
      async ({ page, workspace, send, settled, reload }) => {
        const { origin } = new URL(page.url());
        const path = (suffix: string) => `${origin}/w/alice/desk/${suffix}`;
        const requests: string[] = [];
        const fullLoads: string[] = [];
        function observe(request: Request) {
          const url = new URL(request.url());
          if (url.origin !== origin && !isWorkAsset(request, origin)) requests.push(url.href);
          if (
            url.origin === origin &&
            /^\/(?:w|api\/works)\//.test(url.pathname) &&
            url.searchParams.get("cover") !== "1"
          )
            fullLoads.push(url.href);
        }
        page.context().on("request", observe);
        if (english) {
          if (mobile) await page.getByRole("button", { name: /^切换成员/ }).click();
          await page.getByRole("button", { name: "设置" }).click();
          await page.getByRole("combobox", { name: "语言" }).selectOption("en");
          await page.getByRole("button", { name: "Close", exact: true }).click();
        }
        const state = await settled(await send(job.task));
        expect(state.decisions).toEqual([]);
        expect(state.artifacts).toEqual([]);
        expect(state.thread).toHaveLength(3);
        expect(JSON.stringify(state)).not.toMatch(internal);
        expect(JSON.stringify(state.thread.slice(0, 2))).not.toContain(origin);
        const message = state.thread[1];
        const part = message.parts[0];
        if (part.type !== "interaction" || part.spec.component.kind !== "work")
          throw new Error("Expected a work card");
        const card = part.spec.component;
        expect(card).toMatchObject({
          title: title + "…",
          subtitle: subtitle + "…",
          visibility: "public",
          workType: "web",
        });
        expect(part.spec.fallback).toContain(`/w/${card.workId}`);
        mountWork(await readFile(join(workspace, "published.html")));
        const durable = `/w/${card.workId}`;
        expect(state.thread[2]).toMatchObject({
          role: "assistant",
          parts: [
            {
              type: "markdown",
              text: `[Counter](${origin}${durable}?view=wide#start) ${canonical}`,
            },
          ],
        });
        const chat = page.locator(".messages .work-card");
        await expect(chat.getByRole("heading")).toHaveText(card.title);
        await expect(chat).toContainText(card.subtitle!);
        await expect(chat).toContainText(english ? "Web · Public" : "网页 · 公开");
        const links = page.locator(".messages .prose a");
        await expect(links).toHaveCount(2);
        expect(
          await links.evaluateAll((nodes) => nodes.map((node) => (node as HTMLAnchorElement).href)),
        ).toEqual([`${origin}${durable}?view=wide#start`, origin + canonical]);
        const embed = `${durable}?embed=1&lang=${locale}`;
        const coverResponse = page.waitForResponse(origin + embed + "&cover=1");
        const loads = await reloadWorks(page, reload);
        await expect(chat).toHaveCount(1);
        let retained = [await pinCover(chat.locator(readyCover))];
        expect(loads.covers).toBe(webCoverRequests);
        await checkCover(chat, card.workId, locale);
        const response = await coverResponse;
        expect(response.status()).toBe(200);
        checkPolicy(response, true);
        expect(page.context().pages()).toHaveLength(1);
        await surface(page, locale, dark, "chat");
        const open = chat.getByRole("link", { name: english ? /^Open work / : /^打开作品 / });
        await open.press("Shift+Tab");
        await expect(chat.locator(".work-preview")).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(open).toBeFocused();
        await page.context().grantPermissions(["clipboard-write", "clipboard-read"], { origin });
        await chat.getByRole("button", { name: english ? /^Copy link / : /^复制链接 / }).click();
        await expect(chat.getByRole("status")).toHaveText(english ? "Copied" : "已复制");
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(origin + durable);
        expect(fullLoads).toEqual([]);
        const draft = page.getByRole("main").getByRole("textbox");
        await draft.fill("next version");
        const ready = page.locator(readyCover);
        let previousHosts = 0;
        async function preview(container: Locator, keyboard = false) {
          await expect(ready).toHaveCount(retained.length);
          const { covers, previews } = loads;
          expect(covers).toBe((previousHosts + retained.length) * webCoverRequests);
          const button = container.getByRole("button", {
            name: english ? /^Preview work / : /^预览作品 /,
          });
          if (keyboard) await button.press("Enter");
          else {
            const cover = (await container.locator(".work-cover").boundingBox())!;
            const target = (await button.boundingBox())!;
            const position = {
              x: cover.x + cover.width / 2 - target.x,
              y: cover.y + cover.height / 2 - target.y,
            };
            if (mobile) await button.tap({ position });
            else await button.click({ position });
          }
          const drawer = page.getByRole("dialog", { name: card.title, exact: true });
          const frame = drawer.locator("iframe");
          await expect(frame).toHaveAttribute("src", embed);
          await expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
          await expect(frame).toHaveAttribute(
            "allow",
            "fullscreen; clipboard-write; microphone; autoplay; encrypted-media; web-share",
          );
          await expect(frame).toHaveAttribute("title", card.title);
          for (const check of retained) await check();
          await expect(page.locator(".work-card dialog iframe")).toHaveCount(1);
          await play(frame.contentFrame(), locale);
          await expect(frame.contentFrame().locator("header")).toHaveCount(0);
          await surface(
            page,
            locale,
            dark,
            !keyboard && container === chat ? "preview" : undefined,
          );
          const close = drawer.getByRole("button", {
            name: english ? "Close preview" : "关闭预览",
          });
          await expect(close).toBeInViewport({ ratio: 1 });
          const bounds = (await close.boundingBox())!;
          expect(bounds.width).toBeGreaterThanOrEqual(44);
          expect(bounds.height).toBeGreaterThanOrEqual(44);
          expect(bounds.x + bounds.width).toBeLessThanOrEqual(options.viewport.width);
          const heading = (await drawer.getByRole("heading").boundingBox())!;
          expect(heading.x + heading.width).toBeLessThanOrEqual(bounds.x);
          await close.click();
          await expect(drawer).toHaveCount(0);
          await expect(ready).toHaveCount(retained.length);
          await expect(button).toBeFocused();
          for (const check of retained) await check();
          expect(loads).toEqual({ covers, previews: previews + webPreviewRequests });
        }
        await preview(chat);
        await preview(chat, true);
        await expect(draft).toHaveValue("next version");
        await expect(open).toHaveAttribute("href", durable);
        const [popup] = await Promise.all([page.waitForEvent("popup"), open.click()]);
        await expect(popup).toHaveURL(origin + canonical);
        await expect(popup.locator("header")).toContainText(card.title);
        await play(popup, locale, true);
        await surface(popup, locale, dark, "standalone");
        await popup.close();
        await test.step("current member and all members", async () => {
          const deliveries = page.getByRole("button", { name: /^(交付物|Deliverables)$/ });
          const panel = page.getByRole("dialog", { name: /^(交付物|Deliverables)$/ });
          const item = panel.getByRole("article", { name: card.title, exact: true });
          await deliveries.click();
          retained.push(await pinCover(item.locator(readyCover)));
          await preview(item, true);
          await panel.getByRole("button", { name: /^(关闭|Close)$/ }).click();
          await expect(panel).not.toBeVisible();
          for (const check of retained) await check();
          expect(loads.covers).toBe(2 * webCoverRequests);
          if (mobile)
            await page.getByRole("button", { name: /^(切换成员|Switch teammate)/ }).click();
          await page
            .getByRole("group", { name: /^(团队|Team)$/ })
            .getByRole("button", { name: "PM", exact: true })
            .click();
          await deliveries.click();
          await expect(item).toHaveCount(0);
          await expect(ready).toHaveCount(0);
          previousHosts = retained.length;
          await panel.getByRole("radio", { name: /^(全部|All bots)$/ }).check();
          retained = [await pinCover(item.locator(readyCover))];
          await expect(item).toContainText("CoS");
          const time = await page.evaluate(
            ({ stamp, locale }) =>
              new Date(stamp).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" }),
            { stamp: message.createdAt, locale },
          );
          await expect(item.locator("time")).toHaveText(time);
          await expect(item.getByRole("link")).toHaveAttribute("href", durable);
          await checkCover(item, card.workId, locale);
          await surface(page, locale, dark, "deliverables");
          await preview(item);
          await preview(item, true);
          await panel.getByRole("radio", { name: /PM/ }).check();
          await expect(item).toHaveCount(0);
        });
        await test.step("shared links, redirects and permissions", async () => {
          const query = `?lang=${locale}&step=1&step=2&view=a%2Bb`;
          const visitor = await page.context().browser()!.newContext(options);
          visitor.on("request", observe);
          try {
            const guest = await visitor.newPage();
            const boot: string[] = [];
            guest.on("request", (req) => {
              const url = new URL(req.url());
              if (
                url.origin === origin &&
                !url.pathname.startsWith("/w/") &&
                !url.pathname.startsWith("/api/works/") &&
                !isIconRequest(req)
              )
                boot.push(url.pathname);
            });
            for (const entry of [durable, "/w/old-name/old-desk/counter"]) {
              const response = await visit(guest, origin + entry + query, 200);
              const redirect = await response.request().redirectedFrom()?.response();
              expect([302, 307]).toContain(redirect?.status());
              expect(redirect!.headers()["cache-control"]).toContain("no-store");
              await expect(guest).toHaveURL(origin + canonical + query);
              checkPolicy(response, false);
              await checkIcons(guest, response);
              await play(guest, locale);
              await surface(guest, locale, dark);
            }
            const restricted = path("members") + query;
            await visit(guest, restricted + "&cover=1", 401);
            await visit(guest, restricted, 401);
            const login = guest.getByRole("link", { name: english ? /Sign in/ : /登录/ });
            const href = new URL((await login.getAttribute("href"))!, origin);
            expect(href.origin + href.pathname).toBe(`${origin}/api/auth/login`);
            expect(href.searchParams.get("returnTo")).toBe(restricted.slice(origin.length));
            await surface(guest, locale, dark, "login");
            for (const [route, code] of [
              ["missing", 404],
              ["disabled", 404],
              ["empty", 404],
              ["busy", 503],
              ["illegal!", 404],
            ] as const) {
              await visit(guest, path(route) + query + "&cover=1", code);
              await visit(guest, path(route) + query, code);
              await surface(guest, locale, dark);
            }
            expect(boot).toEqual([]);
            expect(await visitor.cookies()).toEqual([]);
            expect(await guest.pageErrors()).toEqual([]);
            const signed = await page.context().newPage();
            await visit(signed, restricted, 200);
            await play(signed, locale);
            await visit(signed, path("denied") + query + "&cover=1", 403);
            await visit(signed, path("denied") + query, 403);
            await surface(signed, locale, dark, "denied");
            await signed.close();
          } finally {
            await visitor.close();
          }
        });
        expect(requests).toEqual([]);
      },
    );
  });
}

for (const mobile of [false, true]) {
  for (const locale of ["zh-CN", "en"] as const) {
    for (const dark of [false, true]) scenario(mobile, locale, dark);
  }
}
