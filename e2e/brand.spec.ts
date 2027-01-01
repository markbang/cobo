import { expect, test, type Page } from "@playwright/test";
import { checkIcons } from "./icons";

async function checkMark(page: Page, region: string, name?: string) {
  const mark = page.locator(".cobo-mark:visible");
  await expect(mark).toHaveCount(1);
  const bird = page.locator(`${region} :is(svg.cobo-mark, .cobo-mark svg):visible`);
  await expect(bird).toBeInViewport({ ratio: 1 });
  const geometry = await bird.evaluate((svg) => {
    const rect = svg.getBoundingClientRect();
    const overlaps = Array.from(document.querySelectorAll("button, a[href], .mast .identity, h1"))
      .filter((el) => {
        const other = el.getBoundingClientRect();
        return (
          other.left < rect.right &&
          other.right > rect.left &&
          other.top < rect.bottom &&
          other.bottom > rect.top
        );
      })
      .map((el) => el.getAttribute("aria-label") || el.textContent);
    return {
      visible: svg.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
      size: Math.min(rect.width, rect.height),
      overlaps,
      widths: [document.documentElement.scrollWidth, document.documentElement.clientWidth],
    };
  });
  const { width } = page.viewportSize()!;
  expect(geometry).toMatchObject({ visible: true, overlaps: [], widths: [width, width] });
  expect(geometry.size).toBeGreaterThanOrEqual(16);
  if (name)
    await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
}

async function language(page: Page, locale: string) {
  await page.getByRole("button", { name: /^(设置|Settings)$/ }).click();
  await page.getByRole("combobox", { name: /^(语言|Language)$/ }).selectOption(locale);
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  await page.getByRole("button", { name: /^(关闭|Close)$/ }).click();
}

for (const mobile of [false, true]) {
  const viewport = mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 };
  const region = mobile ? ".mast" : ".rail";
  for (const colorScheme of ["light", "dark"] as const) {
    test.describe(`${mobile ? "phone" : "desktop"} ${colorScheme}`, () => {
      test.use({ viewport, colorScheme, isMobile: mobile, hasTouch: mobile, locale: "zh-CN" });
      test("Cobo icons and brand stay visible from sign-in through team navigation", async ({
        page,
      }) => {
        const response = await page.goto("/");
        await expect(page.getByRole("link", { name: "登录" })).toBeVisible();
        await checkIcons(page, response!);
        await expect(page.getByRole("heading", { name: "Cobo" })).toBeVisible();
        await checkMark(page, ".entrance", "entrance-zh-CN");
        await page.getByRole("button", { name: "English" }).click();
        const login = page.getByRole("link", { name: "Sign in" });
        await expect(login).toBeVisible();
        await checkMark(page, ".entrance", "entrance-en");
        await login.click();
        await expect(page.getByRole("navigation")).toBeVisible();
        const standalone = page.getByRole("img", { name: "Cobo", exact: true });
        for (const locale of ["en", "zh-CN"]) {
          await language(page, locale);
          if (mobile) await expect(standalone).toBeVisible();
          else await expect(page.getByText("Cobo", { exact: true })).toBeInViewport({ ratio: 1 });
          await checkMark(page, region, `desk-${locale}`);
          await page.setViewportSize({ ...viewport, width: mobile ? 320 : 840 });
          await checkMark(page, region);
          await page.setViewportSize(viewport);
          if (mobile) {
            await expect(
              page.getByRole("button", { name: /^(切换成员|Switch teammate)/ }),
            ).toBeInViewport({ ratio: 1 });
          } else {
            const toggle = page.getByRole("button", {
              name: /^(收起团队|展开团队|Collapse team|Expand team)$/,
            });
            await toggle.click();
            await expect(toggle).toHaveAttribute("aria-expanded", "false");
            const rail = page.locator(".rail");
            await expect.poll(() => rail.evaluate((el) => el.getAnimations().length)).toBe(0);
            await expect(standalone).toBeVisible();
            await checkMark(page, region, `folded-${locale}`);
            await toggle.click();
            await expect(toggle).toHaveAttribute("aria-expanded", "true");
          }
        }
        expect(await page.pageErrors()).toEqual([]);
      });
    });
  }
}
