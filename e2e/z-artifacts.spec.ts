import { expect, test, type Locator, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import type { WorkbenchSnapshot } from "../packages/protocol/src";

async function settings(page: Page, locale: "zh-CN" | "en") {
  await page.getByRole("button", { name: /^(设置|Settings)$/ }).click();
  await page.getByRole("combobox", { name: /^(语言|Language)$/ }).selectOption(locale);
  const theme = page.getByRole("combobox", { name: /^(外观|Theme)$/ });
  await theme.selectOption("system");
  await expect(theme).toBeEnabled();
  await page.getByRole("button", { name: /^(关闭|Close)$/ }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
}

async function capture(page: Page, name: string) {
  expect(
    await page
      .locator("html, .scroll, .artifact-contents, dialog[open]")
      .evaluateAll((nodes) => nodes.every((node) => node.scrollWidth === node.clientWidth)),
  ).toBe(true);
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
}

async function checkContents(surface: Locator, kind: string, name: string, heading: string) {
  if (kind === "markdown") {
    await expect(surface.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    await expect(surface.getByRole("listitem")).toHaveCount(3);
  } else if (kind === "code") {
    expect(JSON.parse(await surface.locator("pre code").innerText())[0].time).toBe("09:30");
  } else if (kind === "image") {
    const image = surface.getByRole("img", { name });
    await expect(image).toHaveAttribute("src", /^blob:/);
    await expect
      .poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth))
      .toBeGreaterThan(0);
    return image.getAttribute("src");
  } else {
    const frame = surface.locator("iframe");
    await expect(frame).toHaveAttribute("sandbox", "");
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
    test("preview and download four new deliverables without losing the conversation", async ({
      page,
      baseURL,
    }) => {
      const external: string[] = [];
      const previews: string[] = [];
      page.on("request", (req) => {
        const url = new URL(req.url());
        if (url.pathname.endsWith("/preview")) previews.push(url.pathname);
        if (url.protocol !== "blob:" && url.origin !== baseURL) external.push(url.href);
      });
      await page.goto("/");
      await page.getByRole("link", { name: /^(登录|Sign in)$/ }).click();
      await settings(page, locale);
      const draft = page.getByRole("textbox", { name: /^(消息|Message)$/ });
      await draft.fill(message);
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
      await capture(page, `${device}-cards`);
      expect(previews).toEqual([]);
      const scroll = () => page.locator(".scroll").evaluate((el) => el.scrollTop);
      const kinds = ["markdown", "code", "image", "html"];
      for (const [index, kind] of kinds.entries()) {
        const item = thread[start + index + 1];
        const part = item.parts[0];
        if (part.type !== "interaction" || part.spec.component.kind !== "artifact")
          throw new Error("Expected a file");
        const { artifactId } = part.spec.component;
        const name = artifacts.find((file) => file.id === artifactId)!.name;
        const card = articles.nth(start + index + 1);
        await expect(card.locator(".byline")).toHaveCount(index === 0 ? 1 : 0);
        const button = card.getByRole("button", {
          name: `${mobile ? "Open" : "打开"} ${name}`,
          exact: true,
        });
        const label = `${mobile ? "Preview" : "预览"} ${name}`;
        const toggle = card.getByRole("button", { name: label, exact: true });
        await toggle.scrollIntoViewIfNeeded();
        await toggle.focus();
        const download = card.getByRole("link");
        const params = new URLSearchParams({ messageId: item.id, blockId: part.blockId });
        const path = `/api/artifacts/${artifactId}`;
        await expect(download).toHaveAttribute("href", `${path}?${params}`);
        const sizes = await card.evaluateHandle((el) => {
          const positions = new Set<string>();
          const observer = new MutationObserver(() => {
            const panel = el.querySelector(".artifact-inline");
            if (panel) {
              const { top, height } = panel.getBoundingClientRect();
              positions.add(`${top}:${height}`);
            }
          });
          observer.observe(el, { childList: true, subtree: true });
          return { positions, observer };
        });
        const beforeExpand = await scroll();
        const [response] = await Promise.all([
          page.waitForResponse(`${path}/preview?${params}`),
          page.keyboard.press("Enter"),
        ]);
        expect(response.headers()["x-cobo-preview"]).toBe(kind);
        if (kind === "html") expect(response.headers()["content-type"]).toContain("text/plain");
        const inline = card.getByRole("region", { name: label, exact: true });
        const collapse = card.getByRole("button", {
          name: `${mobile ? "Hide" : "收起"} ${name}`,
          exact: true,
        });
        await checkContents(inline, kind, name, heading);
        await expect(collapse).toBeFocused();
        await expect(collapse).toHaveAttribute("aria-expanded", "true");
        await expect(inline).toBeInViewport({ ratio: 1 });
        await capture(page, `${device}-inline-${kind}`);
        const top = await scroll();
        if (index === 0) expect(top).toBe(beforeExpand);
        await button.click();
        const drawer = page.getByRole("dialog", { name, exact: true });
        await expect(drawer).toBeVisible();
        const imageUrl = await checkContents(drawer, kind, name, heading);
        expect(await scroll()).toBe(top);
        await capture(page, `${device}-${kind}`);
        const [file] = await Promise.all([
          page.waitForEvent("download"),
          drawer.getByRole("link", { name: mobile ? "Download" : "下载" }).click(),
        ]);
        expect(file.suggestedFilename()).toBe(name);
        expect(await readFile(await file.path())).toEqual(await response.body());
        if (index % 2 === 0) await page.keyboard.press("Escape");
        else await drawer.getByRole("button", { name: mobile ? "Close" : "关闭" }).click();
        await expect(drawer).toHaveCount(0);
        await expect(button).toBeFocused();
        await expect(draft).toHaveValue(unsent);
        expect(await scroll()).toBe(top);
        await expect(inline).toBeVisible();
        expect(
          await sizes.evaluate(({ positions, observer }) => {
            observer.disconnect();
            return positions.size;
          }),
        ).toBe(1);
        expect(previews).toHaveLength(index + 1);
        await collapse.press("Space");
        await expect(inline).toHaveCount(0);
        await expect(toggle).toBeFocused();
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
      const first = articles.nth(start + 1);
      const direct = first.getByRole("button", { name: /^(打开|Open) / });
      await direct.scrollIntoViewIfNeeded();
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
      expect(previews).toHaveLength(5);
      if (mobile) await settings(page, "zh-CN");
      expect(external).toEqual([]);
      expect(await page.pageErrors()).toEqual([]);
    });
  });
}
