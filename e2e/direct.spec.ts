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
  await expect(page.getByText(/Chat only/)).toBeVisible();
});
