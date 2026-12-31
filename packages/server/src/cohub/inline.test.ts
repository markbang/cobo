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
    for (const [task, response, accepted, displayed = response] of [
      [
        "以后项目周报改成先列风险。",
        "已记下：以后的周报先列风险，再写结论。",
        true,
        "以后的周报先列风险，再写结论。",
      ],
      ["有什么建议？", "已保存你的偏好。", true, "好的。"],
      ["Use lists.", "I'll remember that.", true, "OK."],
      ["说中文。", "已记下：文件已生成。", false],
      ["说中文。", "已保存你的偏好文件。", false],
      ["说中文。", "已写入记忆：plan.md", false],
      ["Keep it short.", "I’ll remember that. Saved the file.", false],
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
        parts: accepted ? [{ type: "markdown", text: displayed }] : [],
      });
      expect(state.artifacts).toBeEmpty();
    }
  } finally {
    db.$client.close();
  }
});

test("unsolicited memory receipts never reach a frame; the actual answer streams", () => {
  const db = openDatabase(":memory:");
  try {
    const clean = outputFilter(db, "fixture");
    for (const [task, text, answer] of [
      [
        "以后项目周报改成先列风险。",
        "[answer] 已记下：以后的周报先列风险，再写结论。",
        "以后的周报先列风险，再写结论。",
      ],
      ["我更喜欢中文。", "记住了，下面用中文回答。", "下面用中文回答。"],
      ["写短点。", "已保存你的偏好。\n先看风险。", "先看风险。"],
      ["有什么建议？", "已写入记忆，下次会用中文。", "下次会用中文。"],
      ["Keep it short.", "I’ll remember that. Start with risks.", "Start with risks."],
      ["I like lists.", "I've saved your preference.\n- One", "- One"],
      ["我偏好简短的回答。", "我已记下。直接看结论。", "直接看结论。"],
      ["我偏好列表。", "已记下。", "好的。"],
      ["以后都说中文。", "已记下。", "好的。"],
      ["以后都说中文。", "已保存你的偏好", "好的。"],
      ["Use English.", "Saved your preference.", "OK."],
    ]) {
      for (let i = 1; i <= text.length; i++) {
        const chunk = text.slice(0, i);
        for (const input of [chunk, clean(chunk, true)]) {
          const frame = agentText(input, true, task);
          expect(answer.startsWith(frame), `${input} → ${frame}`).toBeTrue();
        }
      }
      expect(agentText(text, true, task)).toBe(/^(好的。|OK\.)$/.test(answer) ? "" : answer);
      expect(agentText(text, false, task)).toBe(answer);
    }
  } finally {
    db.$client.close();
  }
});

test("a protected file claim cannot reveal a hidden memory receipt", () => {
  const text = "已写入记忆：[private]";
  for (let i = 1; i <= text.length; i++)
    expect(agentText(text.slice(0, i), true, "说中文。")).toBe("");
});

test("memory requests, literal text and non-receipts stay intact", () => {
  for (const [task, text] of [
    ["请记住我喜欢中文", "已记下：你喜欢中文。"],
    ["你记住了什么？", "已保存你的偏好。"],
    ["请更新我的记忆", "已更新记忆。"],
    ["What do you remember about me?", "Saved your preference."],
    ["你保存了哪些偏好？", "已保存你的偏好：简短回答。"],
    ["What are my preferences?", "Saved your preferences: lists."],
    ["Please remember my choice.", "I’ll remember that."],
    ["把 I’ll remember that 翻译成中文", "记住了。"],
    ["Translate 记住了 into English.", "I’ll remember that."],
    ["继续", "记住了没？"],
    ["继续", "记住了？"],
    ["继续", "我没记住。"],
    ["继续", "已记下的决定不再更改。"],
    ["继续", "已保存你的偏好是什么意思？"],
    ["继续", "`已记下：` 是前缀。"],
    ["继续", "“记住了，”他说。"],
    ["Continue", "I'll remember that decision."],
    ["Continue", "I won't remember that."],
  ]) {
    expect(agentText(text, false, task), task).toBe(text);
    expect(agentText(text, true, task), task).toBe(text);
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
