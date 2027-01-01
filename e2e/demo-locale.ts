import { expect, test as base } from "@playwright/test";

export const test = base.extend({
  page: async ({ page, baseURL }, use) => {
    const endpoint = `${baseURL}/api/preferences`;
    let restore = false;
    page.on("request", (request) => {
      if (request.url() === endpoint && request.postDataJSON()?.locale === "en") restore = true;
    });
    page.on("response", (response) => {
      if (
        response.url() === endpoint &&
        response.ok() &&
        response.request().postDataJSON()?.locale === "zh-CN"
      )
        restore = false;
    });
    await use(page);
    if (!restore) return;
    const response = await page.request.patch(endpoint, { data: { locale: "zh-CN" } });
    await expect(response).toBeOK();
    expect((await response.json()).viewer.preferences.locale).toBe("zh-CN");
  },
});
