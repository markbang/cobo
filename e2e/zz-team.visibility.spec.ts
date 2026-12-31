import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

// Managed pages force visibility. Drive a native Chromium window, as in visibility.spec.ts.
function watchPM(drawer: boolean) {
  const input = document.querySelector<HTMLTextAreaElement>("main textarea")!;
  const heading = document.querySelector<HTMLElement>(".mast h1")!;
  const content = document.querySelector<HTMLElement>(drawer ? "dialog[open] .prose h2" : "nav")!;
  const focus = drawer ? document.querySelector("dialog[open] .artifact-contents") : input;
  const refreshes = () => performance.getEntriesByName(`${location.origin}/api/workbench`).length;
  const initial = refreshes();
  const events: string[] = [];
  const draft = drawer ? "补充试点范围" : "写一份反馈箱 PRD";
  let frames = 0,
    blank = 0,
    afterRefresh = 0;
  function visible(el: HTMLElement) {
    const { x, y, width, height } = el.getBoundingClientRect();
    return (
      el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      el.contains(document.elementFromPoint(x + width / 2, y + height / 2))
    );
  }
  function sample() {
    frames++;
    if (
      !visible(content) ||
      (!drawer && (!visible(input) || !visible(heading))) ||
      !input.isConnected ||
      input.value !== draft ||
      heading.innerText !== "PM" ||
      !heading.isConnected ||
      document.activeElement !== focus
    )
      blank++;
    if (refreshes() > initial) afterRefresh++;
    if (afterRefresh < 4) requestAnimationFrame(sample);
    else document.removeEventListener("visibilitychange", changed);
  }
  function changed(event: Event) {
    if (!event.isTrusted) return;
    events.push(document.visibilityState);
    if (!document.hidden) requestAnimationFrame(sample);
  }
  document.addEventListener("visibilitychange", changed);
  return () => ({
    events,
    frames,
    blank,
    afterRefresh,
    member: heading.innerText,
    draftKept: input.value === draft,
    focused: document.activeElement === focus,
  });
}

test("PM and its open spec survive real minimize/restore without a blank frame", async ({
  browser,
  baseURL,
}, info) => {
  const root = await browser.newBrowserCDPSession();
  const { targetId } = await root.send("Target.createTarget", { url: `${baseURL}/api/auth/login` });
  try {
    const { windowId } = await root.send("Browser.getWindowForTarget", { targetId });
    await root.send("Browser.setWindowBounds", { windowId, bounds: { width: 1440, height: 900 } });
    const { sessionId } = await root.send("Target.attachToTarget", { targetId });
    let counter = 0;
    async function send(method: string, params: object) {
      const id = ++counter;
      const reply = Promise.withResolvers<unknown>();
      function receive(event: { sessionId: string; message: string }) {
        if (event.sessionId !== sessionId) return;
        const response = JSON.parse(event.message);
        if (response.id !== id) return;
        if (response.error || response.result.exceptionDetails)
          reply.reject(new Error(`${method} failed`));
        else reply.resolve(response.result.result?.value);
      }
      root.on("Target.receivedMessageFromTarget", receive);
      try {
        await root.send("Target.sendMessageToTarget", {
          sessionId,
          message: JSON.stringify({ id, method, params }),
        });
        return await reply.promise;
      } finally {
        root.off("Target.receivedMessageFromTarget", receive);
      }
    }
    const evaluate = (expression: string) =>
      send("Runtime.evaluate", { expression, returnByValue: true });
    const ready = (expression: string) =>
      expect.poll(() => evaluate(`!!(${expression})`)).toBe(true);
    async function restore(drawer: boolean) {
      await evaluate(`var readFrames = (${watchPM.toString()})(${drawer})`);
      const read = () =>
        evaluate("readFrames()") as Promise<ReturnType<ReturnType<typeof watchPM>>>;
      await root.send("Browser.setWindowBounds", {
        windowId,
        bounds: { windowState: "minimized" },
      });
      await expect.poll(async () => (await read()).events).toEqual(["hidden"]);
      await root.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
      await expect.poll(async () => (await read()).afterRefresh).toBeGreaterThanOrEqual(4);
      const result = await read();
      await writeFile(
        info.outputPath(drawer ? "pm-drawer.json" : "pm-switch.json"),
        JSON.stringify(result),
      );
      expect(result).toMatchObject({
        events: ["hidden", "visible"],
        blank: 0,
        draftKept: true,
        member: "PM",
        focused: true,
      });
    }
    await expect
      .poll(async () => (await root.send("Target.getTargetInfo", { targetId })).targetInfo.url)
      .toBe(`${baseURL}/`);
    await ready(`document.querySelector('aside button[aria-label="PM"]')`);
    await evaluate(`document.querySelector('aside button[aria-label="PM"]').click()`);
    await ready(`document.querySelector('.mast h1').innerText === 'PM'`);
    await evaluate(`const input = document.querySelector('main textarea'); input.focus()`);
    await send("Input.insertText", { text: "写一份反馈箱 PRD" });
    await restore(false);
    await evaluate(
      `const files = () => document.querySelectorAll('article button[aria-label="打开 反馈箱产品规格.md"]'); const before = files().length; input.form.requestSubmit()`,
    );
    await ready(
      `files().length === before + 1 && !input.value && document.querySelector('.mast [role=status]').innerText === '等你拍板'`,
    );
    await evaluate(`input.focus()`);
    await send("Input.insertText", { text: "补充试点范围" });
    await evaluate(`const opener = files()[before]; opener.focus(); opener.click()`);
    await ready(`document.querySelector('dialog[open] .prose h2')?.innerText === '反馈箱产品规格'`);
    await evaluate(`document.querySelector('dialog[open] .artifact-contents').focus()`);
    await restore(true);
    await send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Escape",
      windowsVirtualKeyCode: 27,
    });
    await ready(
      `document.activeElement === opener && !document.querySelector('dialog[open]') && input.value === '补充试点范围'`,
    );
  } finally {
    await root.send("Target.closeTarget", { targetId });
    await root.detach();
  }
});
