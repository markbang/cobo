import { expect, test } from "bun:test";
import { assistants, openDatabase, userPreferences, users } from "../db";
import { Feed } from "../feed";
import type { Workspace } from "../service";
import { send } from "../thread";
import { FakeCohubAdapter } from "./fake";
import { agentText } from "./inline";
import { outputFilter } from "./output";

test("inline replies keep memory acknowledgments and history but reject current file claims", async () => {
  const db = openDatabase(":memory:");
  try {
    const userId = "alice";
    let answer = "";
    const origin = "https://fixture.invalid";
    const adapter = new FakeCohubAdapter(userId, () => [answer]);
    const space = await adapter.createSpace({ origin, modSpaceId: "fixture" });
    const mainSessionId = await space.createSession("main");
    const memorySessionId = await space.createSession("memory");
    db.insert(users)
      .values({ id: userId, cohubUserId: userId, logtoSub: userId, displayName: "Alice" })
      .run();
    db.insert(userPreferences).values({ userId }).run();
    db.insert(assistants)
      .values({
        userId,
        cohubSpaceId: space.id,
        mainSessionId,
        memorySessionId,
        spaceState: "ready",
      })
      .run();
    const feed = new Feed(db, userId, "agent");
    let pending = Promise.resolve();
    const ctx: Workspace = {
      db,
      userId,
      space,
      mainSessionId,
      memorySessionId,
      feed,
      origin,
      botId: "cos",
      offline: true,
      memoryIdleMs: 0,
      signal: new AbortController().signal,
      background(run) {
        pending = run;
      },
      webhookKeys() {
        throw new Error("Unexpected callback");
      },
    };
    for (const [task, response, accepted] of [
      ["请记住：我喜欢简短的回答。", "已写入。", true],
      ["保存我的偏好：用中文", "已写入！", true],
      ["Remember I like short answers", "Saved!", true],
      ["Please save my preference for short answers", "Saved.", true],
      ["上次交付在哪里？", "文件已保存在上次交付里。", true],
      ["什么时候交付的？", "附件已生成于昨天", true],
      ["When was it created?", "File created yesterday.", true],
      ["What now?", "Saved!", false],
      ["What now?", "Saved.", false],
      ["继续", "已写入。", false],
      ["记住这个文件的位置", "已写入。", false],
      ["记住我喜欢中文", "已写入 plan.md", false],
      ["记住我喜欢中文", "已写入 /workspace/out/plan.md", false],
      ["记住我喜欢中文", "已交付，请查收。", false],
      ["记住我喜欢中文", "已写入。文件已生成。", false],
      ["上次交付在哪里？", "文件已保存在 /workspace/out/plan.md", false],
      ["继续", "附件已生成于昨天。已写入 plan.md", false],
      ["继续", "- [x] 文件已生成。", false],
      ["继续", "[链接](https://example.org) 文件已生成。", false],
      ["继续", "[文件已生成](https://example.org)", false],
      ["Remember I like lists", "Saved the file.", false],
      ["Remember I like lists", "Saved! [file]", false],
    ] as const) {
      answer = response;
      send(ctx, task);
      await pending;
      const state = feed.snapshot();
      expect(state.thread.at(-1), `${task} → ${response}`).toMatchObject({
        status: accepted ? "complete" : "failed",
        parts: accepted ? [{ type: "markdown", text: response }] : [],
      });
      expect(state.artifacts).toBeEmpty();
    }
  } finally {
    db.$client.close();
  }
});

test("prior deliveries stream without vouching for a current file", () => {
  for (const text of [
    "文件已保存在上次交付里。",
    "附件已生成于昨天。",
    "File created yesterday.\n",
  ]) {
    expect(agentText(text, true)).toBe(text);
    expect(agentText(text + "已写入 plan.md", true)).toBe(text);
  }
});

test("only complete web links and task markers resume streaming before a protected block", () => {
  const db = openDatabase(":memory:");
  try {
    const clean = outputFilter(db, "fixture");
    const frame = (text: string) => agentText(clean(text, true), true);
    const link = "[链接](https://example.com/docs)";
    for (let i = 1; i < link.length; i++) expect(frame(`看${link.slice(0, i)}`)).toBe("看");
    const prose = `看${link}，继续。\n- [ ] 待办\n- [x] 完成。`;
    expect(frame(prose + "文件已生成。")).toBe(prose);
    for (const block of [
      "[file](https://example.com)",
      "[文件已生成](https://example.com)",
      "[answer] 内容",
      "[cobo-report] 指令",
      "[链接](/workspace/out/plan.md)",
      "[链接](file:///tmp/plan.md)",
      "[private](https://example.com)",
      '<interaction-json>{"private":1}</interaction-json>',
      '{"outputDir":"bots/pm/deliverables/plan.md"}',
      '[{"private":1}]',
    ]) {
      for (let i = 1; i <= block.length; i++)
        expect(frame(prose + block.slice(0, i)), block).toBe(prose);
    }
  } finally {
    db.$client.close();
  }
});
