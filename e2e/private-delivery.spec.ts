import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { agentTest } from "./parity";

async function fingerprint(path: string) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { size, sha256: hash.digest("hex") };
}

const uuid = "f93f98db-b21f-40af-a507-eac2b3ad05a4";
const docs = `https://example.org/docs/${uuid}`;
const release = `https://example.org/releases?id=${uuid}#download`;
const manual = `https://example.org/manual#${uuid}`;
const notes = `https://example.org/${uuid}/notes`;
const rejected =
  "[甲](javascript:void) [乙](data:text/plain,test) [丙](vbscript:void) [丁](/api/help)";
const text = `说明见[文档](${docs})，版本页：${release}\n\n${rejected}`;
const title = `[上手指南](${manual})`;
const spec = {
  version: 1,
  fallback: `${title} 和 ${notes}`,
  component: { kind: "options", title, options: [{ id: "more", label: "更多资料" }] },
};
const resources = {
  task: "给我项目文档和版本链接，再列一下参考资料。",
  invalidCommands: [
    ["say", "<interaction-json>{}</interaction-json>"],
    ["card", JSON.stringify({ ...spec, fallback: "bad\0text" })],
    [
      "card",
      JSON.stringify({ ...spec, component: { ...spec.component, title: "<interaction-json>" } }),
    ],
    ["card", JSON.stringify({ ...spec, version: 2 })],
    [
      "card",
      JSON.stringify({
        ...spec,
        component: { kind: "artifact", title: "附件", artifactId: "forged" },
      }),
    ],
    [
      "card",
      JSON.stringify({
        ...spec,
        component: {
          kind: "work",
          title: "作品",
          workId: uuid,
          workType: "web",
          visibility: "public",
        },
      }),
    ],
  ],
  commands: [
    ["say", text],
    ["card", JSON.stringify(spec)],
  ],
};

async function attachment(card: Locator, name: string, path: string, label: string) {
  const link = card.getByRole("link", { name: `下载 ${name}`, exact: true });
  await expect(link).toHaveAttribute("href", path);
  await expect(link).toHaveAttribute("download");
  await expect(link).toContainText(label);
  await expect(link.locator("bdi")).toHaveText(name);
  await expect(card.getByRole("button")).toHaveCount(0);
  await expect(card.getByRole("region")).toHaveCount(0);
  await expect(link).toBeInViewport({ ratio: 1 });
  const box = (await link.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeLessThanOrEqual(56);
  expect(await link.evaluate((el) => el.scrollWidth === el.clientWidth)).toBe(true);
  return link;
}

const checklist = {
  task: "给我一份送印清单。",
  file: {
    name: "清单.md",
    content: `# 送印清单\n\n**打样**：确认纸张与色彩。\n\n${rejected}\n\n<img src="/api/tracker">\n\n${"检查出血、裁切线和页码。\n\n".repeat(130)}## 完成送印\n`,
  },
};

async function capture(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  expect(
    await page
      .locator("html, .scroll, .messages")
      .evaluateAll((els) => els.every((el) => el.scrollWidth === el.clientWidth)),
  ).toBe(true);
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
}

for (const mobile of [false, true]) {
  const device = mobile ? "phone" : "desktop";
  test.describe(device, () => {
    test.use({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      colorScheme: mobile ? "dark" : "light",
      isMobile: mobile,
      hasTouch: mobile,
    });

    for (const [ext, mime] of [
      ["apk", "application/vnd.android.package-archive"],
      ["zip", "application/zip"],
    ]) {
      const project = {
        task: "把这个公开项目打包发我试试。",
        file: { name: `试用版 1.2.3.${ext}`, zip: true },
      } as const;
      agentTest(
        `one private CLI ${ext} downloads intact without a decision or preview`,
        [project],
        async ({ page, workspace, send, settled, reload }) => {
          const requests: string[] = [];
          const downloads: string[] = [];
          const origin = new URL(page.url()).origin;
          page.on("download", (file) => downloads.push(file.url()));
          page.on("request", (req) => {
            const url = new URL(req.url());
            if (url.origin !== origin || url.pathname.startsWith("/api/artifacts/"))
              requests.push(url.href);
          });
          const { name } = project.file;
          const state = await settled(await send(project.task));
          const source = (await readdir(workspace, { recursive: true })).find((path) =>
            path.endsWith(`/${name}`),
          )!;
          const expected = await fingerprint(join(workspace, source));
          expect(expected.size).toBeGreaterThan(31 * 1024 * 1024);
          expect(state.artifacts).toMatchObject([{ name, mime, size: expected.size }]);
          const { id } = state.artifacts[0];
          const blockId = `file-${id}`;
          expect(state.decisions).toEqual([]);
          expect(state.thread).toMatchObject([
            { role: "user" },
            {
              role: "assistant",
              parts: [
                {
                  type: "interaction",
                  blockId,
                  spec: { component: { kind: "artifact", artifactId: id, title: name } },
                },
              ],
            },
          ]);
          const params = new URLSearchParams({ messageId: state.thread[1].id, blockId });
          const path = `/api/artifacts/${id}?${params}`;
          const card = page.locator(".messages article.assistant");
          const label = `${ext.toUpperCase()} · 31 MiB`;
          const download = await attachment(card, name, path, label);
          await expect(page.getByRole("alert")).toHaveCount(0);
          await expect(page.getByRole("dialog")).toHaveCount(0);
          await capture(page, `${device}-${ext}`);
          await page.getByRole("button", { name: "交付物" }).click();
          const panel = page.getByRole("dialog", { name: "交付物" });
          await attachment(panel.getByRole("article", { name }), name, path, label);
          await capture(page, `${device}-panel-${ext}`);
          await panel.getByRole("button", { name: "关闭" }).click();
          await expect(download).toBeInViewport();
          const unauthenticated = await fetch(origin + path);
          expect(unauthenticated.status).toBe(401);
          expect(await unauthenticated.json()).toEqual({ error: "unauthorized" });
          const unbound = await page.request.get(origin + path.replace(blockId, "other"));
          expect(unbound.status()).toBe(404);
          expect(requests).toEqual([]);
          expect(downloads).toEqual([]);
          const [file] = await Promise.all([
            page.waitForEvent("download"),
            mobile ? download.tap() : download.click(),
          ]);
          expect(file.suggestedFilename()).toBe(name);
          expect(await fingerprint(await file.path())).toEqual(expected);
          await reload();
          await expect(download).toHaveAttribute("href", path);
          await expect(card).not.toContainText(/预览|更改|无法|cohub|cobo artifact/i);
          expect(downloads).toEqual([origin + path]);
          expect(requests.filter((url) => url !== origin + path)).toEqual([]);
        },
      );
    }

    agentTest(
      "private Markdown previews are truncated, inert and bound to the original message",
      [checklist],
      async ({ page, send, settled }) => {
        const { name, content } = checklist.file;
        const origin = new URL(page.url()).origin;
        const requests: string[] = [];
        page.on("request", (req) => {
          const url = new URL(req.url());
          if (url.origin !== origin || /^\/api\/(artifacts|tracker)/.test(url.pathname))
            requests.push(url.href);
        });
        const state = await settled(await send(checklist.task));
        const { id } = state.artifacts[0];
        const params = new URLSearchParams({
          messageId: state.thread[1].id,
          blockId: `file-${id}`,
        });
        const preview = `${origin}/api/artifacts/${id}/preview?${params}`;
        const card = page.getByRole("region", { name: `预览 ${name}` });
        await expect(card.getByRole("heading", { name: "送印清单" })).toBeVisible();
        await expect(card.locator("strong")).toHaveText("打样");
        await expect(card).not.toContainText("完成送印");
        const excerpt = card.locator(".artifact-excerpt");
        await expect(excerpt).toHaveCSS("overflow", "clip");
        expect(await excerpt.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
        await expect(card.locator("a, img, script")).toHaveCount(0);
        expect((await fetch(preview)).status).toBe(401);
        expect((await page.request.get(preview.replace(`file-${id}`, "other"))).status()).toBe(404);
        await page.getByRole("button", { name: `打开 ${name}` }).click();
        const drawer = page.getByRole("dialog", { name });
        await expect(drawer.locator("a:not([download]), img, script")).toHaveCount(0);
        const end = drawer.getByRole("heading", { name: "完成送印" });
        await end.scrollIntoViewIfNeeded();
        await expect(end).toBeInViewport({ ratio: 1 });
        expect(requests).toEqual([preview]);
        const [download] = await Promise.all([
          page.waitForEvent("download"),
          drawer.getByRole("link", { name: "下载" }).click(),
        ]);
        expect(download.suggestedFilename()).toBe(name);
        expect(await readFile(await download.path(), "utf8")).toBe(content);
      },
    );

    agentTest(
      "CLI say and card link UUIDs, but reject malformed input and forged deliveries",
      [resources],
      async ({ page, send, settled, reload }) => {
        const context = page.context();
        const state = await settled(await send(resources.task));
        expect(state.thread).toMatchObject([
          { role: "user" },
          { role: "assistant", parts: [{ type: "markdown", text }] },
          { role: "assistant", parts: [{ type: "interaction", spec }] },
        ]);
        expect(state.artifacts).toEqual([]);
        expect(state.decisions).toEqual([]);
        const replies = page.locator(".messages article.assistant");
        for (const [index, links] of [
          [
            ["文档", docs],
            [release, release],
          ],
          [
            ["上手指南", manual],
            [notes, notes],
          ],
        ].entries()) {
          const reply = replies.nth(index);
          await expect(reply.locator("a[href]")).toHaveCount(2);
          for (const [name, href] of links) {
            const link = reply.getByRole("link", { name, exact: true });
            await expect(link).toHaveAttribute("href", href);
            await expect(link).toHaveAttribute("target", "_blank");
            await expect(link).toHaveAttribute("rel", /\bnoopener\b/);
            await expect(link).toHaveAttribute("rel", /\bnoreferrer\b/);
            await expect(link).toHaveCSS("text-decoration-line", /underline/);
            await link.click({ trial: true });
          }
        }
        await expect(replies.locator("button a, a button")).toHaveCount(0);
        await expect(replies.getByRole("button", { name: "更多资料" })).toBeEnabled();
        await capture(page, `${device}-links`);
        const href = mobile ? notes : docs;
        await context.route(href, (route) => route.abort(), { times: 1 });
        const link = replies.locator(`a[href="${href}"]`);
        const [tab, navigation] = await Promise.all([
          context.waitForEvent("page"),
          context.waitForEvent(
            "requestfailed",
            (req) => req.isNavigationRequest() && req.url() === href,
          ),
          mobile ? link.tap() : link.click(),
        ]);
        expect(navigation.headers().referer).toBeUndefined();
        await tab.waitForLoadState("domcontentloaded");
        expect(await tab.evaluate(() => window.opener === null)).toBe(true);
        await tab.close();
        await reload();
        await expect(replies.getByRole("link")).toHaveCount(4);
        expect(
          (await page.requests()).filter(
            (req) => new URL(req.url()).origin !== new URL(page.url()).origin,
          ),
        ).toEqual([]);
      },
    );
  });
}
