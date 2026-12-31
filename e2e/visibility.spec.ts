import { writeFile } from "node:fs/promises";
import { expect, test, type CDPSession } from "@playwright/test";

// Playwright forces focus (and hence visibility) on managed pages. Use a native
// Chromium window for this check so visibilitychange comes from the browser.
async function attach(root: CDPSession, targetId: string) {
  const { sessionId } = await root.send("Target.attachToTarget", { targetId });
  let sequence = 0;
  return async (method: string, params: object) => {
    const id = ++sequence;
    const reply = Promise.withResolvers<{ result?: { value: unknown } }>();
    function receive(event: { sessionId: string; message: string }) {
      if (event.sessionId !== sessionId) return;
      const response = JSON.parse(event.message);
      if (response.id !== id) return;
      const error = response.error ?? response.result.exceptionDetails;
      if (error)
        reply.reject(new Error(error.message ?? error.exception?.description ?? error.text));
      else reply.resolve(response.result);
    }
    root.on("Target.receivedMessageFromTarget", receive);
    try {
      await root.send("Target.sendMessageToTarget", {
        sessionId,
        message: JSON.stringify({ id, method, params }),
      });
      return (await reply.promise).result?.value;
    } finally {
      root.off("Target.receivedMessageFromTarget", receive);
    }
  };
}

function watchWorkbench() {
  const nav = document.querySelector("nav")!;
  const input = document.querySelector<HTMLTextAreaElement>("main textarea")!;
  const draft = input.value;
  const events: string[] = [];
  document.addEventListener("visibilitychange", (event) => {
    if (event.isTrusted) events.push(document.visibilityState);
  });
  let frames = 0;
  let blank = 0;
  let detached = false;
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.removedNodes) {
        if (node.contains(nav) || node.contains(input)) detached = true;
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  const snapshots = () => performance.getEntriesByName(`${location.origin}/api/workbench`).length;
  const initial = snapshots();
  function visible(el: HTMLElement) {
    const { x, y, width, height } = el.getBoundingClientRect();
    return (
      el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      el.contains(document.elementFromPoint(x + width / 2, y + height / 2))
    );
  }
  function frame() {
    if (events.includes("visible") && !document.hidden) {
      frames++;
      if (!visible(nav) || !visible(input) || input.value !== draft) blank++;
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  return () => ({
    events,
    frames,
    blank,
    detached,
    draft: input.value,
    refreshed: snapshots() > initial,
  });
}

test("minimize and restore refreshes the same workbench without blank frames or lost draft", async ({
  browser,
  baseURL,
}, info) => {
  const root = await browser.newBrowserCDPSession();
  const { targetId } = await root.send("Target.createTarget", { url: `${baseURL}/api/auth/login` });
  try {
    const { windowId } = await root.send("Browser.getWindowForTarget", { targetId });
    const send = await attach(root, targetId);
    const evaluate = (expression: string) =>
      send("Runtime.evaluate", { expression, returnByValue: true });
    await expect
      .poll(async () => (await root.send("Target.getTargetInfo", { targetId })).targetInfo.url)
      .toBe(`${baseURL}/`);
    await expect.poll(() => evaluate(`!!document.querySelector('main textarea')`)).toBe(true);
    await evaluate(`document.querySelector('main textarea').focus()`);
    const draft = "晨报也加上天气";
    await send("Input.insertText", { text: draft });
    await evaluate(`const report = (${watchWorkbench.toString()})();`);
    const sample = () =>
      evaluate("report()") as Promise<ReturnType<ReturnType<typeof watchWorkbench>>>;
    await expect.poll(async () => (await sample()).draft).toBe(draft);
    await root.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
    await expect.poll(async () => (await sample()).events).toEqual(["hidden"]);
    await root.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    await expect.poll(async () => (await sample()).frames).toBeGreaterThan(2);
    await expect.poll(async () => (await sample()).refreshed).toBe(true);
    const result = await sample();
    await writeFile(info.outputPath("visibility.json"), JSON.stringify(result));
    expect(result).toMatchObject({
      draft,
      events: ["hidden", "visible"],
      blank: 0,
      detached: false,
    });
  } finally {
    await root.send("Target.closeTarget", { targetId });
    await root.detach();
  }
});
