import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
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

export function expectDelta({ envelope }: PromptTrace, task: string) {
  expect(envelope).toEqual({
    delivery: "cli",
    task,
    outputDir: expect.stringMatching(/^bots\/cos\/deliverables\/[a-f0-9-]{36}$/),
  });
}

function checkLiveRows(dir: string, script: Step[], prompts: PromptTrace[]) {
  const db = new DatabaseSync(join(dir, "cobo.sqlite"), { readOnly: true });
  try {
    const users = db
      .prepare(
        "SELECT * FROM messages WHERE json_extract(item_json, '$.role') = 'user' ORDER BY rowid",
      )
      .all();
    expect(users).toHaveLength(script.length);
    expect(prompts).toHaveLength(script.length);
    for (const [i, { task, mergedTasks }] of script.entries()) {
      const { sessionId, envelope, promptHash } = prompts[i];
      const row = users[i];
      expect(JSON.parse(String(row.item_json))).toMatchObject({
        parts: [{ type: "markdown", text: task }],
        status: "complete",
      });
      expect(row.cohub_session_id).toEqual(sessionId);
      expect(row.cohub_turn_id).toBeTruthy();
      expect(row.agent_prompt_hash).toBe(envelope.bot ? null : promptHash);
      if (mergedTasks) {
        for (const merged of users.slice(i + 1, i + 1 + mergedTasks.length))
          expect(merged.cohub_turn_id).toEqual(row.cohub_turn_id);
      }
      if (script[i].live === "race") expect(row.cohub_turn_id).not.toBe(users[i - 1].cohub_turn_id);
    }
  } finally {
    db.close();
  }
}

export function agentTest(
  title: string,
  script: Step[],
  check: (agent: Agent) => Promise<void>,
  checkReplay?: (frames: WorkbenchSnapshot[]) => void,
) {
  test(title, async ({ page }) => {
    const dir = await mkdtemp(join(tmpdir(), "cobo-natural-"));
    const workspace = join(dir, "space");
    await mkdir(workspace);
    const session = { name: "fixture", value: crypto.randomUUID(), httpOnly: true };
    const cookie = script.some((step) => step.file || step.work || step.avatars)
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
          await expect(field).toHaveValue("");
          await expect(submit).toBeDisabled();
          await expect.poll(() => submissions).toBe(count + 1);
          await field.press("Control+Enter");
          await expect(field).toHaveValue("");
          await expect(submit).toBeDisabled();
          expect(submissions).toBe(count + 1);
          await field.fill(nextDraft);
          await expect(submit).toBeEnabled();
          await expect(field).toHaveValue(nextDraft);
          await expect(page.locator(".messages article.user .bubble")).toHaveCount(count + 1);
          expect(submissions).toBe(count + 1);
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
      const trace = async (): Promise<PromptTrace[]> =>
        JSON.parse(await readFile(join(dir, "prompts.json"), "utf8"));
      await check({
        page,
        workspace,
        advance: (name) => server.stdin.write(name + "\n"),
        send,
        reload,
        trace,
        snapshot,
        settled,
      });
      const live = script.some((step) => step.live) ? await trace() : undefined;
      if (live) checkLiveRows(dir, script, live);
      const reminders = (live ?? []).flatMap(({ envelope }, i) =>
        script[i].live ? [JSON.stringify(envelope.task)] : [],
      );
      expect(refreshes).toHaveLength(reloads);
      await expect(page.locator("body")).not.toContainText(privateData);
      expect(await page.pageErrors()).toEqual([]);

      // Replay every feed update, not just the last rendered state: no private draft or transient bubble.
      const final = await snapshot();
      let cursor = initial.cursor;
      const accepted: string[] = [];
      const replay: WorkbenchSnapshot[] = [];
      for await (const frame of client.watch(initial, AbortSignal.timeout(5000))) {
        if (checkReplay) replay.push(frame);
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
        for (const [i, user] of users.entries()) {
          expect(user.parts).toEqual([
            { type: "markdown", text: script[i].task.replaceAll("{{origin}}", origin) },
          ]);
        }
        expect(frame.thread.map((item) => item.id)).toEqual(
          final.thread.slice(0, frame.thread.length).map((item) => item.id),
        );
        const json = JSON.stringify(frame);
        expect(json).not.toMatch(privateData);
        for (const reminder of reminders) expect(json).not.toContain(reminder);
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
      checkReplay?.(replay);
      expect(accepted).toEqual(
        final.thread.filter((item) => item.role === "user").map((item) => item.id),
      );
    } finally {
      server.kill();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
