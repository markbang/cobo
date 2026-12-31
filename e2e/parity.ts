import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, test, type Page } from "@playwright/test";
import type { WorkbenchSnapshot } from "../packages/protocol/src";
import { createCoboClient } from "../packages/sdk/src";
import type { Step } from "../packages/server/test/natural-fixture";

const privateData =
  /PRIVATE_|\[file\]|\[answer\]|\[cobo-|Memory pass:|personal-alice|(?:space|session|turn|worker)Id|COHUB_|\.cohub|\.agents|\/workspace\/|\/mods\//i;

type Agent = {
  page: Page;
  workspace: string;
  advance: (name: "continue" | "finish" | "report") => void;
  send: (task: string) => Promise<string>;
  snapshot: () => Promise<WorkbenchSnapshot>;
  settled: (id: string, status?: "complete" | "failed") => Promise<WorkbenchSnapshot>;
};

export function agentTest(title: string, script: Step[], check: (agent: Agent) => Promise<void>) {
  test(title, async ({ page }) => {
    const dir = await mkdtemp(join(tmpdir(), "cobo-natural-"));
    const workspace = join(dir, "space");
    await mkdir(workspace);
    const server = spawn(
      "bun",
      ["packages/server/test/natural-fixture.ts", workspace, JSON.stringify(script)],
      {
        stdio: ["pipe", "pipe", "inherit"],
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      },
    );
    try {
      const [origin] = await once(createInterface({ input: server.stdout }), "line");
      expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const events = page.waitForResponse(`${origin}/api/events`);
      page.once("dialog", (dialog) => dialog.accept());
      await page.goto(origin);
      expect((await events).headers()["content-type"]).toContain("text/event-stream");
      const client = createCoboClient({ origin });
      const snapshot = () => client.workbench();
      const initial = await snapshot();
      expect(initial.thread).toEqual([]);
      const refreshes: string[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/api/workbench") refreshes.push(request.url());
      });
      async function send(task: string) {
        await page.getByRole("textbox", { name: "消息" }).fill(task);
        const sent = page.waitForResponse(`${origin}/api/messages`);
        await page.getByRole("button", { name: "发送", exact: true }).click();
        const response = await sent;
        expect(response.ok()).toBe(true);
        const state: WorkbenchSnapshot = await response.json();
        expect(state.agent).toBe(true);
        expect(JSON.stringify(state)).not.toMatch(privateData);
        const user = state.thread.at(-1)!;
        expect(user).toMatchObject({
          role: "user",
          botId: "cos",
          status: "streaming",
          parts: [{ type: "markdown", text: task }],
        });
        return user.id;
      }
      async function settled(id: string, status: "complete" | "failed" = "complete") {
        await expect
          .poll(async () => (await snapshot()).thread.find((item) => item.id === id)?.status)
          .toBe(status);
        return snapshot();
      }
      await check({
        page,
        workspace,
        advance: (name) => server.stdin.write(name + "\n"),
        send,
        snapshot,
        settled,
      });
      expect(refreshes).toEqual([]);
      await expect(page.locator("body")).not.toContainText(privateData);
      expect(await page.pageErrors()).toEqual([]);

      // Replay every feed update, not just the last rendered state: no private draft or transient bubble.
      const final = await snapshot();
      let cursor = initial.cursor;
      for await (const frame of client.watch(initial, AbortSignal.timeout(5000))) {
        expect(frame.cursor).toBe(++cursor);
        expect(JSON.stringify(frame)).not.toMatch(privateData);
        expect(
          frame.bots!.every((bot) => final.bots!.some((member) => member.slug === bot.slug)),
        ).toBe(true);
        for (const item of frame.thread.filter((item) => item.role === "assistant")) {
          expect(item.status).toBe("complete");
          expect(item.parts.length).toBeGreaterThan(0);
          expect(final.thread).toContainEqual(item);
        }
        if (cursor >= final.cursor) break;
      }
      expect(cursor).toBe(final.cursor);
    } finally {
      server.kill();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
