import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, test, type Page } from "@playwright/test";
import type { WorkbenchSnapshot } from "../packages/protocol/src";
import { createCoboClient } from "../packages/sdk/src";
import type { PromptTrace, Step } from "../packages/server/test/natural-fixture";

const privateData =
  /PRIVATE_|\[file\]|\[answer\]|\[cobo-|Memory pass:|personal-alice|fixture-alice|(?:space|session|turn|worker)Id|COHUB_EXECUTION_TOKEN|\.cohub|\.agents\/skills|bots\/cos\/deliverables\/|\/mods\//i;

type Agent = {
  page: Page;
  workspace: string;
  advance: (name: "continue" | "finish" | "report" | "pass") => void;
  reload: () => Promise<void>;
  send: (task: string, nextDraft?: string) => Promise<string>;
  trace: () => Promise<PromptTrace[]>;
  snapshot: () => Promise<WorkbenchSnapshot>;
  settled: (id: string, status?: "complete" | "failed") => Promise<WorkbenchSnapshot>;
};

export function agentTest(title: string, script: Step[], check: (agent: Agent) => Promise<void>) {
  test(title, async ({ page }) => {
    const dir = await mkdtemp(join(tmpdir(), "cobo-natural-"));
    const workspace = join(dir, "space");
    await mkdir(workspace);
    const session = { name: "fixture", value: crypto.randomUUID(), httpOnly: true };
    const cookie = script.some((step) => step.file || step.work)
      ? `${session.name}=${session.value}`
      : undefined;
    const server = spawn(
      "bun",
      ["packages/server/test/natural-fixture.ts", workspace, JSON.stringify(script)],
      {
        stdio: ["pipe", "pipe", "inherit"],
        env: { PATH: process.env.PATH, HOME: process.env.HOME, FIXTURE_SESSION: cookie },
      },
    );
    try {
      const [origin] = await once(createInterface({ input: server.stdout }), "line");
      expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      if (cookie) await page.context().addCookies([{ ...session, url: origin }]);
      const events = page.waitForResponse(`${origin}/api/events`);
      await page.goto(origin);
      expect((await events).headers()["content-type"]).toContain("text/event-stream");
      const client = createCoboClient({
        origin,
        fetch: (url, init) => {
          const headers = new Headers(init.headers);
          if (cookie) headers.set("cookie", cookie);
          return fetch(url, { ...init, headers });
        },
      });
      const snapshot = () => client.workbench();
      const initial = await snapshot();
      expect(initial.thread).toEqual([]);
      let reloads = 0;
      let submissions = 0;
      const refreshes: string[] = [];
      page.on("request", (request) => {
        if (request.url() === `${origin}/api/messages`) submissions++;
        if (new URL(request.url()).pathname === "/api/workbench") refreshes.push(request.url());
      });
      async function assertConsent() {
        expect(
          await page.evaluate(
            (key) => localStorage.getItem(key),
            `cobo-agent-v2:${initial.viewer.id}`,
          ),
        ).toBe("yes");
      }
      async function reload() {
        await assertConsent();
        reloads++;
        const connected = page.waitForResponse(`${origin}/api/events`);
        await page.reload();
        expect((await connected).headers()["content-type"]).toContain("text/event-stream");
        await assertConsent();
      }
      async function send(task: string, nextDraft?: string) {
        const field = page.getByRole("textbox", { name: /^(消息|Message)$/ });
        const submit = page.getByRole("button", { name: /^(发送|Send)$/ });
        if ((await field.inputValue()) !== task) await field.fill(task);
        await expect(submit).toBeEnabled();
        const count = submissions;
        if (!count) page.once("dialog", (dialog) => dialog.accept());
        const sent = page.waitForResponse(`${origin}/api/messages`, { timeout: 5000 });
        await submit.click();
        if (nextDraft) {
          await expect(submit).toBeDisabled();
          await field.fill(nextDraft);
          await expect(submit).toBeDisabled();
          await field.press("Control+Enter");
          server.stdin.write("accept\n");
        }
        const response = await sent;
        expect(response.status()).toBe(200);
        expect(response.request().headers()["x-cobo-allow-agent"]).toBe(initial.viewer.id);
        await expect(field).toHaveValue(nextDraft ?? "");
        expect(submissions).toBe(count + 1);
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
        reload,
        trace: async () => JSON.parse(await readFile(join(dir, "prompts.json"), "utf8")),
        snapshot,
        settled,
      });
      expect(refreshes).toHaveLength(reloads);
      await expect(page.locator("body")).not.toContainText(privateData);
      expect(await page.pageErrors()).toEqual([]);

      // Replay every feed update, not just the last rendered state: no private draft or transient bubble.
      const final = await snapshot();
      let cursor = initial.cursor;
      const accepted: string[] = [];
      for await (const frame of client.watch(initial, AbortSignal.timeout(5000))) {
        expect(frame.cursor).toBe(++cursor);
        const users = frame.thread.filter((item) => item.role === "user");
        if (users.length > accepted.length) {
          const user = users.at(-1)!;
          expect(user.status).toBe("streaming");
          expect(final.thread).toContainEqual(
            expect.objectContaining({ id: user.id, role: "user", parts: user.parts }),
          );
          accepted.push(user.id);
        }
        expect(users.map((item) => item.id)).toEqual(accepted);
        expect(frame.thread.map((item) => item.id)).toEqual(
          final.thread.slice(0, frame.thread.length).map((item) => item.id),
        );
        expect(JSON.stringify(frame)).not.toMatch(privateData);
        expect(
          frame.bots!.every((bot) => final.bots!.some((member) => member.slug === bot.slug)),
        ).toBe(true);
        for (const item of frame.thread) {
          if (item.role === "user" && item.status === "streaming") continue;
          if (item.role === "assistant") expect(item.status).toBe("complete");
          expect(item.parts.length).toBeGreaterThan(0);
          expect(final.thread).toContainEqual(item);
        }
        if (cursor >= final.cursor) break;
      }
      expect(cursor).toBe(final.cursor);
      expect(accepted).toEqual(
        final.thread.filter((item) => item.role === "user").map((item) => item.id),
      );
    } finally {
      server.kill();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
