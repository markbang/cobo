import { expect, type Page } from "@playwright/test";
import { test } from "./demo-locale";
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

async function checkLayout(page: Page, mobile: boolean) {
  const { width, height } = page.viewportSize()!;
  const mast = page.locator(".mast");
  const composer = page.locator(".composer");
  await expect(composer).toBeInViewport({ ratio: 1 });
  await expect(page.locator(".compose-area")).toHaveText("");
  expect((await composer.boundingBox())!.height).toBeLessThanOrEqual(56);
  await expect(mast.locator("h1 button svg")).toBeInViewport({ ratio: 1 });
  await expect(mast.locator("h1 bdi")).toHaveText("CoS");
  const dock = page.locator(".dock:visible");
  if (!mobile) {
    await expect(dock).toHaveCount(0);
    await expect(mast.getByRole("navigation")).toBeInViewport({ ratio: 1 });
    await expect(mast.getByRole("button", { name: /^(设置|Settings)$/ })).toBeInViewport({
      ratio: 1,
    });
    return;
  }
  await expect(mast.getByRole("navigation")).toHaveCount(0);
  await expect(mast.getByRole("button")).toHaveCount(2);
  const [menu, member, mark] = await mast
    .locator(".switch-member, h1 button, .cobo-mark")
    .evaluateAll((nodes) =>
      nodes.map((node) => {
        const { left, right, top, width, height } = node.getBoundingClientRect();
        return { left, right, x: left + width / 2, y: top + height / 2 };
      }),
    );
  expect(menu.right).toBeLessThan(member.left);
  expect(member.right).toBeLessThan(mark.left);
  expect(member.x).toBeCloseTo(width / 2, 0);
  expect(menu.y).toBeCloseTo(member.y, 0);
  expect(mark.y).toBeCloseTo(member.y, 0);
  expect((await mast.boundingBox())!.height).toBeLessThanOrEqual(72);
  await expect(dock).toBeInViewport({ ratio: 1 });
  const bar = (await dock.boundingBox())!;
  const input = (await composer.boundingBox())!;
  expect(bar.y + bar.height).toBeCloseTo(height, 0);
  expect(input.y + input.height).toBeCloseTo(bar.y, 0);
  const buttons = dock.getByRole("button");
  await expect(buttons).toHaveCount(5);
  const labels =
    (await page.locator("html").getAttribute("lang")) === "en"
      ? ["Chat", "Inbox 1", "Deliverables", "Loops", "Memory"]
      : ["聊天", "动态 1", "交付物", "盯办", "记忆"];
  const row = await buttons.evaluateAll((items) =>
    items.map((item) => {
      const { left, right, width, height, top } = item.getBoundingClientRect();
      return { left, right, width, height, top };
    }),
  );
  for (const [i, label] of labels.entries()) {
    await expect(buttons.nth(i)).toHaveAccessibleName(label);
    await expect(buttons.nth(i).locator("svg")).toBeInViewport({ ratio: 1 });
    expect(Math.min(row[i].width, row[i].height)).toBeGreaterThanOrEqual(44);
    expect(row[i].top).toBe(row[0].top);
    if (i > 0) expect(row[i].left).toBeGreaterThanOrEqual(row[i - 1].right);
  }
  await expect(dock).toHaveText("1");
  await expect(dock.locator(".badge")).toHaveText("1");
  await expect(dock.locator('[aria-current="page"]')).toHaveAccessibleName(labels[0]);
}

async function language(page: Page, locale: string, mobile: boolean) {
  if (mobile) await page.getByRole("button", { name: /^(切换成员|Switch teammate)/ }).tap();
  await page.getByRole("button", { name: /^(设置|Settings)$/ }).click();
  await page.getByRole("combobox", { name: /^(语言|Language)$/ }).selectOption(locale);
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  const settings = page.getByRole("dialog", { name: locale === "en" ? "Settings" : "设置" });
  await expect(settings).toBeVisible();
  await expect(settings.locator("p")).toHaveCount(0);
  await page.screenshot({
    path: test.info().outputPath(`settings-${locale}.png`),
    animations: "disabled",
  });
  await page.getByRole("button", { name: /^(关闭|Close)$/ }).click();
  await expect(settings).toBeHidden();
}

async function inspectMember(page: Page, locale: string, mobile: boolean) {
  const en = locale === "en";
  const name = en ? "Teammate details" : "成员详情";
  const trigger = page.getByRole("button", { name: `${name} · CoS`, exact: true });
  await trigger.click();
  const details = page.getByRole("dialog", { name, exact: true });
  const close = details.getByRole("button", { name: en ? "Close" : "关闭" });
  await expect(details).toHaveJSProperty("open", true);
  await expect(page.locator("dialog:modal:focus-within")).toHaveAccessibleName(name);
  await expect(close).toBeInViewport({ ratio: 1 });
  await expect(details.getByRole("heading", { name: "CoS", exact: true })).toBeVisible();
  await expect(details.getByRole("status")).toContainText(en ? "Chief of Staff" : "幕僚长");
  await expect(details.getByRole("button", { name: en ? "Add memory" : "添加记忆" })).toBeVisible();
  await expect(details.locator(".empty")).toHaveText(en ? "No memories yet" : "暂无记忆");
  await expect(details.getByText(/上下文|Context/)).toHaveCount(0);
  const edit = details.getByRole("button", { name: en ? "Edit CoS" : "编辑 CoS" });
  await expect(edit.locator("svg")).toBeInViewport({ ratio: 1 });
  await page.screenshot({
    path: test.info().outputPath(`details-${locale}.png`),
    animations: "disabled",
  });
  const avatar = (await details.locator(".member-photo > svg").boundingBox())!;
  const panel = (await details.boundingBox())!;
  expect(avatar.width).toBeGreaterThanOrEqual(72);
  expect(avatar.x + avatar.width / 2).toBeCloseTo(panel.x + panel.width / 2, 0);
  expect((await close.boundingBox())!.x).toBeLessThan(avatar.x);
  if (mobile) expect(panel.width).toBe(page.viewportSize()!.width);
  await edit.click();
  const editor = page.getByRole("form", { name: en ? "Edit teammate" : "编辑成员" });
  await expect(editor).toBeVisible();
  await expect(
    editor.getByRole("textbox", { name: en ? "Handle" : "成员标识" }),
  ).not.toBeEditable();
  await expect(editor.locator("p")).toHaveCount(0);
  await expect(editor.locator("[aria-describedby]")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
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
          await language(page, locale, mobile);
          const scheme = await page
            .locator("html")
            .evaluate((root) => getComputedStyle(root).colorScheme);
          expect(scheme.split(" ")).toContain(colorScheme);
          expect(
            await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches),
          ).toBe(colorScheme === "dark");
          await page.evaluate(() => document.fonts.ready);
          await checkLayout(page, mobile);
          if (mobile) await expect(standalone).toBeVisible();
          else await expect(page.getByText("Cobo", { exact: true })).toBeInViewport({ ratio: 1 });
          await checkMark(page, region, `desk-${locale}`);
          await page.setViewportSize({ ...viewport, width: mobile ? 320 : 840 });
          await checkMark(page, region);
          await checkLayout(page, mobile);
          await page.setViewportSize(viewport);
          await inspectMember(page, locale, mobile);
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
