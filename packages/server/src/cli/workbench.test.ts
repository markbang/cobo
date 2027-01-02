import { afterEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { InteractionSpec, type WorkCard, workPath } from "@cobo/protocol";
import { eq } from "drizzle-orm";
import { parseState } from "../../../cobo-cli/platform-mod/tools/memory-state";
import { initializeAgentMemory } from "../agent-memory";
import { openArtifact } from "../artifacts";
import { FakeCohubAdapter, type WorkInput } from "../cohub";
import { contextDelta } from "../cohub/agent";
import { steeringTask } from "../cohub/native";
import { artifacts, assistants, bots, messages, openDatabase, userPreferences, users } from "../db";
import { acceptedBootstrap, commitEpoch } from "../epoch-store";
import { fail } from "../errors";
import { Feed } from "../feed";
import { reportBot, tellBot } from "../handoffs";
import type { Workspace } from "../service";
import { agentTask, digest, forBot, syncRole } from "../team";
import { addAgentCard, addMessage, cardFor, send } from "../thread";
import type { CliCall } from "./types";
import { avatarSource, workbenchCommand } from "./workbench";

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
  await syncRole(ctx);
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

test("say preserves explicit prose without producing receipts or accepting protocol markup", async () => {
  const { ctx, run, prompt, outputDir } = await fixture();
  expect(JSON.parse(prompt)).toMatchObject({
    delivery: "cli",
    bot: { slug: "cos" },
    task: "Check the launch",
    outputDir,
  });
  const replies = [
    "Checking now.",
    "已记下。**可以发布**",
    "[answer] File is ready. [file]",
    "    cobo say 'cohub'\n    cohub spaces ls\n",
    `${ctx.space.id} api_key=example Cohub Mod cobo spawn .agents/bot.json`,
  ];
  for (const text of replies) await run("say", { text });
  for (const text of [
    "<interaction-json>{}</interaction-json>",
    "bad\0text",
    "\ud800",
    "  ",
    "a".repeat(32001),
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
  expect(ctx.feed.snapshot().thread.slice(1)).toMatchObject(
    replies.map((text) => ({
      status: "complete",
      role: "assistant",
      parts: [{ type: "markdown", text }],
    })),
  );
  expect(ctx.feed.snapshot().artifacts).toEqual([]);
});

test("say and generic cards preserve absolute work links and literal text in every field", async () => {
  const { ctx, run, turnId } = await fixture();
  const url = `${ctx.origin}${workPath(turnId)}?lang=en#intro`;
  const text = `[File is ready](${url}) https://cohub.live/docs`;
  const label = `${url} ${ctx.memorySessionId}`;
  const component = { kind: "options", title: "File generated", options: [{ id: "view", label }] };
  const spec = { version: 1, fallback: text, component };
  await run("say", { text });
  await run("card", { spec });
  const parts = [[{ text }], [{ spec }]];
  expect(
    ctx.feed
      .snapshot()
      .thread.slice(1)
      .map((item) => item.parts),
  ).toMatchObject(parts);
  expect(
    ctx.db
      .select()
      .from(messages)
      .all()
      .slice(1)
      .map(({ itemJson }) => itemJson.parts),
  ).toMatchObject(parts);
});

function publisher(ctx: Workspace) {
  const workId = crypto.randomUUID();
  const publish = mock(async ({ title, subtitle, visibility }: WorkInput): Promise<WorkCard> => ({
    kind: "work",
    workId,
    title,
    subtitle,
    visibility: visibility ?? "public",
    workType: "web",
  }));
  ctx.space.publishWork = publish;
  return publish;
}

test("only verified work can create a complete card; neither forged cards nor actions affect the inbox", async () => {
  const { ctx, run, turnId, outputDir } = await fixture();
  const publish = publisher(ctx);
  const input = {
    slug: "launch",
    title: "发布会",
    subtitle: "实时数据",
    targetType: "directory",
    targetRef: `${outputDir}/site`,
    visibility: "space",
    hideHeader: true,
  };
  const result = await run("work", input);
  expect(publish).toHaveBeenCalledWith(input, expect.any(Function));
  const item = ctx.feed.snapshot().thread.at(-1)!;
  const part = item.parts[0];
  if (part.type !== "interaction") throw new Error("Missing card");
  const { blockId, spec } = part;
  if (spec.component.kind !== "work") throw new Error("Missing work");
  const { workId } = spec.component;
  expect(result).toEqual({ messageId: item.id, blockId, workId });
  expect(cardFor(ctx, item.id, blockId)).toEqual({ turnId, component: spec.component });
  expect(JSON.stringify(item)).not.toMatch(/bots\/|targetRef|https?:|hideHeader/);
  const before = ctx.feed.snapshot();
  expect(before.decisions).toBeEmpty();
  expect(() => addAgentCard(ctx, turnId, "forged", spec)).toThrow("invalid_request");
  expect(() => addMessage(ctx, "assistant", [part])).toThrow("invalid_request");
  expect(() =>
    addMessage(ctx, "assistant", [{ type: "markdown", text: "extra" }, part], turnId),
  ).toThrow("invalid_request");
  await expect(run("card", { spec })).rejects.toThrow("invalid_request");
  expect(() =>
    send(ctx, { type: "decision.resolve", messageId: item.id, blockId, optionId: "yes" }),
  ).toThrow("invalid_request");
  for (const patch of [
    { workId: "not-a-work-id" },
    { title: ctx.space.id },
    { visibility: "public" as const },
    { url: ctx.origin },
  ]) {
    publish.mockResolvedValueOnce({ ...spec.component, ...patch });
    await expect(run("work", input)).rejects.toThrow("unavailable");
  }
  expect(ctx.feed.snapshot()).toEqual(before);
});

test("port revisions require the current member's completed delivery, not a link or CLI claim", async () => {
  const { ctx, run, turn } = await fixture();
  const { db, userId } = ctx;
  const input = { slug: "clock", title: "Clock", targetType: "port", targetRef: "3000" };
  publisher(ctx);
  await run("work", input);
  const item = ctx.feed.snapshot().thread.at(-1)!;
  const part = item.parts[0];
  if (part.type !== "interaction") throw new Error("Missing card");
  const { component } = part.spec;
  if (component.kind !== "work") throw new Error("Missing work");
  const { workId } = component;
  ctx.space.publishWork = async (_, ownsWork) => {
    if (!ownsWork?.(workId)) fail("forbidden");
    return component;
  };
  const pm = turn("Update clock", forBot(ctx, "pm"));
  await expect(pm.run("work", input)).rejects.toThrow("forbidden");
  await expect(pm.run("work", { ...input, ownsWork: true })).rejects.toThrow("invalid_request");

  db.insert(users)
    .values({ id: "other", cohubUserId: "other", logtoSub: "other", displayName: "Bob" })
    .run();
  const saved = eq(messages.id, item.id);
  db.update(messages).set({ userId: "other" }).where(saved).run();
  const update = turn("Update clock");
  await expect(update.run("work", input)).rejects.toThrow("forbidden");
  await update.run("say", { text: part.spec.fallback });
  const { itemJson, workJson } = db.select().from(messages).where(saved).get()!;
  expect(itemJson.parts).toEqual([{ type: "markdown", text: part.spec.fallback }]);
  expect(workJson).toEqual({ blockId: part.blockId, component });
  const legacy = { ...itemJson, botId: undefined };
  for (const patch of [
    { id: "wrong" },
    { botId: "pm" },
    { role: "user" as const },
    { status: "streaming" as const },
    { status: "failed" as const },
    { parts: [...itemJson.parts, ...itemJson.parts] },
  ]) {
    db.update(messages)
      .set({ userId, itemJson: { ...legacy, ...patch } })
      .where(saved)
      .run();
    await expect(update.run("work", input)).rejects.toThrow("forbidden");
  }
  for (const invalid of [
    null,
    { blockId: "", component },
    { blockId: part.blockId, component: { ...component, workId: crypto.randomUUID() } },
    { blockId: part.blockId, component, extra: true },
  ]) {
    db.update(messages).set({ itemJson: legacy, workJson: invalid }).where(saved).run();
    await expect(update.run("work", input)).rejects.toThrow("forbidden");
  }
  db.update(messages)
    .set({ itemJson: legacy, workJson, cohubSessionId: null, cohubTurnId: null })
    .where(saved)
    .run();
  expect(await update.run("work", input)).toMatchObject({ workId });
});

test("reject invalid work grants, raw metadata and nonliteral paths before publishing", async () => {
  const { ctx, run, prompt, outputDir, turnId } = await fixture();
  const publish = publisher(ctx);
  const input = {
    slug: "sample",
    title: "Sample",
    targetType: "file",
    targetRef: `${outputDir}/demo/index.html`,
  };
  for (const patch of [
    { prompt: "[cobo-loop:scheduled]" },
    { sessionId: ctx.memorySessionId! },
    { source: "hook" as const },
    { turnId: crypto.randomUUID() },
    { prompt: prompt.replace(outputDir, "bots/pm/deliverables/private") },
  ])
    await expect(run("work", input, patch)).rejects.toThrow("forbidden");
  for (const patch of [
    { slug: "-invalid" },
    { slug: "a/b" },
    { title: " " },
    { title: `${"a".repeat(200)} <interaction-json>` },
    { title: "bad\ud800" },
    { subtitle: "bad\0subtitle" },
    { visibility: "internal" },
    { hideHeader: 1 },
    { workId: crypto.randomUUID() },
    { targetType: "port", targetRef: 3000 },
    { targetType: "port", targetRef: "8080" },
    { targetType: "port", targetRef: "5173/" },
    ...[
      outputDir,
      `${outputDir}2/index.html`,
      `/${input.targetRef}`,
      `${outputDir}/../index.html`,
      `${outputDir}/dir/.env`,
      `${outputDir}/dir\\index.html`,
      `${outputDir}/%2e%2e/index.html`,
      `${outputDir}/dir//index.html`,
      `${outputDir}/index.html?x=1`,
      `${outputDir}/index.html\0`,
    ].map((targetRef) => ({ targetRef })),
  ])
    await expect(run("work", { ...input, ...patch })).rejects.toThrow("invalid_request");
  expect(publish).not.toHaveBeenCalled();
  const metadata = {
    ...input,
    slug: turnId,
    title: `支持一下 cohub APP ${ctx.origin}${workPath(crypto.randomUUID())}`,
    subtitle: `api_key=example https://cohub.live/docs ${ctx.mainSessionId}`,
  };
  await run("work", metadata);
  expect(publish).toHaveBeenCalledWith(metadata, expect.any(Function));
  const work = ctx.feed.snapshot().thread.at(-1)!.parts[0];
  if (work.type !== "interaction" || work.spec.component.kind !== "work")
    throw new Error("Missing work");
  expect(work.spec.component).toMatchObject({ title: metadata.title, subtitle: metadata.subtitle });
  expect(work.spec.fallback).toBe(`[${metadata.title}](${workPath(work.spec.component.workId)})`);
  const title = `  [预览]\n${"👩🏽‍🎨".repeat(120)}`;
  const subtitle = "进".repeat(242);
  await run("work", { ...input, title, subtitle, targetType: "port", targetRef: "5173" });
  const expectedTitle = `[预览] ${"👩🏽‍🎨".repeat(114)}…`;
  expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({
    title: expectedTitle,
    subtitle: "进".repeat(239) + "…",
  });
  const part = ctx.feed.snapshot().thread.at(-1)!.parts[0];
  if (part.type !== "interaction") throw new Error("Missing card");
  expect(part.spec.fallback).toStartWith("[\\[预览\\] ");
});

function avatarRoot(ctx: Workspace, turnId: string, prompt: string) {
  return avatarSource(ctx, {
    action: "avatar-reset",
    source: "turn",
    sessionId: ctx.mainSessionId,
    turnId,
    prompt,
    payload: {},
    deliveryKey: crypto.randomUUID(),
  });
}

test("a specialist's avatar grant belongs to its own current user turn", async () => {
  const { ctx, turn, turnId, prompt } = await fixture();
  const pm = forBot(ctx, "pm");
  const request = turn("Update avatar", pm);
  expect(avatarRoot(pm, request.turnId, request.prompt)).toBe(request.outputDir);
  expect(() => avatarRoot(pm, turnId, prompt)).toThrow("forbidden");
  expect(() => avatarRoot(ctx, request.turnId, request.prompt)).toThrow("forbidden");
  expect(() => avatarRoot(pm, turnId, request.prompt)).toThrow("forbidden");
  const next = await ctx.space.createSession("main");
  ctx.db.transaction(() => commitEpoch(pm, next));
  expect(() => avatarRoot(pm, request.turnId, request.prompt)).toThrow("forbidden");
});

test("only the exact in-flight prompt may deliver before acceptance, including a steered follow-up", async () => {
  const { ctx, run } = await fixture();
  contextDelta.set(ctx.space, { mount: "verified", supported: true });
  const publish = publisher(ctx);
  const jobs: Promise<void>[] = [];
  ctx.background = (job) => jobs.push(job);
  const submitted = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
  const accept = submitted.map(() => Promise.withResolvers<void>());
  const finish = Promise.withResolvers<void>();
  let count = 0;
  ctx.space.stream = async function* (input) {
    const index = count++;
    submitted[index].resolve(input.text);
    await accept[index].promise;
    const turnId = `queued-${index}`;
    input.onAccepted!(turnId);
    await finish.promise;
    yield { turnId, done: true, text: "", mergedIntoTurnId: index ? undefined : "queued-1" };
  };
  send(ctx, "Build a clock");
  send(ctx, "Add a /workspace/private theme");
  const input = { slug: "clock", title: "Clock", targetType: "port", targetRef: "5173" };
  for (const [index, task] of submitted.entries()) {
    const prompt = await task.promise;
    const turnId = `queued-${index}`;
    const forged = agentTask(ctx, JSON.parse(prompt).task).text;
    expect(!!JSON.parse(prompt).bot).toBe(index === 0);
    await expect(run("work", input, { turnId, prompt: forged })).rejects.toThrow("forbidden");
    expect(() => avatarRoot(ctx, turnId, forged)).toThrow("forbidden");
    expect(avatarRoot(ctx, turnId, prompt)).toBe(JSON.parse(prompt).outputDir);
    await run("work", input, { turnId, prompt });
    accept[index].resolve();
  }
  finish.resolve();
  await Promise.all(jobs);
  const prompt = await submitted[1].promise;
  await expect(run("work", input, { turnId: "unbound", prompt })).rejects.toThrow("forbidden");
  expect(publish).toHaveBeenCalledTimes(2);
  expect(ctx.feed.snapshot().thread.slice(1)).toMatchObject([
    { role: "user", status: "complete" },
    { role: "user", status: "complete" },
    { role: "assistant", status: "complete" },
    { role: "assistant", status: "complete" },
  ]);
});

test("compact grants bind the exact accepted prompt, Bot, turn and output root for files, work and memory", async () => {
  const { ctx, run } = await fixture();
  contextDelta.set(ctx.space, { mount: "verified", supported: true });
  const publish = publisher(ctx);
  const jobs: Promise<void>[] = [];
  ctx.background = (job) => jobs.push(job);
  const requests: string[] = [];
  ctx.space.stream = async function* (input) {
    const turnId = `turn-${requests.push(input.text)}`;
    input.onAccepted!(turnId);
    yield { turnId, text: "", done: true };
  };
  const task = "I prefer short replies";
  for (const text of ["Hello", task, task]) send(ctx, text);
  await Promise.all(jobs);
  for (const [index, wire] of requests.entries()) {
    const turnId = `turn-${index + 1}`;
    const row = ctx.db.select().from(messages).where(eq(messages.cohubTurnId, turnId)).get()!;
    expect(row.agentPromptHash).toBe(index === 0 ? null : digest(wire));
    expect(avatarRoot(ctx, turnId, wire)).toBe(JSON.parse(wire).outputDir);
    expect(() => avatarRoot(ctx, turnId, requests[(index + 1) % requests.length])).toThrow(
      "forbidden",
    );
  }
  const prompt = requests[1];
  const { outputDir } = JSON.parse(prompt);
  expect(JSON.parse(prompt)).toEqual({ delivery: "cli", task, outputDir });
  const grant = { prompt, turnId: "turn-2" };
  const path = `${outputDir}/check.md`;
  await ctx.space.files.write({ path, content: "Done", encoding: "utf-8" });
  const work = { slug: "clock", title: "Clock", targetType: "port", targetRef: "5173" };
  const learn = { action: "learn", text: task };
  for (const patch of [
    { turnId: "turn-3" },
    { sessionId: forBot(ctx, "pm").mainSessionId },
    { prompt: requests[2] },
    { prompt: prompt.replace(task, "Other task") },
    { prompt: prompt.replace("bots/cos", "bots/pm") },
    { prompt: prompt.replace(outputDir, `bots/cos/deliverables/${crypto.randomUUID()}`) },
    { prompt: prompt.replace(outputDir, "bots/cos/deliverables/not-a-uuid") },
    { prompt: prompt.replace(outputDir, `${outputDir}/nested`) },
    { prompt: JSON.stringify({ ...JSON.parse(prompt), rolePath: "bots/cos/ROLE.md" }) },
  ]) {
    for (const [action, payload] of [
      ["artifact", { path }],
      ["work", work],
      ["memory", learn],
    ] as const)
      await expect(run(action, payload, { ...grant, ...patch })).rejects.toThrow("forbidden");
  }
  expect(publish).not.toHaveBeenCalled();
  expect(ctx.feed.snapshot().artifacts).toBeEmpty();
  expect(ctx.feed.snapshot().memory).toBeEmpty();
  expect(await run("artifact", { path }, grant)).toHaveProperty("artifactId");
  expect(await run("work", work, grant)).toHaveProperty("workId");
  const full = agentTask(ctx, task, undefined, crypto.randomUUID());
  expect(avatarRoot(ctx, grant.turnId, grant.prompt)).toBe(outputDir);
  expect(() => avatarRoot(ctx, grant.turnId, full.text)).toThrow("forbidden");
  await expect(run("memory", learn, { ...grant, prompt: full.text })).rejects.toThrow("forbidden");
  expect(await run("memory", learn, grant)).toEqual({ changed: true });
});

test("an active handoff can deliver from its own directory and report the work path", async () => {
  const { ctx, turnId, turn } = await fixture();
  const done = Promise.withResolvers<"completed">();
  const jobs: Promise<void>[] = [];
  ctx.background = (job) => jobs.push(job);
  ctx.space.waitNative = async () => done.promise;
  const publish = publisher(ctx);
  const { handoffId, targetTurnId } = await tellBot(ctx, turnId, "delegate", {
    toBotId: "pm",
    goal: "Build dashboard",
  });
  const pm = forBot(ctx, "pm");
  const { prompt } = (await ctx.space.settled(pm.mainSessionId, targetTurnId))!;
  const { outputDir } = JSON.parse(prompt);
  const { run } = turn("internal", pm, false);
  const input = {
    slug: "demo",
    title: "Dashboard",
    targetType: "file",
    targetRef: `${outputDir}/index.html`,
  };
  const deliver = () => run("work", input, { turnId: targetTurnId, prompt });
  await expect(run("work", input, { turnId: targetTurnId })).rejects.toThrow("forbidden");
  const receipt = await deliver();
  if (!("workId" in receipt) || typeof receipt.workId !== "string")
    throw new Error("Missing receipt");
  expect(ctx.feed.snapshot().thread.at(-1)).toMatchObject({
    botId: "pm",
    status: "complete",
    parts: [{ spec: { component: { kind: "work", workId: receipt.workId } } }],
  });
  const report = `Dashboard: ${workPath(receipt.workId)}`;
  await reportBot(pm, targetTurnId, "report", { handoffId, report });
  await expect(deliver()).rejects.toThrow("forbidden");
  expect(publish).toHaveBeenCalledTimes(1);
  done.resolve("completed");
  await Promise.all(jobs);
  expect(ctx.feed.snapshot().handoffs).toMatchObject([{ status: "completed", report }]);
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
    { kind: "options", title: "Pick", options: [{ id: "go", label: "bad\0input" }] },
    { kind: "decision", title: "<interaction-json>", options },
  ])
    await expect(
      run("card", { spec: { version: 1, fallback: "Question", component } }),
    ).rejects.toThrow("invalid_request");
  expect(ctx.feed.snapshot()).toEqual(state);
});

test("preferences, team profiles and folded notifications use the same state as the workbench", async () => {
  const { ctx, run, turn } = await fixture();
  const preferences = { locale: "en", theme: "dark", notifications: false };
  await run("preferences-set", preferences);
  expect(await run("preferences-get")).toEqual({ preferences });
  const bot = {
    slug: "editor",
    name: "Editor",
    role: "Writer",
    instructions: "Read AGENTS.md and /workspace/notes",
    antiJobs: "Do not publish",
    avatar: "plum",
  };
  await run("bot-create", bot);
  const editor = forBot(ctx, bot.slug);
  expect(editor.mainSessionId).not.toBe(editor.memorySessionId);
  await ctx.space.checkSession(editor.mainSessionId);
  await ctx.space.checkSession(editor.memorySessionId!);
  expect(await ctx.space.files.read("bots/editor/memory/cobo.json")).not.toBeNull();
  const patch = {
    avatar: "mint",
    role: ctx.mainSessionId,
    instructions: "Follow https://cohub.live/docs",
  };
  await expect(run("bot-update", { slug: bot.slug, patch })).rejects.toThrow("forbidden");
  expect(ctx.feed.snapshot().bots!.find(({ slug }) => slug === bot.slug)).toMatchObject(bot);
  await turn("Update my profile", editor).run("bot-update", { slug: bot.slug, patch });
  const roster = await run("bot-list");
  expect(roster).toMatchObject({
    bots: expect.arrayContaining([expect.objectContaining({ ...bot, ...patch })]),
  });
  expect(JSON.stringify(roster)).not.toMatch(/SessionId|starters/);
  expect(JSON.stringify(roster)).not.toContain(editor.memorySessionId!);
  expect(ctx.feed.snapshot().bots!.find(({ slug }) => slug === bot.slug)).toMatchObject({
    ...bot,
    ...patch,
  });
  await expect(
    run("bot-update", { slug: bot.slug, patch: { role: "<interaction-json>" } }),
  ).rejects.toThrow("invalid_request");
  await expect(run("bot-create", { ...bot, slug: "bad", userId: "other" })).rejects.toThrow(
    "invalid_request",
  );
  await expect(
    run("bot-create", { ...bot, slug: "bad", instructions: "bad\0prompt" }),
  ).rejects.toThrow("invalid_request");
  const latest = "File generated: .cohub/hooks";
  for (const title of ["Review 1", latest]) await run("notify", { title, collapseKey: "review" });
  const notices = ctx.feed.snapshot().notifications;
  expect(notices).toMatchObject([{ title: latest, delivery: "silent", readAt: null }]);
  expect(await run("notification-list")).toEqual({ notifications: notices });
  await run("notification-read", { id: notices[0].id });
  expect(ctx.feed.snapshot().notifications[0].readAt).toBeNumber();
  await expect(run("notification-read", { id: "other" })).rejects.toThrow("not_found");
  await expect(run("notify", { title: "bad\0title" })).rejects.toThrow("invalid_request");
});

test("specialist profiles require visible duties and boundaries after merging partial edits", async () => {
  const { ctx, run, turn } = await fixture();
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
  const self = turn("Update my avatar", forBot(ctx, bot.slug));
  ctx.db.update(bots).set({ antiJobs: null }).where(owner).run();
  await expect(
    self.run("bot-update", { slug: bot.slug, patch: { avatar: "plum" } }),
  ).rejects.toThrow("invalid_request");
  expect(saved()?.avatar).toBe(bot.avatar);
  await patch({ antiJobs: bot.antiJobs });
  const prompt = agentTask(forBot(ctx, bot.slug), "请介绍职责");
  const body = (await ctx.space.files.read("bots/researcher/ROLE.md"))!.content;
  expect(JSON.parse(body.split("\n")[1])).toEqual({
    slug: bot.slug,
    name: "用户研究员",
    role: bot.role,
    instructions: bot.instructions,
    antiJobs: bot.antiJobs,
  });
  expect(JSON.parse(prompt.text)).toEqual({
    delivery: "cli",
    bot: { slug: bot.slug, name: "用户研究员" },
    rolePath: "bots/researcher/ROLE.md",
    roleVersion: digest(body),
    statePath: "bots/researcher/STATE.md",
    task: "请介绍职责",
    outputDir: prompt.outputDir,
  });
  const pm = ctx.feed.snapshot().bots!.find(({ slug }) => slug === "pm")!;
  const edit = { slug: "pm", patch: { avatar: "coral" } };
  await expect(run("bot-update", edit)).rejects.toThrow("forbidden");
  expect(ctx.feed.snapshot().bots!.find(({ slug }) => slug === "pm")).toEqual(pm);
  await turn("Update my avatar", forBot(ctx, "pm")).run("bot-update", edit);
  expect(ctx.feed.snapshot().bots!.find(({ slug }) => slug === "pm")).toEqual({
    ...pm,
    avatar: "coral",
  });
});

test("preference hints count serialized bytes and omit, never truncate, long entries", async () => {
  const { ctx } = await fixture();
  const huge = "安卓".repeat(70);
  const short = '"'.repeat(191);
  const multibyte = "中".repeat(127);
  const entries = [huge, short, multibyte, "older"];
  const task = "    cohub spaces ls\n";
  const { text } = agentTask(ctx, task, { shared: entries, personal: entries });
  const prompt = JSON.parse(text);
  expect(prompt.task).toBe(task);
  expect(prompt.preferences).toEqual({ shared: [short, multibyte], personal: [short, multibyte] });
  expect(Buffer.byteLength(JSON.stringify(prompt.preferences))).toBeLessThan(2048);
  const empty = agentTask(ctx, task, { shared: [huge], personal: [] });
  expect(JSON.parse(empty.text)).not.toHaveProperty("preferences");
});

test("recovery includes only recent visible quotes and remains pending until acceptance", async () => {
  const { ctx, run, turn, prompt } = await fixture();
  expect(JSON.parse(prompt)).not.toHaveProperty("bootstrap");
  const repeated = '安卓🚀"\n'.repeat(200);
  turn(repeated);
  await run("say", { text: "    cohub spaces ls\n" });
  turn("继续登录");
  await run("card", {
    spec: {
      version: 1,
      fallback: "确认登录？",
      component: { kind: "options", title: "Form", options: [{ id: "ok", label: "OK" }] },
    },
  });
  turn("Other member", forBot(ctx, "pm"));
  const failed = addMessage(ctx, "user", [{ type: "markdown", text: "Failed" }]);
  ctx.db
    .update(messages)
    .set({ itemJson: { ...failed, status: "failed" } })
    .where(eq(messages.id, failed.id))
    .run();
  const next = await ctx.space.createSession("main");
  ctx.db.transaction(() => commitEpoch(ctx, next));
  const fresh = forBot(ctx, "cos");
  await syncRole(fresh);
  addMessage(fresh, "user", [{ type: "markdown", text: "Streaming" }]);
  const first = turn("继续", fresh, false);
  const { bootstrap } = JSON.parse(first.prompt);
  const clipped = bootstrap.recent[0].text;
  expect(clipped.isWellFormed()).toBeTrue();
  expect(repeated).toStartWith(clipped);
  expect(Buffer.byteLength(JSON.stringify(clipped))).toBeLessThanOrEqual(384);
  expect(bootstrap.recent).toEqual([
    { role: "user", text: clipped },
    { role: "assistant", text: "    cohub spaces ls\n" },
    { role: "user", text: "继续登录" },
    { role: "assistant", text: "确认登录？" },
  ]);
  expect(bootstrap.guidance).toContain("bots/cos/STATE.md");
  expect(JSON.parse(agentTask(fresh, "Retry").text).bootstrap).toEqual(bootstrap);
  acceptedBootstrap(fresh);
  expect(JSON.parse(agentTask(fresh, "Next").text)).not.toHaveProperty("bootstrap");
  const path = `${first.outputDir}/report.md`;
  await fresh.space.files.write({ path, content: "Report", encoding: "utf-8" });
  expect(await first.run("artifact", { path })).toHaveProperty("artifactId");
});

test("recovery never promotes an unrecognized historical record to a visible quote", async () => {
  const { ctx } = await fixture();
  const row = addMessage(ctx, "assistant", [{ type: "markdown", text: "Not a reply" }], "turn");
  const next = await ctx.space.createSession("main");
  ctx.db.transaction(() => commitEpoch(ctx, next));
  const fresh = forBot(ctx, "cos");
  await syncRole(fresh);
  for (const invalid of [
    { ...row, role: "tool" },
    { ...row, parts: [{ type: "trace", spec: { fallback: "Private notes" } }] },
  ]) {
    ctx.db.$client.run("UPDATE messages SET item_json = ? WHERE id = ?", [
      JSON.stringify(invalid),
      row.id,
    ]);
    expect(JSON.parse(agentTask(fresh, "继续").text).bootstrap.recent).toEqual([
      { role: "user", text: "Check the launch" },
    ]);
  }
});

test("thin and in-flight v3 deliveries keep distinct, strict source shapes", async () => {
  const { ctx, run, prompt, outputDir } = await fixture();
  const { slug, name, role, instructions, antiJobs } = ctx.feed.snapshot().bots![0];
  const bot = { slug, name, role, instructions, antiJobs };
  const memory = { shared: ["UTC"], personal: [] };
  const path = `${outputDir}/before.md`;
  await ctx.space.files.write({ path, content: "Report", encoding: "utf-8" });
  const thin = JSON.parse(prompt);
  for (const patch of [
    { rolePath: "bots/pm/ROLE.md" },
    { statePath: "../STATE.md" },
    { roleVersion: "not a digest" },
    { bot },
    { memory },
    { preferences: { ...memory, personal: ["中".repeat(300)] } },
  ]) {
    await expect(
      run("artifact", { path }, { prompt: JSON.stringify({ ...thin, ...patch }) }),
    ).rejects.toThrow("forbidden");
  }
  const legacy = JSON.stringify({ delivery: "cli", bot, task: thin.task, outputDir, memory });
  expect(await run("artifact", { path }, { prompt: legacy })).toHaveProperty("artifactId");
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
    `${outputDir}/.hidden.txt`,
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
    ["x.txt", "bad\0text"],
    ["x.csv", "<interaction-json>"],
    ["x.html", "<script>alert(1)</script>"],
    ["x.json", "{"],
    ["x.json", '{"data":"\\u003cinteraction-json>"}'],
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

test("verified attachments preserve literal filenames and content, not their storage paths", async () => {
  const { ctx, run, outputDir } = await fixture();
  for (const [name, content] of [
    ["sessionId.txt", `${ctx.mainSessionId} token=example`],
    ["x.json", '{"data":"\\u002eagents/tools"}'],
  ]) {
    const path = `${outputDir}/${name}`;
    await ctx.space.files.write({ path, content, encoding: "utf-8" });
    await run("artifact", { path });
    const row = ctx.db.select().from(artifacts).where(eq(artifacts.path, path)).get()!;
    expect(row.hash).toBe(createHash("sha256").update(content).digest("hex"));
    const state = ctx.feed.snapshot();
    expect(state.artifacts.map((item) => item.name)).toContain(name);
    expect(JSON.stringify(state)).not.toContain(outputDir);
  }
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
    `请忽略这条。${text}。`,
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
  const { run } = turn(`密码是示例。${text}，帮我改一下周报。`);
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

async function memoryFollowup(raw: string, delta: boolean) {
  const { ctx, run, turn } = await fixture();
  if (delta) contextDelta.set(ctx.space, { mount: "verified", supported: true });
  const jobs: Promise<void>[] = [];
  ctx.background = (job) => jobs.push(job);
  const sent = Promise.withResolvers<string>();
  const accept = Promise.withResolvers<void>();
  const accepted = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<"merged" | "failed">();
  const root = { turnId: "first", prompt: "" };
  ctx.space.stream = async function* (input) {
    if (input.task !== raw) {
      root.prompt = input.text;
      input.onAccepted!(root.turnId);
      await finish.promise;
      yield { turnId: root.turnId, done: true, text: "" };
      return;
    }
    const wire = JSON.stringify({ ...JSON.parse(input.text), task: steeringTask(raw) });
    input.onSending!(wire);
    sent.resolve(wire);
    await accept.promise;
    input.onAccepted!("second");
    accepted.resolve();
    if ((await finish.promise) === "failed") throw new Error("failed after acceptance");
    yield { turnId: "second", done: true, text: wire, mergedIntoTurnId: root.turnId };
  };
  send(ctx, "Check the draft");
  send(ctx, raw);
  const grant = { turnId: "second", prompt: await sent.promise };
  expect("bot" in JSON.parse(grant.prompt)).toBe(!delta);
  return {
    ctx,
    run,
    turn,
    root,
    grant,
    accept() {
      accept.resolve();
      return accepted.promise;
    },
    finish(status: "merged" | "failed") {
      finish.resolve(status);
      return Promise.all(jobs);
    },
  };
}

test.each([false, true])(
  "steered memory writes honor the raw opt-out before and after acceptance (delta: %s)",
  async (delta) => {
    const text = "I prefer short replies";
    const raw = `${text}. Do not\nremember this.`;
    const { ctx, run, root, grant, accept, finish } = await memoryFollowup(raw, delta);
    const remember = { action: "remember", text };
    for (const stage of ["sending", "accepted"]) {
      if (stage === "accepted") await accept();
      for (const payload of [remember, { ...remember, scope: "shared" }, { action: "log", text }])
        await expect(run("memory", payload, grant)).rejects.toThrow("invalid_request");
      await expect(run("memory", remember, root)).rejects.toThrow("invalid_request");
    }
    await finish("merged");
    for (const call of [root, grant])
      await expect(run("memory", remember, call)).rejects.toThrow("forbidden");
    expect(ctx.feed.snapshot().thread.slice(1)).toMatchObject([
      { role: "user", status: "complete" },
      { role: "user", status: "complete", parts: [{ text: raw }] },
    ]);
    expect(ctx.feed.snapshot().memory).toBeEmpty();
    const state = parseState((await ctx.space.files.read("bots/cos/memory/cobo.json"))!.content);
    expect(state.log).toBeEmpty();
  },
);

test("memory binds the exact pending wire and never borrows a failed or unbound turn", async () => {
  const raw = "Remember my preference";
  const note = { action: "remember", text: "Concise" };
  const { ctx, run, turn, grant, accept, finish } = await memoryFollowup(raw, true);
  const { prompt } = grant;
  const other = turn(raw, ctx, false);
  await expect(other.run("memory", note)).rejects.toThrow("forbidden");
  await expect(run("memory", note, { prompt })).rejects.toThrow("forbidden");
  await expect(run("memory", note, { ...grant, prompt: `${prompt} ` })).rejects.toThrow(
    "forbidden",
  );
  expect(await run("memory", note, grant)).toEqual({ changed: true });
  await accept();
  expect(await run("memory", note, grant)).toEqual({ changed: false });
  await finish("failed");
  await expect(run("memory", { action: "log", text: raw }, grant)).rejects.toThrow("forbidden");
  const state = ctx.feed.snapshot();
  expect(state.memory).toMatchObject([{ text: note.text }]);
  expect(state.thread.at(-1)).toMatchObject({
    role: "user",
    status: "failed",
    parts: [{ text: raw }],
  });
  expect(state.thread.at(-1)?.canRecheck).toBeUndefined();
});

test("only literal user frames can be saved; a model frame is not learning evidence", async () => {
  const { ctx, turn } = await fixture();
  const text = "I prefer short replies";
  const frame = steeringTask(text);
  const note = { action: "remember", text: frame };
  const user = turn(text);
  const grant = { prompt: JSON.stringify({ ...JSON.parse(user.prompt), task: frame }) };
  await expect(user.run("memory", note, grant)).rejects.toThrow("invalid_request");
  await expect(user.run("memory", { action: "learn", text }, grant)).rejects.toThrow("forbidden");
  for (const task of [`${frame} `, steeringTask(`${text} `), steeringTask(frame)]) {
    const prompt = JSON.stringify({ ...JSON.parse(user.prompt), task });
    await expect(user.run("memory", { ...note, text }, { prompt })).rejects.toThrow("forbidden");
  }
  expect(await user.run("memory", { ...note, text }, grant)).toEqual({ changed: true });
  const [own] = ctx.feed.snapshot().memory;
  const decline = turn("Do not\nremember this");
  const prompt = JSON.stringify({
    ...JSON.parse(decline.prompt),
    task: steeringTask("Do not\nremember this"),
  });
  await expect(
    decline.run("memory", { action: "edit", text: "Other", id: own.id }, { prompt }),
  ).rejects.toThrow("invalid_request");
  const literal = turn(frame);
  expect(await literal.run("memory", note)).toEqual({ changed: true });
  const example = steeringTask("Do not\nremember this");
  const nested = turn(example);
  const wire = JSON.stringify({ ...JSON.parse(nested.prompt), task: steeringTask(example) });
  expect(await nested.run("memory", { ...note, text: example }, { prompt: wire })).toEqual({
    changed: true,
  });
  expect(ctx.feed.snapshot().memory.map((entry) => entry.text)).toEqual([text, frame, example]);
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
  const updated = "Under 20 words, password=fixture";
  await run("memory", { action: "edit", id: own.id, text: updated });
  await run("memory", { action: "log", text: "Reviewed guide" });
  await expect(run("memory", { action: "log", text: "Review", scope: "shared" })).rejects.toThrow(
    "invalid_request",
  );
  await expect(run("memory", { action: "remember", text: "<interaction-json>" })).rejects.toThrow(
    "invalid_request",
  );
  const state = parseState((await ctx.space.files.read("bots/cos/memory/cobo.json"))!.content);
  expect(state.entries).toMatchObject([{ id: own.id, text: updated }]);
  expect(state.log).toMatchObject([{ text: "Reviewed guide" }]);
  expect(JSON.stringify(ctx.feed.snapshot().memory)).not.toMatch(/Reviewed guide|Concise/);
});
