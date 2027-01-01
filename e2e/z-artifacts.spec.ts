import { expect, type Locator, type Page, type Response } from "@playwright/test";
import { test } from "./demo-locale";
import { readFile } from "node:fs/promises";
import type { WorkbenchSnapshot } from "../packages/protocol/src";

async function settings(page: Page, locale: "zh-CN" | "en") {
  if (page.viewportSize()!.width < 840) await page.locator(".switch-member").click();
  await page.getByRole("button", { name: /^(设置|Settings)$/ }).click();
  await page.getByRole("combobox", { name: /^(语言|Language)$/ }).selectOption(locale);
  const theme = page.getByRole("combobox", { name: /^(外观|Theme)$/ });
  await theme.selectOption("system");
  await expect(theme).toBeEnabled();
  await page.getByRole("button", { name: /^(关闭|Close)$/ }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
}

async function capture(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  expect(
    await page
      .locator("html, .scroll, .artifact-contents, dialog[open], dialog[open] .drawer-content")
      .evaluateAll((nodes) => nodes.every((node) => node.scrollWidth === node.clientWidth)),
  ).toBe(true);
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
}

async function checkContents(surface: Locator, kind: string, name: string, heading: string) {
  if (kind === "markdown") {
    await expect(surface.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    await expect(surface.getByRole("listitem")).toHaveCount(3);
    await expect(surface.locator("strong")).toHaveText(["09:30", "11:00", "15:00"]);
    await expect(surface.locator("p")).toHaveText(
      /^(先定封面，再送印。|Pick the cover before the print deadline\.)$/,
    );
  } else if (kind === "code") {
    expect(JSON.parse(await surface.locator("pre code").innerText())[0].time).toBe("09:30");
  } else if (kind === "image") {
    const image = surface.getByRole("img", { name });
    await expect(image).toHaveAttribute("src", /^blob:/);
    const picture = await image.evaluate(async (el: HTMLImageElement) => {
      await el.decode();
      const ctx = new OffscreenCanvas(16, 16).getContext("2d")!;
      ctx.drawImage(el, 0, 0, 16, 16);
      const pixels = new Uint32Array(ctx.getImageData(0, 0, 16, 16).data.buffer);
      return {
        colors: new Set(pixels).size,
        width: el.naturalWidth,
        height: el.naturalHeight,
        rendered: el.getBoundingClientRect().width,
        src: el.src,
      };
    });
    expect(picture.width).toBeGreaterThan(300);
    expect(picture.height).toBeGreaterThan(160);
    expect(picture.colors).toBeGreaterThan(3);
    expect(picture.rendered).toBeGreaterThan(240);
    return picture.src;
  } else {
    const frame = surface.locator("iframe");
    await expect(frame).toHaveAttribute("sandbox", "");
    await expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
    await expect(
      frame.contentFrame().locator('meta[http-equiv="Content-Security-Policy"]'),
    ).toHaveAttribute("content", /default-src 'none'/);
    await expect(frame.contentFrame().getByRole("heading", { name: heading })).toBeVisible();
    await expect(frame.contentFrame().locator("time")).toHaveCount(3);
    expect(
      await frame
        .contentFrame()
        .locator("html")
        .evaluate((el) => el.scrollWidth === el.clientWidth),
    ).toBe(true);
  }
}

async function previewCountAfterScroll(page: Page, previews: string[], beforeScroll: number) {
  const cards = page.locator(".artifact:has(> .artifact-open)");
  const visible = await cards.evaluateAll((nodes: Element[]) => {
    if (!nodes.length) return [];
    return new Promise<number[]>((resolve) => {
      const observer = new IntersectionObserver((entries) => {
        observer.disconnect();
        resolve(entries.filter((e) => e.isIntersecting).map((e) => nodes.indexOf(e.target)));
      });
      for (const node of nodes) observer.observe(node);
    });
  });
  expect(visible.length).toBeGreaterThan(0);
  for (const index of visible) {
    const excerpt = cards.nth(index).locator(".artifact-excerpt > :is(.prose, pre, img, iframe)");
    await expect(excerpt).toHaveCount(1);
  }
  const requests = previews.slice(beforeScroll);
  expect(requests).toEqual([...new Set(requests)]);
  return previews.length;
}

async function checkCard(
  card: Locator,
  kind: string,
  name: string,
  heading: string,
  mobile: boolean,
) {
  const button = card.getByRole("button", {
    name: `${mobile ? "Open" : "打开"} ${name}`,
    exact: true,
  });
  const inline = card.getByRole("region", {
    name: `${mobile ? "Preview" : "预览"} ${name}`,
    exact: true,
  });
  await button.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await expect(button).toHaveAttribute("aria-haspopup", "dialog");
  await expect(card.getByRole("button")).toHaveCount(1);
  await expect(card.getByRole("link")).toHaveCount(0);
  await checkContents(inline, kind, name, heading);
  await expect(inline).toBeInViewport({ ratio: 1 });
  const [hit, content] = await button
    .or(inline)
    .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()));
  expect(hit).toEqual(content);
  if (kind === "image") {
    await expect(inline).toHaveText("");
    const image = inline.getByRole("img");
    await expect(image).toBeInViewport({ ratio: 1 });
    expect(
      await image.evaluate((el) => parseFloat(getComputedStyle(el).borderRadius)),
    ).toBeGreaterThan(0);
    const bounds = (await image.boundingBox())!;
    expect(bounds.height).toBeGreaterThan(130);
    expect(bounds.height).toBeLessThanOrEqual(340);
  } else {
    await expect(inline.locator("bdi")).toHaveText(name);
    const excerpt = inline.locator(".artifact-excerpt");
    await expect(excerpt).toHaveCSS("mask-image", /linear-gradient/);
    if (kind === "html") await expect(excerpt.locator("iframe")).toHaveAttribute("inert");
    if (kind === "code")
      expect(await excerpt.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  }
  return { button, inline };
}

for (const mobile of [false, true]) {
  const device = mobile ? "phone" : "desktop";
  const locale = mobile ? "en" : "zh-CN";
  const message = mobile ? "Deliverables" : "交付物";
  const heading = mobile ? "Wednesday briefing" : "周三晨报";
  test.describe(device, () => {
    test.use({
      locale,
      colorScheme: mobile ? "dark" : "light",
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile,
      hasTouch: mobile,
    });
    test("unsupported files stay download-only and a long HTML title leaves room to close and retry", async ({
      page,
    }) => {
      const MiB = 1024 * 1024;
      const blocked = [
        { id: "binary", name: "档案.exe", mime: "application/octet-stream", size: 256 },
        { id: "svg", name: "封面.svg", mime: "image/svg+xml", size: 512 },
        { id: "large", name: "大图.png", mime: "image/png", size: 12 * MiB + 1 },
        { id: "text", name: "原稿.md", mime: "text/markdown", size: 2 * MiB + 1 },
      ];
      const name = `${"年度创作计划-".repeat(24)}终稿.html`;
      const artifacts = [...blocked, { id: "doc", name, mime: "text/html" }];
      const data: WorkbenchSnapshot = {
        viewer: {
          id: "viewer",
          displayName: "Alex",
          preferences: { locale, theme: "system", notifications: true },
        },
        cursor: 1,
        decisions: [],
        memory: [],
        notifications: [],
        loops: [],
        artifacts,
        thread: artifacts.map(({ id, name }, index) => ({
          id: `reply-${id}`,
          role: "assistant",
          status: "complete",
          createdAt: index + 1,
          parts: [
            {
              type: "interaction",
              blockId: `file-${id}`,
              spec: {
                version: 1,
                fallback: name,
                component: { kind: "artifact", artifactId: id, title: name },
              },
            },
          ],
        })),
      };
      const requests: string[] = [];
      const preview = "/api/artifacts/doc/preview?messageId=reply-doc&blockId=file-doc";
      await page.route("**/api/**", (route) => {
        const { pathname, search } = new URL(route.request().url());
        if (pathname === "/api/workbench") return route.fulfill({ json: data });
        if (pathname === "/api/events") return route.fulfill({ status: 204 });
        requests.push(pathname + search);
        if (pathname + search !== preview) return route.abort();
        if (requests.length === 1)
          return route.fulfill({ status: 404, json: { error: "not_found" } });
        return route.fulfill({
          contentType: "text/plain",
          headers: { "X-Cobo-Preview": "html" },
          body: `<h1>创作计划</h1><script>document.title = "unsafe"</script><a href="/api/help">资料</a><img src="/api/tracker">`,
        });
      });
      await page.goto("/");
      const chat = page.locator(".messages");
      for (const file of blocked) {
        const link = chat.getByRole("link", {
          name: `${mobile ? "Download" : "下载"} ${file.name}`,
        });
        await expect(link).toBeInViewport({ ratio: 1 });
        await expect(link).toHaveAttribute("download");
        await expect(link).toHaveAttribute(
          "href",
          `/api/artifacts/${file.id}?messageId=reply-${file.id}&blockId=file-${file.id}`,
        );
      }
      const failed = mobile ? "Preview unavailable" : "无法预览";
      await expect(chat.getByRole("alert")).toHaveText(failed);
      expect(requests).toEqual([preview]);
      await chat.getByRole("button", { name: `${mobile ? "Open" : "打开"} ${name}` }).click();
      const dialog = page.getByRole("dialog", { name });
      await expect(dialog.getByRole("alert")).toHaveText(failed);
      await expect(dialog.getByRole("link")).toHaveAttribute("download");
      const close = dialog.getByRole("button", { name: mobile ? "Close" : "关闭" });
      await close.click({ trial: true });
      await expect(close).toBeInViewport({ ratio: 1 });
      const box = (await close.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(mobile ? 44 : 40);
      expect(box.height).toBeGreaterThanOrEqual(mobile ? 44 : 40);
      expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
      const title = dialog.getByRole("heading", { name });
      expect(await title.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
      expect(await title.evaluate((el) => el.getBoundingClientRect().right)).toBeLessThan(box.x);
      await capture(page, `${device}-unavailable`);
      await dialog.getByRole("button", { name: mobile ? "Retry" : "重试" }).click();
      const frame = dialog.locator("iframe");
      await expect(frame).toHaveAttribute("sandbox", "");
      await expect(frame.contentFrame().getByRole("heading", { name: "创作计划" })).toBeVisible();
      await expect(frame.contentFrame().locator("script, img, a, [href], [src]")).toHaveCount(0);
      await expect(dialog.getByRole("alert")).toHaveCount(0);
      await close.click();
      await expect(dialog).toHaveCount(0);
      await expect(chat.locator("iframe[inert]")).toHaveCount(1);
      expect(requests).toEqual([preview, preview]);
      expect(await page.pageErrors()).toEqual([]);
    });

    test("preview and download four new deliverables without losing the conversation", async ({
      page,
      baseURL,
    }) => {
      const external: string[] = [];
      const previews: string[] = [];
      const responses = new Map<string, Response>();
      const downloads: string[] = [];
      const expected: string[] = [];
      page.on("download", (file) => downloads.push(file.url()));
      page.on("response", (response) => {
        if (new URL(response.url()).pathname.endsWith("/preview"))
          responses.set(response.url(), response);
      });
      page.on("request", (req) => {
        const url = new URL(req.url());
        if (url.pathname.endsWith("/preview")) previews.push(url.href);
        else if (url.pathname.startsWith("/api/artifacts/") && !expected.includes(url.href))
          external.push(url.href);
        if (url.protocol !== "blob:" && url.origin !== baseURL) external.push(url.href);
      });
      await page.goto("/");
      await page.getByRole("link", { name: /^(登录|Sign in)$/ }).click();
      await settings(page, locale);
      const draft = page.getByRole("textbox", { name: /^(消息|Message)$/ });
      await draft.fill(message);
      const sizes = await page.evaluateHandle(() => {
        const positions = new Map<Element, Set<string>>();
        const observer = new MutationObserver(() => {
          for (const el of document.querySelectorAll<HTMLElement>(".artifact > section")) {
            const seen = positions.get(el) ?? new Set<string>();
            seen.add(`${el.offsetTop}:${el.offsetWidth}:${el.offsetHeight}`);
            positions.set(el, seen);
          }
        });
        observer.observe(document.body, { childList: true, subtree: true });
        return { positions, observer };
      });
      const [sent] = await Promise.all([
        page.waitForResponse("/api/messages"),
        page.getByRole("button", { name: /^(发送|Send)$/ }).click(),
      ]);
      expect(sent.ok()).toBe(true);
      const { thread, artifacts }: WorkbenchSnapshot = await sent.json();
      const start = thread.length - 5;
      expect(thread[start].role).toBe("user");
      const articles = page.locator(".messages > article");
      await expect(articles.nth(start)).toHaveText(message);
      await expect(draft).toHaveValue("");
      const unsent = mobile ? "Check the print deadline" : "再确认一下送印时间";
      await draft.fill(unsent);
      const scroll = () => page.locator(".scroll").evaluate((el) => el.scrollTop);
      const panel = page.getByRole("dialog", { name: message, exact: true });
      const close = mobile ? "Close" : "关闭";
      const kinds = ["markdown", "code", "image", "html"];
      const files = kinds.map((kind, index) => {
        const item = thread[start + index + 1];
        const part = item.parts[0];
        if (part.type !== "interaction" || part.spec.component.kind !== "artifact")
          throw new Error("Expected a file");
        const { artifactId } = part.spec.component;
        const name = artifacts.find((file) => file.id === artifactId)!.name;
        const params = new URLSearchParams({ messageId: item.id, blockId: part.blockId });
        const path = `/api/artifacts/${artifactId}`;
        return {
          kind,
          name,
          href: `${path}?${params}`,
          preview: `${baseURL}${path}/preview?${params}`,
        };
      });
      await checkContents(articles.nth(start + 3), "image", files[2].name, heading);
      await checkContents(articles.nth(start + 4), "html", files[3].name, heading);
      await capture(page, `${device}-cards`);
      for (const inPanel of [false, true]) {
        if (inPanel) {
          responses.clear();
          await page.getByRole("button", { name: message, exact: true }).click();
          await expect(panel).toBeVisible();
          await panel.evaluate((el) =>
            Promise.all(el.getAnimations().map((animation) => animation.finished)),
          );
        }
        for (const [index, { kind, name, href, preview }] of files.entries()) {
          const card = inPanel
            ? panel.getByRole("article", { name, exact: true }).first()
            : articles.nth(start + index + 1);
          if (!inPanel) {
            await expect(card.locator(".byline")).toHaveCount(0);
            await expect(card).toHaveAttribute("data-continued", String(index > 0));
          }
          const beforeScroll = previews.length;
          const { button, inline } = await checkCard(card, kind, name, heading, mobile);
          const response = responses.get(preview)!;
          expect(response.ok()).toBe(true);
          expect(response.headers()["x-cobo-preview"]).toBe(kind);
          if (kind === "html") expect(response.headers()["content-type"]).toContain("text/plain");
          const prefix = inPanel ? `${device}-panel` : device;
          await capture(page, `${prefix}-inline-${kind}`);
          const count = await previewCountAfterScroll(page, previews, beforeScroll);
          const initial = await inline.boundingBox();
          const top = await scroll();
          if (index === 0) await button.press("Space");
          else await button.click();
          const drawer = page.getByRole("dialog", { name, exact: true });
          await expect(drawer).toBeVisible();
          const imageUrl = await checkContents(drawer, kind, name, heading);
          expect(await scroll()).toBe(top);
          await capture(page, `${prefix}-${kind}`);
          const link = drawer.getByRole("link", { name: mobile ? "Download" : "下载" });
          await expect(link).toHaveAttribute("href", href);
          await expect(link).toHaveAttribute("download");
          expect(downloads).toEqual(expected);
          expected.push(baseURL + href);
          const [file] = await Promise.all([page.waitForEvent("download"), link.click()]);
          expect(file.suggestedFilename()).toBe(name);
          expect(await readFile(await file.path())).toEqual(await response.body());
          if (index % 2 === 0) await page.keyboard.press("Escape");
          else await drawer.getByRole("button", { name: close }).click();
          await expect(drawer).toHaveCount(0);
          await expect(button).toBeFocused();
          if (!inPanel) await expect(draft).toHaveValue(unsent);
          expect(await scroll()).toBe(top);
          await expect(inline).toBeVisible();
          expect(await inline.evaluate((el, { positions }) => positions.get(el)?.size, sizes)).toBe(
            1,
          );
          expect(await inline.boundingBox()).toEqual(initial);
          expect(previews).toHaveLength(count);
          if (imageUrl) {
            const revoked = await page.evaluate(async (url) => {
              const probe = new Image();
              probe.src = url;
              return probe.decode().then(
                () => false,
                () => true,
              );
            }, imageUrl);
            expect(revoked).toBe(true);
          }
        }
      }
      await sizes.evaluate(({ observer }) => observer.disconnect());
      await panel.getByRole("button", { name: close }).click();
      await expect(draft).toHaveValue(unsent);
      const first = articles.nth(start + 1);
      const direct = first.getByRole("button", { name: /^(打开|Open) / });
      const beforeScroll = previews.length;
      await direct.scrollIntoViewIfNeeded();
      await checkContents(first, "markdown", `${heading}.md`, heading);
      const count = await previewCountAfterScroll(page, previews, beforeScroll);
      const reading = await scroll();
      await direct.press("Enter");
      const modal = page.getByRole("dialog", { name: `${heading}.md` });
      await checkContents(modal, "markdown", `${heading}.md`, heading);
      const next = await page.request.post("/api/messages", { data: { text: message } });
      expect(next.ok()).toBe(true);
      await expect(articles).toHaveCount(thread.length + 5);
      await expect(modal).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(direct).toBeFocused();
      expect(await scroll()).toBe(reading);
      await expect(draft).toHaveValue(unsent);
      expect(previews).toHaveLength(count);
      expect(downloads).toEqual(expected);
      if (mobile) await settings(page, "zh-CN");
      expect(external).toEqual([]);
      expect(await page.pageErrors()).toEqual([]);
    });
  });
}
