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
} from "@playwright/test";
import { checkIcons, isIconRequest } from "./icons";
import { agentTest } from "./parity";
import { mountWork, serveWorks } from "./work-origin";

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
  if (name)
    await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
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
  await expect(frame).toHaveAttribute("src", /^\/api\/works\/[a-f0-9-]{36}\/content/);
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

test("private text work resumes at the canonical page after signing in", async ({ page }) => {
  const server = spawn("bun", ["packages/server/test/work-fixture.ts"], {
    stdio: ["ignore", "pipe", "inherit"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  try {
    const [url] = await once(createInterface({ input: server.stdout }), "line");
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/w\/[a-f0-9-]{36}$/);
    const query = "?lang=zh-CN&part=a%2Bb&part=2";
    await visit(page, url + query, 401);
    await page.getByRole("link", { name: "登录", exact: true }).click();
    await expect(page).toHaveURL(`${new URL(url).origin}/w/alex/studio/poem${query}`);
    await expect(page.getByRole("article")).toContainText("一只白鹭站在桥下");
    await expect(page.getByRole("article")).toContainText("Under the bridge");
    await expect(page.locator("iframe")).toHaveCount(0);
  } finally {
    server.kill();
  }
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
        function observe(request: Request) {
          const url = new URL(request.url());
          if (
            url.origin !== origin &&
            !(url.origin === "https://works.cohub.live" && request.resourceType() === "document")
          )
            requests.push(url.href);
        }
        page.context().on("request", observe);
        if (english) {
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
        await reload();
        await expect(chat).toHaveCount(1);
        await surface(page, locale, dark, "chat");
        await page.context().grantPermissions(["clipboard-write", "clipboard-read"], { origin });
        await chat.getByRole("button", { name: english ? /^Copy link / : /^复制链接 / }).click();
        await expect(chat.getByRole("status")).toHaveText(english ? "Copied" : "已复制");
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(origin + durable);
        const draft = page.getByRole("main").getByRole("textbox");
        await draft.fill("next version");
        async function preview(container: Locator) {
          const button = container.getByRole("button", {
            name: english ? /^Preview work / : /^预览作品 /,
          });
          await button.press("Enter");
          const drawer = page.getByRole("dialog", { name: card.title, exact: true });
          const frame = drawer.locator("iframe");
          await expect(frame).toHaveAttribute("src", `${durable}?embed=1&lang=${locale}`);
          await expect(frame).toHaveAttribute("title", card.title);
          await play(frame.contentFrame(), locale);
          await expect(frame.contentFrame().locator("header")).toHaveCount(0);
          await surface(page, locale, dark, container === chat ? "preview" : undefined);
          const close = drawer.getByRole("button", {
            name: english ? "Close preview" : "关闭预览",
          });
          await expect(close).toBeInViewport({ ratio: 1 });
          await close.click();
          await expect(drawer).toHaveCount(0);
          await expect(button).toBeFocused();
        }
        await preview(chat);
        await expect(draft).toHaveValue("next version");
        const open = chat.getByRole("link", { name: english ? /^Open work / : /^打开作品 / });
        await expect(open).toHaveAttribute("href", durable);
        const [popup] = await Promise.all([page.waitForEvent("popup"), open.click()]);
        await expect(popup).toHaveURL(origin + canonical);
        await expect(popup.locator("header")).toContainText(card.title);
        await play(popup, locale, true);
        await surface(popup, locale, dark, "standalone");
        await popup.close();
        await test.step("current member and all members", async () => {
          if (mobile)
            await page.getByRole("button", { name: /^(切换成员|Switch teammate)/ }).click();
          await page
            .getByRole("group", { name: /^(团队|Team)$/ })
            .getByRole("button", { name: "PM", exact: true })
            .click();
          await page.getByRole("button", { name: /^(交付物|Deliverables)$/ }).click();
          const panel = page.getByRole("dialog", { name: /^(交付物|Deliverables)$/ });
          const item = panel.getByRole("article", { name: card.title, exact: true });
          await expect(item).toHaveCount(0);
          await panel.getByRole("radio", { name: /^(全部|All bots)$/ }).check();
          await expect(item).toContainText("CoS");
          const time = await page.evaluate(
            ({ stamp, locale }) =>
              new Date(stamp).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" }),
            { stamp: message.createdAt, locale },
          );
          await expect(item.locator("time")).toHaveText(time);
          await expect(item.getByRole("link")).toHaveAttribute("href", durable);
          await surface(page, locale, dark, "deliverables");
          await preview(item);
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
              await checkIcons(guest, response);
              await play(guest, locale);
              await surface(guest, locale, dark);
            }
            const restricted = path("members") + query;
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
              await visit(guest, path(route) + query, code);
              await surface(guest, locale, dark);
            }
            expect(boot).toEqual([]);
            expect(await visitor.cookies()).toEqual([]);
            expect(await guest.pageErrors()).toEqual([]);
            const signed = await page.context().newPage();
            await visit(signed, restricted, 200);
            await play(signed, locale);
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
