import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 360, height: 780 }, hasTouch: true });

test("original card: explicit consent, cancellation and one generated file against the loopback SDK fixture", async ({
  page,
}, info) => {
  const server = spawn("bun", ["packages/server/test/image-fixture.ts"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    const [origin] = await once(createInterface({ input: server.stdout }), "line");
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const actions: string[] = [];
    page.on("request", (request) => {
      if (request.url() === `${origin}/api/images`) actions.push(request.postDataJSON().type);
    });
    page.on("dialog", async (dialog) => {
      await dialog.accept();
    });
    await page.goto(origin);
    const send = async () => {
      await page.getByRole("textbox", { name: "消息" }).fill("画一支蓝色铅笔");
      await page.getByRole("button", { name: "发送", exact: true }).tap();
    };
    await send();
    const confirm = page.getByRole("button", { name: "按预计 $0.033602 生成 1 张" });
    await expect(confirm).toBeVisible();
    await expect(page.getByText(/A blue pencil on white paper/)).toBeVisible();
    await expect(page.getByText(/实际扣款可能不同/)).toBeVisible();
    await expect(page.getByText(/fixture-image/)).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth === document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await page.screenshot({ path: info.outputPath("estimate.png") });
    expect(actions).toEqual([]);
    await confirm.evaluate((button: HTMLButtonElement) => button.click());
    await page.getByRole("button", { name: "取消", exact: true }).tap();
    await expect(page.getByText("已取消，未提交。")).toBeVisible();
    expect(actions).toEqual(["image.cancel"]);
    await send();
    await expect(confirm).toBeVisible();
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.getByRole("button", { name: "先授权工作区" }).tap();
    expect(actions).toEqual(["image.cancel"]);
    await confirm.tap();
    await expect(page.getByText("正在生成…")).toBeVisible();
    await page.reload();
    await page.getByRole("button", { name: "检查进度" }).tap();
    await expect(page.getByText(/已计费 \$0\.01/)).toBeVisible();
    await page.getByRole("button", { name: "预览 image.png" }).tap();
    const picture = page.getByRole("img", { name: "image.png" });
    await expect(picture).toHaveJSProperty("naturalWidth", 1);
    const download = page.waitForEvent("download");
    await page.getByRole("link", { name: "下载 image.png" }).tap();
    expect((await readFile(await (await download).path())).subarray(1, 4).toString()).toBe("PNG");
    expect(actions.filter((action) => action === "image.generateOne")).toHaveLength(1);
    await expect(confirm).toHaveCount(0);
  } finally {
    server.kill();
  }
});
