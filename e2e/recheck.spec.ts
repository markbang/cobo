import { expect, test } from "@playwright/test";

test("recheck only offers the bound reply and replaces it without resending", async ({ page }) => {
  const failed = { id: "reply", role: "assistant", status: "failed", parts: [], createdAt: 2 };
  const unbound = { ...failed, id: "earlier", createdAt: 1 };
  const data = {
    agent: true,
    viewer: {
      id: "viewer",
      displayName: "Alex",
      preferences: { locale: "zh-CN", theme: "light", notifications: true },
    },
    decisions: [],
    memory: [],
    notifications: [],
    loops: [],
    artifacts: [],
    cursor: 1,
    thread: [unbound, { ...failed, canRecheck: true }],
  };
  const requests: string[] = [];
  let checks = 0;
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/workbench") return route.fulfill({ json: data });
    if (path === "/api/events") return route.fulfill({ status: 204 });
    requests.push(`${request.method()} ${path}`);
    if (path !== "/api/messages/reply/recheck" || request.postData()) return route.abort();
    if (!checks++) return route.fulfill({ status: 409, json: { error: "conflict" } });
    const file = { id: "doc", name: "guide.md", mime: "text/markdown" };
    const part = {
      type: "interaction",
      blockId: "file-doc",
      spec: {
        version: 1,
        fallback: file.name,
        component: { kind: "artifact", title: file.name, artifactId: file.id },
      },
    };
    return route.fulfill({
      json: {
        ...data,
        cursor: 2,
        artifacts: [file],
        thread: [unbound, { ...failed, status: "complete", parts: [part] }],
      },
    });
  });
  await page.goto("/");
  const check = page.getByRole("button", { name: "重新核验文件" });
  await expect(check).toHaveCount(1);
  await expect(page.getByText(/2 MiB/)).toHaveCount(0);
  await check.click();
  await expect(page.getByText(/仍未能核验文件/)).toBeVisible();
  await check.click();
  await expect(page.getByRole("link", { name: /下载 guide.md/ })).toBeVisible();
  await expect(check).toHaveCount(0);
  expect(requests).toEqual(Array(2).fill("POST /api/messages/reply/recheck"));
});
