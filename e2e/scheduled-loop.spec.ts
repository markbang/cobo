import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { expect, test } from "@playwright/test";
import type { WorkbenchSnapshot } from "../packages/protocol/src";

const title = '核对「周报」中的 "待处理" 项';
const trigger = { kind: "schedule", cron: "35 7 * * 5", timezone: "Asia/Shanghai" };
const privateText =
  /\[cobo-loop:|Unattended|No one is watching|Never send progress|read-only check|Check title:|No new actionable change|cobo (say|notify|bot list)|PRIVATE_NO_CHANGE/i;

function quiet(state: WorkbenchSnapshot) {
  expect(state.agent).toBe(true);
  expect(state.thread).toEqual([]);
  expect(state.notifications).toEqual([]);
  expect(state.memory).toEqual([]);
  expect(JSON.stringify(state)).not.toMatch(privateText);
}

// Read the wire before DTO parsing so unknown fields and transient deltas cannot hide leaks.
async function replay(origin: string, cursor: number, end: number) {
  expect(end).toBeGreaterThan(cursor);
  const events = await fetch(`${origin}/api/events`, {
    headers: { "Last-Event-ID": String(cursor) },
    signal: AbortSignal.timeout(5000),
  });
  const input = Readable.from(events.body!).setEncoding("utf8");
  try {
    for await (const line of createInterface({ input })) {
      expect(line).not.toMatch(privateText);
      if (!line.startsWith("data: ")) continue;
      const event = JSON.parse(line.slice(6));
      expect(event.type).toBe("snapshot");
      expect(event.snapshot.cursor).toBe(++cursor);
      quiet(event.snapshot);
      if (cursor === end) return;
    }
    throw new Error("Incomplete event stream");
  } finally {
    input.destroy();
  }
}

function stored(dir: string) {
  const db = new DatabaseSync(join(dir, "cobo.sqlite"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT * FROM loops").all();
    expect(rows).toMatchObject([{ title, enabled: 1 }]);
    expect(JSON.stringify(rows)).not.toMatch(privateText);
    expect(JSON.parse(String(rows[0].trigger_json))).toEqual(trigger);
    expect(db.prepare("SELECT * FROM messages").all()).toEqual([]);
    expect(db.prepare("SELECT * FROM notifications").all()).toEqual([]);
    return rows[0];
  } finally {
    db.close();
  }
}

test.use({ trace: "off", screenshot: "off", video: "off", timezoneId: trigger.timezone });

test("a native scheduled check with no changes settles silently without projecting the model frame", async ({
  page,
}) => {
  const dir = await mkdtemp(join(tmpdir(), "cobo-schedule-"));
  const workspace = join(dir, "space");
  await mkdir(workspace);
  const server = spawn("bun", ["packages/server/test/scheduled-loop-fixture.ts", workspace], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    stdio: ["pipe", "pipe", "inherit"],
  });
  try {
    const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
    const read = async () => {
      const line = await lines.next();
      if (line.done) throw new Error("Scheduled loop fixture exited unexpectedly");
      return line.value;
    };
    const origin = await read();
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const snapshot = async () => {
      const state: WorkbenchSnapshot = await (
        await page.request.get(`${origin}/api/workbench`)
      ).json();
      quiet(state);
      return state;
    };
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const connected = page.waitForResponse(`${origin}/api/events`);
    await page.goto(origin);
    expect((await connected).headers()["content-type"]).toContain("text/event-stream");
    const initial = await snapshot();
    expect(initial.loops).toEqual([]);
    await button("盯办").click();
    await button("新建盯办").click();
    await page.getByLabel("盯办事项").fill(title);
    await page.getByLabel("重复").selectOption({ label: "每周五" });
    await page.getByLabel("时间", { exact: true }).fill("07:35");
    page.once("dialog", (dialog) => dialog.accept());
    const created = page.waitForResponse(`${origin}/api/loops`);
    await button("创建").click();
    const response = await created;
    expect(response.status()).toBe(200);
    expect(response.request().headers()["x-cobo-allow-agent"]).toBe(initial.viewer.id);
    const state: WorkbenchSnapshot = await response.json();
    quiet(state);
    expect(state.loops).toMatchObject([{ title, trigger, lastRun: null }]);
    const loop = page.getByRole("article", { name: title, exact: true });
    const status = loop.getByRole("status");
    await expect(status).toHaveText("尚未触发");
    await expect(page.locator("body")).not.toContainText(privateText);
    expect(stored(dir).run_json).toBeNull();
    const refreshes: string[] = [];
    page.on("request", (request) => {
      if (request.isNavigationRequest() || request.url() === `${origin}/api/workbench`)
        refreshes.push(request.url());
    });
    server.stdin.write("tick\n");
    const { userContent, schedule, actions, jobId, turnId } = JSON.parse(await read());
    expect(schedule).toEqual({
      mode: "repeat",
      cronExpression: trigger.cron,
      timezone: trigger.timezone,
    });
    expect(actions).toEqual([
      ["bot-list", 200],
      ["memory", 200],
      ["loop-list", 403],
      ["hook-settled", 200],
    ]);
    expect(userContent).toEqual([{ type: "text", text: expect.any(String) }]);
    const prompt = userContent[0].text;
    expect(prompt.split("\n")[0]).toBe(`[cobo-loop:${state.loops[0].id}]`);
    expect(prompt).toContain("Unattended scheduled tick for cos");
    expect(prompt).toContain("No one is watching");
    expect(prompt).toContain(
      "Never send progress updates, stop to ask questions, or list, inspect, create, edit or delete schedules or loops",
    );
    expect(prompt).toContain("read-only check");
    expect(prompt).toContain(`Check title: ${JSON.stringify(title)}`);
    expect(prompt).toContain(
      "No new actionable change: end silently without cobo say or cobo notify",
    );
    const visible = async () => {
      await expect(status).toContainText("已完成");
      await expect(loop).toContainText("每周五 07:35 · Asia/Shanghai");
      await expect(page.locator(".messages article")).toHaveCount(0);
      await expect(page.locator("body")).not.toContainText(privateText);
    };
    await visible();
    expect(refreshes).toEqual([]);
    const settled = await snapshot();
    const run = { status: "completed", summary: null };
    expect(settled.loops).toEqual([
      { ...state.loops[0], lastRun: run, lastTriggeredAt: expect.any(Number) },
    ]);
    expect(settled.cursor).toBeGreaterThan(state.cursor);
    await replay(origin, initial.cursor, settled.cursor);
    await page.reload();
    await button("盯办").click();
    await visible();
    expect((await snapshot()).loops).toEqual(settled.loops);
    const row = stored(dir);
    expect(row.cohub_cron_job_id).toBe(jobId);
    expect(JSON.parse(String(row.run_json))).toMatchObject({ ...run, turnId });
    expect(await page.pageErrors()).toEqual([]);
  } finally {
    server.kill();
    await rm(dir, { recursive: true, force: true });
  }
});
