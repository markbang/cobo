import { expect, test, type Page } from "@playwright/test";
import { agentTest } from "./parity";

const task =
  "周末市集定在河边公园。\n帮我把前一天和当天的安排排好，\n按时间列出来，单独标出开场前要确认的事。";
const answer = [
  "先确认天气、电源和摊位动线。周六早上留半小时试摆，九点开场。",
  "[查看场地图]({{origin}})",
  "**周五 · 准备**",
  "14:00  核对摊位编号，给每位摊主发送进场路线。",
  "15:00  按区域打包桌布、标牌和价签。",
  "16:00  清点电源线和备用灯具。",
  "17:00  查看降雨预报，确认备用场地。",
  "**周六 · 开场前**",
  "07:00  打开东门，划出卸货区。",
  "07:30  布置入口、服务台和休息区。",
  "08:00  试摆样品，确认摊位间距。",
  "08:30  检查照明和收款设备。",
  "08:45  清空通道，确认紧急出口畅通。",
  "**周六 · 开场后**",
  "09:00  开放入口，安排志愿者引导。",
  "12:00  分批换班，补充饮用水。",
  "15:00  清点余量，提醒摊主准备打包。",
  "16:00  收摊，按区域回收物料。",
  "17:00  关闭电源，和公园管理员一起检查场地。",
  "**周六 · 收尾**",
  "17:15  将失物送到服务台，给摊主发认领通知。",
  "17:30  对照进场清单归还桌椅和灯具。",
  "18:00  汇总物料损耗和当天的客流记录。",
  "18:30  整理活动照片，发给摊主确认。",
  "19:00  收集摊位反馈，记录下次需要调整的动线。",
].join("\n\n");

async function checkFade(page: Page, png: Buffer, left: number, height: number, safe = 0) {
  const { start, seam, middle, end, bleed } = await page.evaluate(
    async ({ bytes, left, height, safe }) => {
      const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
      const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d")!;
      ctx.drawImage(bitmap, 0, 0);
      const green = (x: number, y: number) => ctx.getImageData(x, y, 1, 1).data[1];
      const center = (height + safe) / 2;
      return {
        start: green(left + 12, 2),
        seam: green(left + 12, safe + 1),
        middle: green(left + 12, center),
        end: green(left + 12, height - 8),
        bleed: green(left - 2, center) - green(left - 2, 2),
      };
    },
    { bytes: [...png], left, height, safe },
  );
  // Sample the bubble's text-free inset and just outside its edge. A tint alone has no bleed.
  const direction = Math.sign(end - start);
  expect(Math.abs(seam - start)).toBeLessThan(15);
  expect(direction * (middle - start)).toBeGreaterThan(24);
  expect(direction * (end - middle)).toBeGreaterThan(24);
  expect(direction * bleed).toBeGreaterThan(5);
}

async function checkWidth(page: Page) {
  const boxes = page.locator("html, .desk, .mast, .conversation, .history .scroll, .messages");
  await expect(boxes).toHaveCount(6);
  expect(
    await boxes.evaluateAll((nodes) => nodes.map((el) => el.scrollWidth - el.clientWidth)),
  ).toEqual([0, 0, 0, 0, 0, 0]);
}

for (const width of [390, 1440]) {
  const mobile = width === 390;
  test.describe(`floating header at ${width}`, () => {
    test.use({
      viewport: { width, height: mobile ? 844 : 900 },
      isMobile: mobile,
      hasTouch: mobile,
    });
    for (const theme of ["light", "dark"]) {
      const commands = [["preferences", "set", JSON.stringify({ theme, locale: "zh-CN" })]];
      agentTest(
        `${theme}: messages scroll behind the controls without losing clicks or focus`,
        [{ task, commands, answer }],
        async ({ page, send, settled }) => {
          const mast = page.locator(".mast");
          const top = (await mast.boundingBox())!;
          expect((await page.locator(".welcome").boundingBox())!.y).toBeGreaterThan(top.height);
          await settled(await send(task));
          await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute("content", theme);
          const scroll = page.locator(".history .scroll");
          const link = scroll.getByRole("link", { name: "查看场地图" });
          await expect(link).toBeVisible();
          await page.evaluate(() => document.fonts.ready);
          const frame = (await scroll.boundingBox())!;
          expect(frame.y).toBe(top.y);
          await checkWidth(page);
          const jump = page.getByRole("button", { name: "回到最新消息" });
          await expect(jump).toHaveCount(0);
          await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 2);
          await page.mouse.wheel(0, -3000);
          await expect(scroll).toHaveJSProperty("scrollTop", 0);
          await expect(jump).toBeVisible();
          expect((await scroll.locator("time").first().boundingBox())!.y).toBeGreaterThan(
            top.height,
          );
          const capture = (name: string) =>
            page.screenshot({ path: test.info().outputPath(`mast-${width}-${theme}-${name}.png`) });
          const bubble = scroll.locator(".bubble");
          const first = (await bubble.boundingBox())!;
          await scroll.evaluate((node, delta) => node.scrollBy(0, delta), first.y + 10);
          expect((await bubble.boundingBox())!.y).toBeLessThan(0);
          expect(await mast.boundingBox()).toEqual(top);
          await checkFade(page, await capture("bubble"), first.x, top.height);
          const prose = scroll.locator(".prose");
          await scroll.evaluate(
            (node, delta) => node.scrollBy(0, delta),
            (await prose.boundingBox())!.y + 8,
          );
          expect((await prose.boundingBox())!.y).toBeLessThan(0);
          await capture("reply");
          const target = (await link.boundingBox())!;
          await scroll.evaluate(
            (node, delta) => node.scrollBy(0, delta),
            target.y + target.height / 2 - top.height + 4,
          );
          const point = (await link.boundingBox())!;
          expect(point.y + point.height / 2).toBeLessThan(top.height);
          const [popup] = await Promise.all([
            page.waitForEvent("popup"),
            page.mouse.click(point.x + point.width / 2, point.y + point.height / 2),
          ]);
          await popup.close();
          await scroll.focus();
          await page.keyboard.press("Tab");
          await expect(link).toBeFocused();
          expect((await link.boundingBox())!.y).toBeGreaterThanOrEqual(top.height);
          await mast.getByRole("button", { name: "成员详情 · CoS" }).click();
          await expect(page.getByRole("dialog", { name: "成员详情" })).toBeVisible();
          await page.keyboard.press("Escape");
          await page.setViewportSize({ width: mobile ? 320 : 840, height: 280 });
          await checkWidth(page);
          await jump.click();
          await expect(scroll).toBeFocused();
          await expect(jump).toHaveCount(0);
          expect(
            await scroll.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop),
          ).toBeLessThan(1);
          if (mobile) {
            await page.setViewportSize({ width, height: 320 });
            const cdp = await page.context().newCDPSession(page);
            const safe = 59;
            await cdp.send("Emulation.setSafeAreaInsetsOverride", {
              insets: { top: safe, bottom: 0 },
            });
            const header = (await mast.boundingBox())!;
            expect(header.height).toBeGreaterThanOrEqual(safe + 44);
            await scroll.evaluate(
              (node, delta) => node.scrollBy(0, delta),
              (await bubble.boundingBox())!.y + 4,
            );
            await checkFade(
              page,
              await capture("safe-area"),
              (await bubble.boundingBox())!.x,
              header.height,
              safe,
            );
          }
        },
      );
    }
  });
}

const map = "查看周六市集的场地图、摊位清单、进场路线以及每日工作分工";
agentTest(
  "opaque toolbar gaps shield links but the space between toolbars remains clickable",
  [{ task, answer: `[${map}]({{origin}})\n\n${answer}` }],
  async ({ page, settled, send }) => {
    await page.setViewportSize({ width: 840, height: 580 });
    await settled(await send(task));
    const link = page.getByRole("link", { name: map });
    const target = (await link.boundingBox())!;
    const mast = page.locator(".mast");
    const y = (await mast.boundingBox())!.height / 2;
    await page
      .locator(".history .scroll")
      .evaluate((node, delta) => node.scrollBy(0, delta), target.y + target.height / 2 - y);
    const [identity, space, tools] = await mast.evaluate((el) => {
      const rect = (selector: string) => el.querySelector(selector)!.getBoundingClientRect();
      const left = rect(".identity button");
      const edit = rect(".edit-member button");
      const first = rect(".tools button");
      const second = rect(".tools button:nth-child(2)");
      return [
        (left.right + edit.left) / 2,
        (edit.right + first.left) / 2,
        (first.right + second.left) / 2,
      ];
    });
    for (const x of [identity, tools, space]) {
      const hit = await link.evaluate(
        (el, { x, y }) => {
          const stack = document.elementsFromPoint(x, y);
          return { present: stack.includes(el), clickable: el.contains(stack[0]) };
        },
        { x, y },
      );
      expect(hit).toEqual({ present: true, clickable: x === space });
    }
    const [popup] = await Promise.all([page.waitForEvent("popup"), page.mouse.click(space, y)]);
    await popup.close();
  },
);

const noticeTitle = "明天上午九点公园市集改在东侧连廊举行，记得带雨具。";
agentTest(
  "a notification remains actionable above history on a short screen",
  [{ task, commands: [["notify", noticeTitle, "--delivery", "banner"]], answer }],
  async ({ page, settled, send }) => {
    await page.setViewportSize({ width: 320, height: 320 });
    await settled(await send(task));
    const banner = page.locator(".banner button");
    await expect(banner).toHaveText(`CoS · ${noticeTitle}`);
    await expect(banner).toHaveAccessibleName(`CoS · ${noticeTitle}`);
    await expect(banner.locator("span")).toHaveCSS("text-overflow", "ellipsis");
    expect(await banner.evaluate((node) => node.scrollWidth === node.clientWidth)).toBe(true);
    await checkWidth(page);
    const mast = page.locator(".mast");
    await page.locator(".history .scroll").evaluate((node) => node.scrollTo(0, 0));
    const notice = (await page.locator(".banner").boundingBox())!;
    expect(notice.height).toBe(44);
    expect(notice.y).toBeGreaterThanOrEqual((await mast.boundingBox())!.height);
    expect((await page.locator(".messages time").first().boundingBox())!.y).toBeGreaterThan(
      notice.y + notice.height,
    );
    await page.setViewportSize({ width: 320, height: 240 });
    await page.emulateMedia({ forcedColors: "active" });
    await checkWidth(page);
    await expect(page.locator(".composer")).toBeInViewport({ ratio: 1 });
    await banner.click();
    await expect(
      page.getByRole("dialog", { name: "动态" }).getByText(noticeTitle, { exact: true }),
    ).toBeVisible();
  },
);
