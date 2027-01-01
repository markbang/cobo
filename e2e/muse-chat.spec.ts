import { expect, test } from "@playwright/test";
import type { ThreadItem, WorkbenchSnapshot } from "../packages/protocol/src";

const start = Date.parse("2025-03-10T23:49:55+08:00");
function message(offset: number, role: ThreadItem["role"], ...text: string[]): ThreadItem {
  return {
    id: `message-${offset}`,
    createdAt: start + offset,
    role,
    status: "complete",
    parts: text.map((value) => ({ type: "markdown", text: value })),
  };
}

const thread = [
  message(0, "user", "明天的发布还差什么？"),
  message(1_000, "assistant", "还差两项：核对库存，确认配送范围。"),
  message(300_999, "assistant", "仓库刚确认，首批有 42 件。"),
  message(600_999, "assistant", "配送也核对好了，周五开始发货。"),
  message(610_000, "user", "首批怎么分？"),
  message(620_000, "assistant", "留两件做展示，剩下 40 件按订单时间发出。"),
  message(630_000, "assistant", "如果有取消的订单，名额就顺延给下一位。"),
  message(640_000, "user", "帮我整理给客服的要点"),
  message(650_000, "assistant", "**首批发货**：周五按下单时间发出，发货后可查看物流。"),
  message(660_000, "assistant", "**后续批次**：补货时间还没定，暂时不承诺到货日期。"),
  message(670_000, "user", "再短一点，给我一版能直接发的"),
  message(680_000, "assistant", "首批 40 件，周五按下单顺序发货。", "发出后可在订单页查看物流。"),
  message(690_000, "assistant", "下一批到货时间确定后，我们会第一时间通知你。"),
];

for (const width of [320, 390, 840, 1440]) {
  const mobile = width < 840;
  test.describe(`chat history at ${width}`, () => {
    test.use({
      viewport: { width, height: mobile ? 844 : 900 },
      isMobile: mobile,
      hasTouch: mobile,
      timezoneId: "Asia/Shanghai",
    });
    test("groups adjacent replies, separates five-minute gaps and midnight, jumps back to latest", async ({
      page,
    }, info) => {
      const data: WorkbenchSnapshot = {
        agent: true,
        viewer: {
          id: "viewer",
          displayName: "Alex",
          preferences: { locale: "zh-CN", theme: mobile ? "dark" : "light", notifications: true },
        },
        decisions: [],
        notifications: [],
        artifacts: [],
        memory: [],
        loops: [],
        cursor: 1,
        thread,
      };
      await page.route("**/api/workbench", (route) => route.fulfill({ json: data }));
      await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
      await page.goto("/");
      const history = page.locator(".history");
      const messages = history.locator(".messages");
      const times = messages.locator(":scope > time");
      await expect(times).toHaveText([/3月10日 23:49$/, /3月10日 23:59$/, /3月11日 00:00$/]);
      const replies = messages.getByRole("article", { name: "CoS", exact: true });
      await expect(replies).toHaveCount(9);
      await expect(replies.locator(":scope > :not(.prose)")).toHaveCount(0);
      await expect(replies.locator("time, .byline, img")).toHaveCount(0);
      await expect(messages.getByRole("article", { name: "我", exact: true })).toHaveCount(4);
      const last = replies.last().locator(".prose");
      await expect(last).toBeInViewport({ ratio: 1 });
      await page.evaluate(() => document.fonts.ready);
      const geometry = await messages.evaluate((list) => {
        const bounds = list.getBoundingClientRect();
        const center = (bounds.left + bounds.right) / 2;
        function rect(selector: string) {
          return Array.from(list.querySelectorAll(selector), (element) =>
            element.getBoundingClientRect(),
          );
        }
        const style = getComputedStyle(list);
        const bubbles = rect("article.assistant > .prose");
        const user = rect("article.user > .bubble");
        const rightEdge = bounds.right - parseFloat(style.paddingRight);
        const leftEdge = bounds.left + parseFloat(style.paddingLeft);
        const first = getComputedStyle(list.querySelector("article.assistant > .prose")!);
        return {
          times: rect(":scope > time").map(({ left, right }) => (left + right) / 2 - center),
          users: user.map(({ right }) => right - rightEdge),
          assistant: bubbles.map(({ left }) => left - leftEdge),
          outerRadius: parseFloat(first.borderTopLeftRadius),
          innerRadius: parseFloat(first.borderBottomLeftRadius),
          questionGap: bubbles[0].top - user[0].bottom,
          gaps: [1, 4, 6, 8, 9].map((i) => bubbles[i].top - bubbles[i - 1].bottom),
          separated: bubbles[2].top - bubbles[1].bottom,
          overflow: [document.documentElement, list.parentElement!, list].map(
            (el) => el.scrollWidth - el.clientWidth,
          ),
        };
      });
      expect(geometry.users).toHaveLength(4);
      expect(geometry.assistant).toHaveLength(10);
      for (const offset of [...geometry.times, ...geometry.users, ...geometry.assistant])
        expect(Math.abs(offset)).toBeLessThan(1);
      expect(geometry.outerRadius).toBeGreaterThan(geometry.innerRadius);
      expect(geometry.innerRadius).toBeGreaterThan(0);
      expect(geometry.questionGap).toBeGreaterThanOrEqual(16);
      for (const gap of geometry.gaps) {
        expect(gap).toBeGreaterThanOrEqual(4);
        expect(gap).toBeLessThanOrEqual(6);
      }
      expect(geometry.separated).toBeGreaterThan(geometry.questionGap);
      expect(geometry.overflow).toEqual([0, 0, 0]);
      const capture = (name: string) =>
        page.screenshot({ path: info.outputPath(`${name}-${width}.png`), animations: "disabled" });
      const jump = page.getByRole("button", { name: "回到最新消息" });
      await expect(jump).toHaveCount(0);
      await capture("chat");
      const scroll = history.locator(".scroll");
      const frame = (await history.boundingBox())!;
      await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 2);
      await page.mouse.wheel(0, -2000);
      await expect(times.first()).toBeInViewport({ ratio: 1 });
      await expect(jump).toBeInViewport({ ratio: 1 });
      const button = (await jump.boundingBox())!;
      expect(button.width).toBe(button.height);
      await expect(jump).toHaveCSS("border-radius", "50%");
      expect(Math.abs(button.x + button.width / 2 - frame.x - frame.width / 2)).toBeLessThan(1);
      expect(button.y + button.height).toBeLessThan(
        (await page.locator(".composer").boundingBox())!.y,
      );
      await capture("history");
      await jump.click();
      await expect(scroll).toBeFocused();
      await expect(last).toBeInViewport({ ratio: 1 });
      await expect(jump).toHaveCount(0);
    });
  });
}
