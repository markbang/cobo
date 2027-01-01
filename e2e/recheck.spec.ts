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
  const binding = "messageId=reply&blockId=file-doc";
  const preview = `/api/artifacts/doc/preview?${binding}`;
  const requests: string[] = [];
  let checks = 0;
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const { pathname: path, search } = new URL(request.url());
    if (path === "/api/workbench") return route.fulfill({ json: data });
    if (path === "/api/events") return route.fulfill({ status: 204 });
    requests.push(`${request.method()} ${path}${search}`);
    if (path + search === preview && request.method() === "GET")
      return route.fulfill({
        contentType: "text/plain",
        headers: { "X-Cobo-Preview": "markdown" },
        body: "# 核验清单",
      });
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
  const reply = page.locator(".messages > article.assistant").last();
  await expect(reply.getByRole("heading", { name: "核验清单" })).toBeVisible();
  await expect(check).toHaveCount(0);
  await reply.getByRole("button", { name: "打开 guide.md" }).click();
  const drawer = page.getByRole("dialog", { name: "guide.md" });
  await expect(drawer.getByRole("link", { name: "下载" })).toHaveAttribute(
    "href",
    `/api/artifacts/doc?${binding}`,
  );
  await drawer.getByRole("button", { name: "关闭" }).click();
  await expect(check).toHaveCount(0);
  expect(requests).toEqual([
    "POST /api/messages/reply/recheck",
    "POST /api/messages/reply/recheck",
    `GET ${preview}`,
  ]);
});
