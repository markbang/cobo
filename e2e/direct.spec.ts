import { expect, test } from "@playwright/test";

test("chat-only workbench keeps teammates and decisions, without automation or file controls", async ({
  page,
}) => {
  await page.route("**/api/workbench", (route) =>
    route.fulfill({
      json: {
        cursor: 1,
        chatOnly: true,
        viewer: {
          id: "viewer",
          displayName: "Alex",
          preferences: { locale: "en", theme: "light", notifications: true },
        },
        bots: ["cos", "pm"].map((slug) => ({
          slug,
          name: slug === "cos" ? "CoS" : "PM",
          avatar: slug,
          isPrimary: slug === "cos",
          role: "Advisor",
          instructions: "Be concise",
          antiJobs: "Never publish",
          starters: ["Plan my day"],
          status: "done",
          pendingCount: 0,
        })),
        thread: [],
        decisions: [],
        memory: [],
        notifications: [],
        loops: [],
        artifacts: [],
      },
    }),
  );
  await page.route("**/api/events", (route) => route.fulfill({ status: 204 }));
  await page.goto("/");
  const nav = page.getByRole("navigation");
  await expect(nav.getByRole("button", { name: "Inbox" })).toBeVisible();
  await expect(nav.getByRole("button")).toHaveCount(2);
  await page.getByRole("button", { name: "PM", exact: true }).click();
  await expect(page.getByRole("button", { name: "Edit PM" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Plan my day" })).toBeEnabled();
  await expect(page.getByRole("textbox", { name: "Message" })).toBeEditable();
  await nav.getByRole("button", { name: "Settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings.getByText("Chat only", { exact: true })).toBeVisible();
  await expect(settings.locator("p")).toHaveText("Chat only");
  await expect(settings.getByRole("switch")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(nav.getByRole("button", { name: "Settings" })).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(nav.getByRole("button")).toHaveCount(2);
  await expect(nav.getByRole("button", { name: "Chat" })).toHaveAttribute("aria-current", "page");
  const dock = page.locator(".dock");
  const original = await dock.evaluateHandle((el) => el);
  const bounds = await dock.boundingBox();
  const widths: number[][] = [];
  async function checkDock() {
    await expect(dock).toHaveCount(1);
    await expect(dock).toBeInViewport({ ratio: 1 });
    await expect(dock.getByRole("button")).toHaveCount(2);
    expect(await dock.evaluate((el, first) => el === first, original)).toBe(true);
    expect(await dock.boundingBox()).toEqual(bounds);
    widths.push(
      await page
        .locator("html, body, .desk, .dock")
        .evaluateAll((nodes) => nodes.map((node) => node.scrollWidth - node.clientWidth)),
    );
  }
  await checkDock();
  await nav.getByRole("button", { name: "Inbox" }).click();
  const inbox = page.getByRole("dialog", { name: "Inbox" });
  await expect(inbox.locator(".empty")).toHaveText("No updates yet");
  await expect(inbox).toBeInViewport({ ratio: 1 });
  await inbox.getByRole("button", { name: "Close" }).click({ trial: true });
  await checkDock();
  await expect(inbox.getByRole("navigation")).toHaveCount(0);
  await expect(page.locator("dialog:modal")).toHaveCount(0);
  await expect(dock.locator('[aria-current="page"]')).toHaveAccessibleName("Inbox");
  await dock.getByRole("button", { name: "Chat" }).click();
  await expect(inbox).toBeHidden();
  await expect(dock.locator('[aria-current="page"]')).toHaveAccessibleName("Chat");
  const message = page.getByRole("textbox", { name: "Message" });
  await expect(page.getByRole("main")).toBeInViewport({ ratio: 1 });
  await expect(message).toBeInViewport({ ratio: 1 });
  await message.click({ trial: true });
  expect(
    await message.evaluate((el) =>
      el.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
    ),
  ).toBe(true);
  await checkDock();
  expect(widths, "horizontal overflow in Chat → Inbox → Chat").toEqual(Array(3).fill([0, 0, 0, 0]));
  const details = page.getByRole("button", { name: "Teammate details · PM" });
  await details.click();
  const panel = page.getByRole("dialog", { name: "Teammate details" });
  await expect(panel.getByRole("button", { name: "Edit PM" })).toBeVisible();
  await expect(panel.getByRole("status")).toContainText("Advisor");
  await expect(panel.getByText(/Memory|Context|Loops|Deliverables/)).toHaveCount(0);
  await expect(panel.getByRole("radio")).toHaveCount(0);
  await panel.getByRole("button", { name: "Close" }).click();
  await expect(details).toBeFocused();
  await page.getByRole("button", { name: "Switch teammate, current: PM" }).click();
  const tools = page.getByRole("dialog", { name: "Team", exact: true }).getByRole("navigation");
  await expect(tools.getByRole("button")).toHaveCount(2);
  await expect(tools.getByRole("button", { name: "Inbox" })).toBeVisible();
  await tools.getByRole("button", { name: "Settings" }).click();
  await expect(settings.locator("p")).toHaveText("Chat only");
  await expect(
    page.getByRole("button", { name: /Reset context|Revoke task access|Add memory/ }),
  ).toHaveCount(0);
  expect(await page.pageErrors()).toEqual([]);
});
