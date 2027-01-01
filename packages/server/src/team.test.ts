import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkbenchSnapshot } from "@cobo/protocol";
import { createCohubClient } from "@neta-art/cohub";
import { eq } from "drizzle-orm";
import { parse } from "yaml";
import { createCoboClient } from "../../sdk/src";
import { findUser, registerUser } from "./auth/users";
import { SdkCohubAdapter } from "./cohub";
import { assistants, bots, handoffs, messages } from "./db";
import { notify } from "./feed";
import { createApiRuntime } from "./index";
import { SETUP_VERSION } from "./provision";
import { memoryPath, updateSpaceText } from "./space-fs";
import { botForSession, forBot, refreshTeamMemory } from "./team";
import { registerDecision, send } from "./thread";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
const origin = "http://127.0.0.1:5173";
const specialist = {
  slug: "writer",
  name: "Writer",
  role: "Editor",
  instructions: "Use plain English.",
  antiJobs: "Never publish.",
  avatar: "mint",
} as const;
const choice = { kind: "decision", title: "Ship?", options: [{ id: "yes", label: "Go" }] } as const;
const bot = (state: WorkbenchSnapshot, slug: string) =>
  state.bots!.find((bot) => bot.slug === slug)!;

async function fixture(path = ":memory:") {
  const api = createApiRuntime({
    COBO_AUTH_MODE: "dev",
    COBO_ORIGIN: origin,
    COBO_DB_PATH: path,
    NODE_ENV: "test",
  });
  cleanups.push(api.close);
  const login = await api.app.request("/api/auth/login");
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const request = async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    return api.app.request(url, { ...init, headers });
  };
  const invalid = async (path: string, data: unknown, method = "POST") => {
    const response = await request(`/api/${path}`, {
      method,
      body: JSON.stringify(data),
      headers: { "content-type": "application/json" },
    });
    expect(response.status).toBe(400);
  };
  const client = createCoboClient({ fetch: request });
  const initial = await client.workbench();
  const principal = await api.service.auth.readPrincipal(
    new Request(origin, { headers: { cookie } }),
  );
  const ctx = await api.service.run(principal!, (ctx) => ctx);
  return { client, ctx, initial, invalid, service: api.service, db: ctx.db, pm: forBot(ctx, "pm") };
}

test("profile edits and locale updates refresh only managed sections, even after a concurrent file edit", async () => {
  const { ctx, initial, client, pm, invalid } = await fixture();
  expect(initial.bots).toMatchObject([
    { slug: "cos", isPrimary: true, status: "done" },
    { slug: "pm", isPrimary: false, status: "done" },
  ]);
  expect(
    new Set([ctx.mainSessionId, ctx.memorySessionId, pm.mainSessionId, pm.memorySessionId]).size,
  ).toBe(4);
  if (!pm.memorySessionId) throw new Error("Missing PM memory session");
  expect(botForSession(ctx, pm.memorySessionId).botId).toBe("pm");
  expect(botForSession(pm, ctx.mainSessionId).botId).toBe("cos");
  expect(() => botForSession(ctx, "unknown")).toThrow("forbidden");
  await invalid("bots", { ...specialist, mainSessionId: ctx.mainSessionId });
  await invalid("bots/pm", { slug: "cos" }, "PATCH");
  await invalid("bots/pm", { role: "<interaction-json>" }, "PATCH");
  await invalid("messages", { text: "Hi", sessionId: pm.mainSessionId });
  await expect(client.sendMessage({ text: "Hi", botId: "nobody" })).rejects.toMatchObject({
    code: "not_found",
  });
  const state = await client.createBot(specialist);
  expect(bot(state, "writer")).toMatchObject({ ...specialist, isPrimary: false, starters: [] });
  await expect(client.createBot(specialist)).rejects.toMatchObject({ code: "conflict" });
  const { files } = ctx.space;
  const path = "bots/pm/AGENTS.md";
  const write = files.write;
  let race = true;
  files.write = async (input) => {
    if (race && input.path === path) {
      race = false;
      await write({
        ...input,
        content: (await files.read(path))!.content + "My custom section.\n",
      });
    }
    return write(input);
  };
  await client.updateBot("pm", { instructions: "Use numbered acceptance criteria." });
  const en = await client.updatePreferences({ locale: "en" });
  expect(bot(en, "pm")).toMatchObject({
    role: "Product & Project Manager",
    instructions: "Use numbered acceptance criteria.",
  });
  expect(bot(en, "cos").role).toBe("Chief of Staff");
  const managed = await files.read(path);
  expect(managed?.content).toContain("My custom section.");
  expect(managed?.content).toContain("Use numbered acceptance criteria.");
  expect(managed?.content).not.toContain("产品与项目经理");
  expect((await files.read("bots/writer/AGENTS.md"))?.content).toContain(specialist.antiJobs);
  await client.workbench();
  expect(await files.read(path)).toEqual(managed);
  expect(JSON.stringify(en)).not.toMatch(/fake-offline|AGENTS\.md|\.cohub|\/mods\//);
  const explicit = await client.updateBot("pm", { role: pm.memorySessionId });
  expect(bot(explicit, "pm").role).toBe(pm.memorySessionId);
  expect(bot(explicit, "pm")).not.toHaveProperty("memorySessionId");
});

test("upgrading an existing team rechecks enabled file hooks and resumes a partially created specialist", async () => {
  const { ctx, client, db } = await fixture();
  const { id } = (
    await client.createLoop({
      title: "Review",
      trigger: { kind: "change", source: "deliverables" },
    })
  ).loops[0];
  const path = `.cohub/hooks/trigger-${id}.yml`;
  await updateSpaceText(ctx.space.files, path, () => "legacy");
  db.update(assistants).set({ setupVersion: 3 }).run();
  db.update(bots)
    .set({ mainSessionId: null, memorySessionId: null })
    .where(eq(bots.slug, "pm"))
    .run();
  const create = ctx.space.createSession;
  ctx.space.createSession = async (role) => {
    if (role === "memory") throw new Error("interrupted");
    return create(role);
  };
  await expect(client.workbench()).rejects.toMatchObject({ code: "unavailable" });
  const partial = db.select().from(bots).where(eq(bots.slug, "pm")).get()!;
  expect(partial).toMatchObject({ mainSessionId: expect.any(String), memorySessionId: null });
  expect(db.select().from(assistants).get()?.spaceState).toBe("provisioning");
  ctx.space.createSession = create;
  await client.workbench();
  expect(forBot(ctx, "pm").mainSessionId).toBe(partial.mainSessionId!);
  expect(db.select().from(assistants).get()).toMatchObject({
    setupVersion: SETUP_VERSION,
    spaceState: "ready",
    mainSessionId: ctx.mainSessionId,
    memorySessionId: ctx.memorySessionId,
  });
  expect(parse((await ctx.space.files.read(path))!.content).on.paths).toEqual([
    "deliverables/**",
    "bots/cos/deliverables/**",
  ]);
});

test("same memory key in three scopes stays independent; failed refresh publishes no partial state", async () => {
  const { ctx, client } = await fixture();
  const { files } = ctx.space;
  for (const scope of [undefined, "cos", "pm"]) {
    await updateSpaceText(files, memoryPath(scope), () =>
      JSON.stringify([{ id: "same", updatedAt: 1, text: scope ?? "shared" }]),
    );
  }
  const first = await client.workbench();
  expect(first.memory).toEqual([
    { id: "same", updatedAt: 1, text: "shared" },
    { id: "same", botId: "cos", updatedAt: 1, text: "cos" },
    { id: "same", botId: "pm", updatedAt: 1, text: "pm" },
  ]);
  const edited = await client.editMemory("same", { text: "Roadmap" }, "pm");
  expect(edited.memory.map((m) => m.text)).toEqual(["shared", "cos", "Roadmap"]);
  expect((await files.read(memoryPath("pm")))?.content).not.toContain("botId");
  await client.forgetMemory("same", "cos");
  await expect(client.forgetMemory("same", "cos")).rejects.toMatchObject({ code: "not_found" });
  await expect(client.addMemory({ text: "no" }, "nobody")).rejects.toMatchObject({
    code: "not_found",
  });
  const next = await client.addMemory({ text: "Next milestone" }, "pm");
  expect(next.memory.map((m) => m.botId)).toEqual([undefined, "pm", "pm"]);
  await updateSpaceText(files, memoryPath(), () => "[]");
  await updateSpaceText(files, memoryPath("pm"), () => "not valid");
  await expect(refreshTeamMemory(ctx)).rejects.toThrow("unavailable");
  expect(ctx.feed.snapshot()).toEqual(next);
  await updateSpaceText(files, memoryPath("pm"), () =>
    JSON.stringify([{ id: "other", text: "bots/pm/goals/inbox.md", updatedAt: 3 }]),
  );
  await refreshTeamMemory(ctx);
  expect(ctx.feed.snapshot().memory).toEqual([
    { id: "other", text: "bots/pm/goals/inbox.md", botId: "pm", updatedAt: 3 },
  ]);
});

test("row ownership wins over stale JSON, identical blocks in different chats, and attempted user or bot overrides", async () => {
  const { ctx, pm, db, service, client, invalid } = await fixture();
  for (const owner of [ctx, pm])
    registerDecision(owner, "shared-turn", "b1", { ...choice, options: [...choice.options] });
  const row = db.select().from(messages).where(eq(messages.botId, "pm")).get()!;
  db.update(messages)
    .set({ itemJson: { ...row.itemJson, botId: "cos" } })
    .where(eq(messages.id, row.id))
    .run();
  const initial = await client.workbench();
  expect(initial.thread.map((item) => item.botId)).toEqual(["cos", "pm"]);
  expect(bot(initial, "pm")).toMatchObject({ status: "waiting", pendingCount: 1 });
  const action = {
    type: "decision.resolve",
    messageId: row.id,
    blockId: "b1",
    optionId: "yes",
  } as const;
  await invalid("interactions", { ...action, botId: "cos" });
  expect(() => send(ctx, action)).toThrow("not_found");
  const seen: string[] = [];
  ctx.space.stream = async function* ({ sessionId }) {
    seen.push(sessionId);
    yield { text: "ok", turnId: "choice-turn", done: true };
  };
  const selected = await client.interact(action);
  expect(seen).toEqual([pm.mainSessionId]);
  expect(selected.thread.slice(-2).map((item) => item.botId)).toEqual(["pm", "pm"]);
  expect(bot(selected, "pm").pendingCount).toBe(0);
  expect(bot(selected, "cos").pendingCount).toBe(1);
  const other = {
    displayName: "Other",
    cohubUserId: "other",
    logtoSub: "other",
    email: null,
    avatarUrl: null,
  };
  registerUser(db, other);
  service.auth.readPrincipal = async () => ({ ...findUser(db, other)!, accessToken: "offline" });
  const isolated = await client.workbench();
  expect(isolated.thread).toBeEmpty();
  expect(() => forBot({ ...ctx, userId: isolated.viewer.id }, "pm")).toThrow();
  await expect(
    client.interact({ ...action, messageId: initial.thread[0].id }),
  ).rejects.toMatchObject({ code: "not_found" });
  await client.updateBot("pm", { role: "Different" });
  expect(bot(ctx.feed.snapshot(), "pm").role).not.toBe("Different");
});

test("handoffs are public summaries and notification collapse is per specialist", async () => {
  const { ctx, client, db } = await fixture();
  const { userId } = ctx;
  for (const botId of ["cos", "pm"])
    notify(db, {
      botId,
      userId,
      title: botId,
      eventId: "one",
      collapseKey: "trip",
      delivery: "silent",
    });
  notify(db, {
    botId: "pm",
    userId,
    title: "new",
    eventId: "two",
    collapseKey: "trip",
    delivery: "silent",
  });
  db.insert(handoffs)
    .values({
      userId,
      id: "task",
      fromBotId: "cos",
      toBotId: "pm",
      goal: "Scope",
      deliveryKey: "internal-key",
      sourceTurnId: "internal-turn",
    })
    .run();
  const state = await client.workbench();
  expect(state.bots?.map((bot) => bot.status)).toEqual(["working", "working"]);
  expect(state.notifications.slice(0, 2)).toMatchObject([
    { botId: "pm", title: "new" },
    { botId: "cos", title: "cos" },
  ]);
  expect(state.handoffs).toMatchObject([{ id: "task", goal: "Scope", status: "running" }]);
  expect(JSON.stringify(state)).not.toMatch(/internal-(key|turn)|deliveryKey|sourceTurnId/);
  db.update(handoffs).set({ status: "failed" }).run();
  expect((await client.workbench()).bots?.map((bot) => bot.status)).toEqual(["error", "error"]);
});

test("independent streams replay explicit text verbatim without adding routing metadata", async () => {
  const { client, ctx, pm, initial } = await fixture();
  const example = `pm-reply ${pm.memorySessionId} bots/pm/AGENTS.md /mods/cobo/bin/cobo bot tell private-goal`;
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  ctx.space.stream = async function* ({ sessionId }) {
    if (sessionId === pm.mainSessionId) {
      yield { turnId: "pm-reply", text: "PM working. ", done: false };
      started.resolve();
      await gate.promise;
      yield { turnId: "pm-reply", text: "PM finished.", done: true };
      return;
    }
    let text = "Ready. ";
    for (const chunk of example) {
      text += chunk;
      yield { turnId: "cos-reply", text, done: false };
    }
    yield { turnId: "cos-reply", text, done: true };
  };
  try {
    const sent = await client.sendMessage({ botId: "pm", text: "plan" });
    expect(bot(sent, "pm").status).toBe("thinking");
    await started.promise;
    const parallel = await client.sendMessage({ text: "check" });
    expect(parallel.bots?.map((bot) => bot.status)).toEqual(["thinking", "working"]);
    const states = [];
    for await (const state of client.watch(initial, AbortSignal.timeout(2500))) {
      states.push(state);
      if (state.thread.length === 4 && state.thread[3].status === "complete") break;
    }
    expect(JSON.stringify(states)).not.toMatch(
      /cos-reply|cohubTurnId|cohubSessionId|memorySessionId/,
    );
    for (const { thread } of states) {
      const part = thread[3]?.parts[0];
      if (part?.type === "markdown") expect(`Ready. ${example}`).toStartWith(part.text);
    }
    expect(states.at(-1)?.thread[3].parts).toEqual([
      { type: "markdown", text: `Ready. ${example}` },
    ]);
    expect(states.at(-1)?.bots?.map((bot) => bot.status)).toEqual(["done", "working"]);
    expect(states.at(-1)).toEqual(await client.workbench());
  } finally {
    gate.resolve();
  }
});

test("SDK sends a scoped private runtime preamble; the canonical turn yields only the original user text", async () => {
  const { pm, ctx } = await fixture();
  const user = 'Use the phrase "costs".\nOne paragraph.';
  const session = { id: pm.mainSessionId, spaceId: pm.space.id };
  const turn = {
    id: "turn-42",
    sessionId: session.id,
    status: "completed",
    executionKind: "agent",
    assistantText: "Done",
  };
  let prompt = "";
  let accepted = session;
  const upstream = createCohubClient({
    baseUrl: "https://offline.invalid",
    getAccessToken: () => "offline",
    fetch: (async (url: string, init: RequestInit) => {
      if (init.method === "POST") {
        const body = JSON.parse(String(init.body));
        expect(body.sessionId).toBe(pm.mainSessionId);
        prompt = body.content[0].text;
        return Response.json({ mode: "immediate", session: accepted, turn });
      }
      if (url.includes("/turns/"))
        return Response.json({ session, turn: { ...turn, userText: prompt } });
      return Response.json({ id: session.spaceId, userUuid: "owner" });
    }) as typeof fetch,
  });
  try {
    const space = await new SdkCohubAdapter("owner", upstream).getSpace(session.spaceId);
    const jobs: Promise<void>[] = [];
    send({ ...pm, space, offline: false, background: (job) => jobs.push(job) }, user);
    await Promise.all(jobs);
    expect(prompt).toContain("bots/pm/AGENTS.md");
    expect(prompt).toContain("bot tell");
    expect((await space.settled(session.id, turn.id))?.prompt).toBe(user);
    const state = ctx.feed.snapshot();
    expect(state.thread).toMatchObject([
      { botId: "pm", parts: [{ text: user }] },
      { botId: "pm", status: "complete" },
    ]);
    expect(JSON.stringify(state)).not.toMatch(/cobo-runtime|cobo-user|AGENTS\.md|bot tell/);
    accepted = { ...session, id: ctx.mainSessionId };
    send({ ...pm, space, offline: false, background: (job) => jobs.push(job) }, "another message");
    await Promise.all(jobs);
    expect(ctx.feed.snapshot().thread.at(-1)).toMatchObject({
      botId: "pm",
      status: "failed",
      parts: [],
    });
  } finally {
    upstream.dispose();
  }
});

test("offline SQLite restart preserves sessions, decisions and schedules without inventing lost files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cobo-reopen-"));
  cleanups.push(async () => {
    rmSync(dir, { recursive: true });
  });
  const path = join(dir, "state.sqlite");
  const first = await fixture(path);
  await first.client.createBot(specialist);
  const writer = forBot(first.ctx, "writer");
  registerDecision(writer, "proposal", "b1", { ...choice, options: [...choice.options] });
  await first.client.addMemory({ text: "Ephemeral" }, "writer");
  await first.client.createLoop({
    title: "Morning",
    trigger: { kind: "schedule", cron: "0 8 * * *", timezone: "UTC" },
  });
  await cleanups.pop()!();
  const { ctx, initial, client } = await fixture(path);
  expect(initial.memory).toBeEmpty();
  expect(initial.decisions).toMatchObject([{ botId: "writer", status: "pending" }]);
  expect(forBot(ctx, "writer").mainSessionId).toBe(writer.mainSessionId);
  expect(ctx.memorySessionId).toBe(first.ctx.memorySessionId);
  expect(
    (await client.updateLoop(initial.loops[0].id, { enabled: false })).loops[0].enabled,
  ).toBeFalse();
  const state = await client.interact({
    type: "decision.resolve",
    messageId: initial.thread[0].id,
    blockId: "b1",
    optionId: "yes",
  });
  expect(state.thread.at(-1)?.botId).toBe("writer");
});
