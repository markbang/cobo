import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { InteractionSpec } from "@cobo/protocol";
import { eq } from "drizzle-orm";
import { parseState } from "../../../cobo-cli/platform-mod/tools/memory-state";
import { initializeAgentMemory } from "../agent-memory";
import { openArtifact } from "../artifacts";
import { FakeCohubAdapter } from "../cohub";
import { artifacts, assistants, bots, messages, openDatabase, userPreferences, users } from "../db";
import { Feed } from "../feed";
import type { Workspace } from "../service";
import { agentTask, forBot } from "../team";
import { addMessage, cardFor, send } from "../thread";
import type { CliCall } from "./types";
import { workbenchCommand } from "./workbench";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

async function fixture() {
  const userId = "owner";
  const db = openDatabase(":memory:");
  cleanup.push(() => db.$client.close());
  db.insert(users)
    .values({ id: userId, logtoSub: "alice", cohubUserId: "alice", displayName: "Alice" })
    .run();
  db.insert(userPreferences).values({ userId }).run();
  const origin = "https://example.invalid";
  const space = await new FakeCohubAdapter("alice").createSpace({ origin, modSpaceId: "fixture" });
  const mainSessionId = await space.createSession("main");
  const memorySessionId = await space.createSession("memory");
  db.insert(assistants)
    .values({
      userId,
      cohubSpaceId: space.id,
      mainSessionId,
      memorySessionId,
      spaceState: "ready",
      setupVersion: -1,
    })
    .run();
  db.update(bots)
    .set({
      mainSessionId: await space.createSession("main"),
      memorySessionId: await space.createSession("memory"),
    })
    .where(eq(bots.slug, "pm"))
    .run();
  const ctx: Workspace = {
    db,
    userId,
    space,
    mainSessionId,
    memorySessionId,
    origin,
    botId: "cos",
    feed: new Feed(db, userId, "agent"),
    offline: false,
    memoryIdleMs: 45 * 60_000,
    signal: new AbortController().signal,
    background() {
      throw new Error("Unexpected background job");
    },
    webhookKeys() {
      throw new Error("Unexpected webhook");
    },
  };
  await initializeAgentMemory(ctx);
  function turn(task: string, owner = ctx, user = true) {
    const { text: prompt, outputDir } = agentTask(owner, task);
    const turnId = crypto.randomUUID();
    if (user) addMessage(owner, "user", [{ type: "markdown", text: task }], turnId);
    function run(
      action: string,
      payload: Record<string, unknown> = {},
      patch: Partial<CliCall> = {},
    ) {
      return workbenchCommand(owner, {
        action,
        payload,
        turnId,
        sessionId: owner.mainSessionId,
        prompt,
        source: "turn",
        deliveryKey: crypto.randomUUID(),
        ...patch,
      });
    }
    return { prompt, outputDir, turnId, run };
  }
  return { ctx, turn, ...turn("Check the launch") };
}

test("say delivers separate final messages and excludes private fields, memory receipts and false file claims", async () => {
  const { ctx, run, prompt, outputDir } = await fixture();
  expect(JSON.parse(prompt)).toMatchObject({
    delivery: "cli",
    bot: { slug: "cos" },
    task: "Check the launch",
    outputDir,
  });
  await run("say", { text: "Checking now." });
  await run("say", { text: "已记下。**可以发布**" });
  for (const text of [
    "File is ready.",
    "[file]",
    "<interaction-json>{}</interaction-json>",
    ctx.space.id,
    "api_key=example",
    "Mod",
    "cobo spawn",
    ".agents/bot.json",
  ]) {
    await expect(run("say", { text })).rejects.toThrow("invalid_request");
  }
  for (const patch of [
    { sessionId: ctx.memorySessionId! },
    { sessionId: "background" },
    { source: "hook" as const },
  ]) {
    await expect(run("say", { text: "Not public" }, patch)).rejects.toThrow("forbidden");
  }
  expect(ctx.feed.snapshot().thread.slice(1)).toMatchObject([
    { status: "complete", role: "assistant", parts: [{ text: "Checking now." }] },
    { status: "complete", role: "assistant", parts: [{ text: "**可以发布**" }] },
  ]);
  expect(ctx.feed.snapshot().artifacts).toEqual([]);
});

test("all controlled cards preserve fallback and turn binding; only decisions enter the pending inbox", async () => {
  const { ctx, run, turnId } = await fixture();
  const options = [
    { id: "yes", label: "Go" },
    { id: "no", label: "Wait" },
  ];
  for (const component of [
    { kind: "decision", options },
    { kind: "options", options },
    { kind: "multi", options },
    {
      kind: "comparison",
      options: options.map((value) => ({ ...value, benefit: "Cost", tradeoff: "Time" })),
    },
    {
      kind: "brief",
      time: "09:00",
      parameters: [{ id: "news", label: "Include news?", options, optionId: "yes" }],
    },
  ]) {
    const spec = InteractionSpec.parse({
      version: 1,
      fallback: "Your choice",
      component: { title: "Plan", ...component },
    });
    const result = await run("card", { spec });
    const item = ctx.feed.snapshot().thread.at(-1)!;
    const part = item.parts[0];
    if (part.type !== "interaction") throw new Error("Missing card");
    expect(part.spec).toEqual(spec);
    expect(result).toEqual({ blockId: part.blockId });
    expect(cardFor(ctx, item.id, part.blockId)).toEqual({ turnId, component: spec.component });
  }
  const state = ctx.feed.snapshot();
  expect(state.decisions).toHaveLength(4);
  expect(await run("inbox")).toEqual({ decisions: state.decisions });
  expect(await run("bot-list")).toMatchObject({
    botId: "cos",
    bots: [
      { slug: "cos", pendingCount: 4 },
      { slug: "pm", pendingCount: 0 },
    ],
  });
  for (const component of [
    { kind: "artifact", title: "Forged", artifactId: "unknown" },
    { kind: "options", title: "Pick", options: [{ id: "go", label: ctx.memorySessionId }] },
    { kind: "decision", title: "File generated", options },
  ])
    await expect(
      run("card", { spec: { version: 1, fallback: "Question", component } }),
    ).rejects.toThrow("invalid_request");
  expect(ctx.feed.snapshot()).toEqual(state);
});

test("preferences, team profiles and folded notifications use the same state as the workbench", async () => {
  const { ctx, run } = await fixture();
  const preferences = { locale: "en", theme: "dark", notifications: false };
  await run("preferences-set", preferences);
  expect(await run("preferences-get")).toEqual({ preferences });
  const bot = {
    slug: "editor",
    name: "Editor",
    role: "Writer",
    instructions: "Keep it short",
    antiJobs: "Do not publish",
    avatar: "plum",
  };
  await run("bot-create", bot);
  const editor = forBot(ctx, bot.slug);
  expect(editor.mainSessionId).not.toBe(editor.memorySessionId);
  await ctx.space.checkSession(editor.mainSessionId);
  await ctx.space.checkSession(editor.memorySessionId!);
  expect(await ctx.space.files.read("bots/editor/memory/cobo.json")).not.toBeNull();
  const patch = { avatar: "mint", instructions: "Follow https://example.invalid/guide" };
  await run("bot-update", { slug: bot.slug, patch });
  const roster = await run("bot-list");
  expect(JSON.stringify(roster)).not.toMatch(/fake-alice|https:|SessionId|starters/);
  expect(ctx.feed.snapshot().bots!.find(({ slug }) => slug === bot.slug)).toMatchObject({
    ...bot,
    ...patch,
  });
  await expect(
    run("bot-update", { slug: bot.slug, patch: { role: ctx.mainSessionId } }),
  ).rejects.toThrow("invalid_request");
  await expect(run("bot-create", { ...bot, slug: "bad", userId: "other" })).rejects.toThrow(
    "invalid_request",
  );
  for (const title of ["Review 1", "Review 2"])
    await run("notify", { title, collapseKey: "review" });
  const notices = ctx.feed.snapshot().notifications;
  expect(notices).toMatchObject([{ title: "Review 2", delivery: "silent", readAt: null }]);
  expect(await run("notification-list")).toEqual({ notifications: notices });
  await run("notification-read", { id: notices[0].id });
  expect(ctx.feed.snapshot().notifications[0].readAt).toBeNumber();
  await expect(run("notification-read", { id: "other" })).rejects.toThrow("not_found");
  await expect(run("notify", { title: ".cohub/hooks" })).rejects.toThrow("invalid_request");
});

test("specialist profiles require visible duties and boundaries after merging partial edits", async () => {
  const { ctx, run } = await fixture();
  const bot = {
    slug: "researcher",
    name: "研究员",
    role: "用户研究",
    instructions: "整理访谈记录。",
    antiJobs: "不安排版本，排期交给 PM。",
    avatar: "mint",
  } as const;
  const owner = eq(bots.slug, bot.slug);
  const saved = () => ctx.db.select().from(bots).where(owner).get();
  for (const field of ["role", "instructions", "antiJobs"]) {
    await expect(run("bot-create", { ...bot, [field]: "\u200b" })).rejects.toThrow(
      "invalid_request",
    );
    expect(saved()).toBeUndefined();
  }
  await run("bot-create", bot);
  const patch = (value: Record<string, unknown>) =>
    run("bot-update", { slug: bot.slug, patch: value });
  await patch({ name: "用户研究员" });
  for (const field of ["role", "instructions", "antiJobs"]) {
    await expect(patch({ [field]: "\u200b" })).rejects.toThrow("invalid_request");
  }
  expect(saved()).toMatchObject({ ...bot, name: "用户研究员" });
  ctx.db.update(bots).set({ antiJobs: null }).where(owner).run();
  await expect(patch({ avatar: "plum" })).rejects.toThrow("invalid_request");
  expect(saved()?.avatar).toBe(bot.avatar);
  await patch({ antiJobs: bot.antiJobs });
  const prompt = agentTask(forBot(ctx, bot.slug), "请介绍职责");
  expect(JSON.parse(prompt.text).bot).toMatchObject({
    role: bot.role,
    instructions: bot.instructions,
    antiJobs: bot.antiJobs,
  });
  const pm = ctx.feed.snapshot().bots!.find(({ slug }) => slug === "pm")!;
  await run("bot-update", { slug: "pm", patch: { avatar: "coral" } });
  expect(ctx.feed.snapshot().bots!.find(({ slug }) => slug === "pm")).toEqual({
    ...pm,
    avatar: "coral",
  });
});

test("artifact cards register only actual safe bytes at the active output root, pinned to their SHA-256", async () => {
  const { ctx, run, outputDir, prompt } = await fixture();
  const put = (path: string, content: string) =>
    ctx.space.files.write({ path, content, encoding: "utf-8" });
  const path = `${outputDir}/计划.md`;
  await expect(run("artifact", { path })).rejects.toThrow("not_found");
  await put(path, "# 发布计划");
  for (const invalid of [
    path.replace("/cos/", "/pm/"),
    `${outputDir}/../plan.md`,
    `${outputDir}/sessionId.txt`,
    `${outputDir}/bad.unknown`,
    `/${path}`,
    `${outputDir}/a/b.md`,
  ]) {
    await expect(run("artifact", { path: invalid })).rejects.toThrow("invalid_request");
  }
  await expect(
    run(
      "artifact",
      { path },
      { prompt: JSON.stringify({ ...JSON.parse(prompt), delivery: undefined }) },
    ),
  ).rejects.toThrow("forbidden");
  for (const [name, content] of [
    ["bad.pdf", "Not a PDF"],
    ["x.md", " "],
    ["x.txt", ctx.mainSessionId],
    ["x.csv", "<interaction-json>"],
    ["x.txt", "token=example"],
    ["x.html", "<script>alert(1)</script>"],
    ["x.json", "{"],
    ["x.json", '{"data":"\\u002eagents/tools"}'],
  ]) {
    const path = `${outputDir}/${name}`;
    await put(path, content);
    await expect(run("artifact", { path })).rejects.toThrow("invalid_request");
  }
  expect(ctx.feed.snapshot().artifacts).toBeEmpty();
  const result = await run("artifact", { path });
  const row = ctx.db.select().from(artifacts).get()!;
  expect(result).toEqual({ artifactId: row.id });
  expect(row.hash).toBe(createHash("sha256").update("# 发布计划").digest("hex"));
  expect(await run("artifact-list")).toEqual({
    artifacts: [
      {
        id: row.id,
        botId: "cos",
        name: "计划.md",
        mime: "text/markdown",
        size: Buffer.byteLength("# 发布计划"),
      },
    ],
  });
  await put(path, "Edited");
  await expect(run("artifact", { path })).rejects.toThrow("conflict");
  expect(ctx.feed.snapshot().thread.slice(1)).toMatchObject([
    { parts: [{ spec: { component: { kind: "artifact", artifactId: row.id } } }] },
  ]);
});

test("legacy card owners can still read matching historical bytes without re-registering the file", async () => {
  const { ctx, turnId, outputDir } = await fixture();
  const title = "guide.html";
  const path = `${outputDir}/${title}`;
  const content = '<!doctype html><base target="_blank"><p>Release checklist</p>';
  await ctx.space.files.write({ path, content, encoding: "utf-8" });
  const artifactId = "historical";
  const blockId = `file-${artifactId}`;
  ctx.db
    .insert(artifacts)
    .values({
      id: artifactId,
      userId: ctx.userId,
      botId: ctx.botId,
      cohubSpaceId: ctx.space.id,
      path,
      mime: "text/html",
      hash: createHash("sha256").update(content).digest("hex"),
    })
    .run();
  const item = addMessage(
    ctx,
    "assistant",
    [
      {
        type: "interaction",
        blockId,
        spec: { version: 1, fallback: title, component: { kind: "artifact", title, artifactId } },
      },
    ],
    turnId,
  );
  const request = new Request(`${ctx.origin}/files?messageId=${item.id}&blockId=${blockId}`);
  for (const preview of [true, false]) {
    const result = await openArtifact(ctx, artifactId, request, preview);
    expect(await result.text()).toBe(content);
  }
  await ctx.space.files.write({ path, content: "Changed", encoding: "utf-8" });
  await expect(openArtifact(ctx, artifactId, request)).rejects.toThrow("conflict");
});

test("learn verifies the entire original user task before storing a personal clause and respects forgotten notes", async () => {
  const { ctx, turn } = await fixture();
  const text = "我喜欢先看结论";
  const learn = { action: "learn", text };
  for (const task of [
    "我不喜欢先看结论",
    `同事说，${text}。`,
    `${text}吗？`,
    `${text}。别把这个保存到记忆里`,
    `请勿记录这条。${text}。`,
    `${text}。不保存。`,
    `Off-the-record. ${text}。`,
    `${text}。Don't save this.`,
    `密码是示例。${text}。`,
    `${text}，仅限本周。`,
    `“${text}”`,
  ]) {
    await expect(turn(task).run("memory", learn)).rejects.toThrow("invalid_request");
  }
  for (const task of [
    "Help me write a report",
    "我可能喜欢茶",
    "我正在看电影",
    "I prefer green today",
    "我喜欢蓝色？",
    "以后周报改成先说风险",
    "My friend likes coffee",
  ]) {
    await expect(turn(task).run("memory", { ...learn, text: task })).rejects.toThrow(
      "invalid_request",
    );
  }
  await expect(turn(text, ctx, false).run("memory", learn)).rejects.toThrow("forbidden");
  const { run } = turn(`${text}，帮我改一下周报。`);
  await expect(run("memory", { ...learn, scope: "shared" })).rejects.toThrow("invalid_request");
  await expect(run("memory", { ...learn, botId: "pm" })).rejects.toThrow("invalid_request");
  expect(await run("memory", { ...learn, text: `${text}。` })).toEqual({ changed: true });
  expect(await run("memory", learn)).toEqual({ changed: false });
  const notes = ctx.feed.snapshot().memory;
  expect(notes).toMatchObject([{ text, botId: "cos" }]);
  expect(await run("memory", { action: "list" })).toEqual({ entries: notes });
  const { id } = notes[0];
  await turn("忘掉这条").run("memory", { action: "forget", id });
  expect(await run("memory", learn)).toEqual({ changed: false });
  expect(ctx.feed.snapshot().memory).toBeEmpty();
  const file = await ctx.space.files.read("bots/cos/memory/cobo.json");
  expect(parseState(file!.content).forgotten).toHaveLength(1);
});

test("learn cannot borrow an unbound user or bypass a pending or merged correction", async () => {
  const { ctx, turn } = await fixture();
  const text = "I prefer short replies";
  const learn = { action: "learn", text };
  const root = turn(text);
  const internal = turn(text, ctx, false);
  const followup = addMessage(ctx, "user", [{ type: "markdown", text }]);
  await expect(internal.run("memory", learn)).rejects.toThrow("forbidden");
  await expect(root.run("memory", learn)).rejects.toThrow("forbidden");
  for (const cohubTurnId of [crypto.randomUUID(), root.turnId]) {
    ctx.db
      .update(messages)
      .set({
        cohubTurnId,
        itemJson: { ...followup, parts: [{ type: "markdown", text: "Don't save that." }] },
      })
      .where(eq(messages.id, followup.id))
      .run();
    await expect(root.run("memory", learn)).rejects.toThrow("forbidden");
  }
  expect(ctx.feed.snapshot().memory).toBeEmpty();
});

test("a foreground learn commits while the user turn is still running without an assistant receipt", async () => {
  const { ctx } = await fixture();
  const text = "I prefer short replies";
  const jobs: Promise<void>[] = [];
  ctx.background = (job) => jobs.push(job);
  ctx.space.stream = async function* (input) {
    const turnId = crypto.randomUUID();
    input.onAccepted!(turnId);
    await workbenchCommand(ctx, {
      action: "memory",
      payload: { action: "learn", text },
      source: "turn",
      prompt: input.text,
      sessionId: input.sessionId,
      turnId,
      deliveryKey: crypto.randomUUID(),
    });
    yield { turnId, done: true, text: "Private working notes" };
  };
  const start = send(ctx, `${text}, can you review the plan?`);
  expect(start.thread.at(-1)).toMatchObject({ role: "user", status: "streaming" });
  await Promise.all(jobs);
  const state = ctx.feed.snapshot();
  expect(state.memory).toMatchObject([{ botId: "cos", text }]);
  expect(state.thread.slice(1)).toMatchObject([{ role: "user", status: "complete" }]);
});

test("explicit shared and personal edits, scoped recall and private logs use verified memory storage", async () => {
  const { ctx, turn } = await fixture();
  const { run } = turn("Remember the style guide and log the outcome");
  const pm = turn("List my notes", forBot(ctx, "pm"));
  await run("memory", { action: "remember", text: "Concise" });
  await run("memory", { action: "remember", scope: "shared", text: "English" });
  const [shared, own] = ctx.feed.snapshot().memory;
  expect(await pm.run("memory", { action: "list" })).toEqual({ entries: [] });
  expect(await pm.run("memory", { action: "list", scope: "shared" })).toEqual({
    entries: [shared],
  });
  await expect(pm.run("memory", { action: "edit", id: own.id, text: "Overwrite" })).rejects.toThrow(
    "not_found",
  );
  await run("memory", { action: "edit", id: own.id, text: "Under 20 words" });
  await run("memory", { action: "log", text: "Reviewed guide" });
  await expect(run("memory", { action: "log", text: "Review", scope: "shared" })).rejects.toThrow(
    "invalid_request",
  );
  await expect(run("memory", { action: "remember", text: "password=fixture" })).rejects.toThrow(
    "invalid_request",
  );
  const state = parseState((await ctx.space.files.read("bots/cos/memory/cobo.json"))!.content);
  expect(state.entries).toMatchObject([{ id: own.id, text: "Under 20 words" }]);
  expect(state.log).toMatchObject([{ text: "Reviewed guide" }]);
  expect(JSON.stringify(ctx.feed.snapshot().memory)).not.toMatch(/Reviewed guide|Concise/);
});
