import { afterEach, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { initializeAgentMemory } from "./agent-memory";
import * as memory from "./agent-pass";
import { noteAgentAction, waitForUserAcceptance } from "./agent-submissions";
import { openArtifact } from "./artifacts";
import { submitMain } from "./cli/native";
import { FakeCohubAdapter, type Prompt } from "./cohub";
import { contextDelta } from "./cohub/agent";
import { MainSessionFault } from "./cohub/session-fault";
import {
  assistants,
  bots,
  decisions,
  hookDeliveries,
  messages,
  openDatabase,
  userPreferences,
  users,
} from "./db";
import { deliveryId } from "./delivery";
import { commitEpoch, needsBootstrap } from "./epoch-store";
import { Feed } from "./feed";
import { recheckFile } from "./recheck";
import type { Workspace } from "./service";
import { agentTask, forBot, syncRole } from "./team";
import { addAgentCard, addMessage, isAcceptingPrompt, send } from "./thread";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

async function fixture() {
  const db = openDatabase(":memory:");
  const userId = "alice";
  const origin = "https://cobo.invalid";
  const feed = new Feed(db, userId, "agent");
  const pass = spyOn(memory, "afterAgentTurn");
  cleanups.push(() => {
    pass.mockRestore();
    feed.close();
    db.$client.close();
  });
  db.insert(users)
    .values({ id: userId, logtoSub: userId, cohubUserId: userId, displayName: "Alice" })
    .run();
  db.insert(userPreferences).values({ userId }).run();
  const space = await new FakeCohubAdapter(userId).createSpace({ origin, modSpaceId: "mod" });
  const memoryRequests: Prompt[] = [];
  space.memoryPass = async (input) => {
    memoryRequests.push(input);
    return '{"ops":[]}';
  };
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
  const jobs: Promise<void>[] = [];
  const ctx: Workspace = {
    db,
    userId,
    space,
    feed,
    origin,
    botId: "cos",
    mainSessionId,
    memorySessionId,
    offline: false,
    memoryIdleMs: 0,
    signal: new AbortController().signal,
    background: (job) => jobs.push(job),
    webhookKeys() {
      throw new Error("unexpected webhook");
    },
  };
  await initializeAgentMemory(ctx);
  const rows = () =>
    db
      .select()
      .from(messages)
      .all()
      .filter(({ itemJson }) => itemJson.role === "user");
  return { ctx, feed, space, jobs, pass, rows, memoryRequests };
}

async function rotate(ctx: Workspace) {
  const next = await ctx.space.createSession("main");
  ctx.db.transaction(() => commitEpoch(ctx, next));
  return forBot(ctx, ctx.botId);
}

test("retired cards keep their exact origin, but only the current Bot receives the choices", async () => {
  const { ctx, feed, space, jobs, rows } = await fixture();
  const options = [
    { id: "yes", label: "Yes" },
    { id: "no", label: "No" },
  ];
  const decision = {
    version: 1,
    fallback: "Ship?",
    component: { kind: "decision", title: "Ship?", options },
  } as const;
  addAgentCard(ctx, "turn", "choose", decision);
  addAgentCard(ctx, "turn", "option", {
    ...decision,
    component: { kind: "options", title: "Continue?", options },
  });
  addAgentCard(ctx, "turn", "brief", {
    ...decision,
    component: {
      kind: "brief",
      title: "Daily",
      time: "09:00",
      parameters: [{ id: "news", label: "News", optionId: "yes", options }],
    },
  });
  const [first, option, brief] = feed.snapshot().thread;
  const current = await rotate(await rotate(ctx));
  addAgentCard(current, "turn", "choose", decision);
  const original = {
    type: "decision.resolve",
    messageId: first.id,
    blockId: "choose",
    optionId: "yes",
  } as const;
  expect(() => send(forBot(current, "pm"), original)).toThrow("not_found");
  expect(() => send(ctx, original)).toThrow("forbidden");
  const requests: Prompt[] = [];
  space.stream = async function* (input) {
    const turnId = `fresh-${requests.push(input)}`;
    input.onAccepted!(turnId);
    yield { turnId, done: true, text: "" };
  };
  send(current, original);
  expect(() => send(current, original)).toThrow("conflict");
  send(current, { type: "option.send", messageId: option.id, blockId: "option", optionId: "yes" });
  send(current, {
    type: "brief.confirm",
    messageId: brief.id,
    blockId: "brief",
    time: "09:45",
    parameters: [{ id: "news", optionId: "yes" }],
  });
  await Promise.all(jobs);
  expect(requests.map((p) => p.task)).toEqual(["Yes", "Yes", "Daily: 09:45\nNews: Yes"]);
  expect(requests.every((p) => p.sessionId === current.mainSessionId)).toBeTrue();
  expect(rows().every((row) => row.cohubSessionId === current.mainSessionId)).toBeTrue();
  expect(ctx.db.select().from(decisions).all()).toMatchObject([
    { cohubSessionId: ctx.mainSessionId, status: "resolved" },
    { cohubSessionId: ctx.mainSessionId, status: "resolved" },
    { cohubSessionId: current.mainSessionId, status: "pending" },
  ]);
  ctx.db
    .update(messages)
    .set({ cohubSessionId: ctx.memorySessionId })
    .where(eq(messages.id, option.id))
    .run();
  expect(() =>
    send(current, {
      type: "option.send",
      messageId: option.id,
      blockId: "option",
      optionId: "yes",
    }),
  ).toThrow("not_found");
});

test("recheck reads the original turn once; its attachment opens after another reset", async () => {
  const { ctx, space } = await fixture();
  const turn = "legacy-turn";
  addMessage(ctx, "user", [{ type: "markdown", text: "Create a note" }], turn);
  const reply = addMessage(ctx, "assistant", [], turn);
  ctx.db
    .update(messages)
    .set({ itemJson: { ...reply, status: "failed" } })
    .where(eq(messages.id, reply.id))
    .run();
  const path = `bots/cos/deliverables/${crypto.randomUUID()}/plan.md`;
  await space.files.write({ path, content: "Original plan", encoding: "utf-8" });
  const origins: string[][] = [];
  space.recheckFile = async (id, { sessionId }) => {
    origins.push([sessionId, id]);
    return path;
  };
  const current = await rotate(ctx);
  const result = await recheckFile(current, reply.id);
  const next = await rotate(current);
  expect(await recheckFile(next, reply.id)).toEqual(result);
  expect(origins).toEqual([[ctx.mainSessionId, turn]]);
  const [{ id }] = result.artifacts;
  const request = new Request(
    `${ctx.origin}/api/artifacts/${id}?messageId=${reply.id}&blockId=file-${id}`,
  );
  expect(await (await openArtifact(next, id, request)).text()).toBe("Original plan");
});

test("a queued follow-up carries bootstrap only if its predecessor was not accepted", async () => {
  const { ctx, space, jobs } = await fixture();
  const current = await rotate(ctx);
  contextDelta.set(space, { mount: "verified", supported: true });
  await syncRole(current);
  const release = Promise.withResolvers<void>();
  const requests: Prompt[] = [];
  space.stream = async function* (input) {
    const index = requests.push(input);
    if (index === 1) {
      await release.promise;
      throw new Error("not accepted");
    }
    const turnId = `accepted-${index}`;
    input.onAccepted!(turnId);
    yield { turnId, done: true, text: "" };
  };
  for (const task of ["1", "2", "3"]) send(current, task);
  expect(needsBootstrap(current)).toBeTrue();
  const waiting = waitForUserAcceptance(current);
  expect(waiting).toBeDefined();
  release.resolve();
  await waiting;
  expect(needsBootstrap(current)).toBeFalse();
  await Promise.all(jobs);
  expect(requests.map(({ text }) => !!JSON.parse(text).bootstrap)).toEqual([true, true, false]);
  expect(requests.map(({ text }) => !!JSON.parse(text).bot)).toEqual([true, true, false]);
});

test("only committed acceptances seed an epoch; busy requests require the same verified mount", async () => {
  const { ctx, space, jobs } = await fixture();
  await syncRole(ctx);
  contextDelta.set(space, { mount: "verified", supported: true });
  const requests: Prompt[] = [];
  space.stream = async function* (input) {
    const turnId = `turn-${requests.push(input)}`;
    if (input.task === "lost") throw new Error("unknown acceptance");
    if (input.task === "conflict") {
      ctx.db
        .update(messages)
        .set({ cohubTurnId: "raced" })
        .where(eq(messages.id, input.clientMessageId!))
        .run();
    }
    input.onAccepted!(turnId);
    yield { turnId, done: true, text: "" };
  };
  for (const task of ["preview", "preview again"])
    expect(JSON.parse(agentTask(ctx, task).text)).toHaveProperty("bot");
  const ask = async (text: string, owner = ctx) => {
    send(owner, text);
    await Promise.all(jobs);
    return JSON.parse(requests.at(-1)!.text);
  };
  expect(await ask("conflict")).toHaveProperty("bot");
  expect(await ask("retry")).toHaveProperty("bot");
  contextDelta.set(space, { mount: "verified" });
  expect(await ask("busy")).not.toHaveProperty("bot");
  contextDelta.set(space, { mount: "replaced" });
  expect(await ask("unverified")).toHaveProperty("bot");
  contextDelta.set(space, { mount: "replaced", supported: true });
  expect(await ask("new proof")).toHaveProperty("bot");
  expect(await ask("next")).not.toHaveProperty("bot");
  const primary = eq(bots.slug, "cos");
  ctx.db.update(bots).set({ name: "Renamed" }).where(primary).run();
  expect((await ask("lost")).bot.name).toBe("Renamed");
  ctx.db.update(bots).set({ name: null }).where(primary).run();
  expect(await ask("restored")).toHaveProperty("bot");
  expect(await ask("again")).not.toHaveProperty("bot");
  const next = await rotate(ctx);
  expect(await ask("fresh", next)).toHaveProperty("bootstrap");
  expect(await ask("warm", next)).not.toHaveProperty("bot");
});

test("internal retries keep a stable full assignment and fence late user acceptance", async () => {
  const { ctx, space, jobs } = await fixture();
  await syncRole(ctx);
  contextDelta.set(space, { mount: "verified", supported: true });
  const pending = Promise.withResolvers<void>();
  const requests: Prompt[] = [];
  space.stream = async function* (input) {
    const turnId = `turn-${requests.push(input)}`;
    if (input.task === "late") await pending.promise;
    input.onAccepted!(turnId);
    yield { turnId, done: true, text: "" };
  };
  const assignments: Prompt[] = [];
  space.submit = async (input) => {
    assignments.push(input);
    return "internal";
  };
  space.waitNative = async () => "completed";
  send(ctx, "first");
  await Promise.all(jobs);
  send(ctx, "late");
  const id = crypto.randomUUID();
  for (let i = 0; i < 2; i++) await submitMain(ctx, "[cobo-report] review", "stable", id);
  expect(assignments[0]).toEqual(assignments[1]);
  expect(assignments[0].clientMessageId).toBe("stable");
  expect(JSON.parse(assignments[0].text)).toMatchObject({
    bot: { slug: "cos" },
    outputDir: `bots/cos/deliverables/${id}`,
  });
  pending.resolve();
  send(ctx, "after");
  send(ctx, "last");
  await Promise.all(jobs);
  expect(requests.map(({ text }) => !!JSON.parse(text).bot)).toEqual([true, false, true, false]);
});

async function recoveryFixture() {
  const base = await fixture();
  const { ctx, space } = base;
  const created: string[] = [];
  const unlocked = Promise.withResolvers<void>();
  let locked = false;
  ctx.modSpaceId = "mod";
  ctx.exclusive = async (work) => {
    if (locked) throw new Error("nested acquisition");
    locked = true;
    try {
      return await work();
    } finally {
      locked = false;
      unlocked.resolve();
    }
  };
  space.createMain = async () => {
    if (!locked) throw new Error("rotation outside lock");
    const id = await space.createSession("main");
    created.push(id);
    return id;
  };
  space.prepareAgent = async (id) => space.checkSession(id);
  return { ...base, created, unlocked: unlocked.promise };
}

test.each(["missing", "archived"] as const)(
  "a safe %s recovers the same user item once and releases the lock before completion",
  async (reason) => {
    const { ctx, feed, jobs, space, rows, pass, created, unlocked } = await recoveryFixture();
    const requests: Prompt[] = [];
    space.stream = async function* (input) {
      if (requests.push(input) === 1) throw new MainSessionFault(reason, true);
      await unlocked;
      input.onAccepted!("new-turn");
      yield { turnId: "new-turn", text: "private trace", done: true };
    };
    const text = "安卓那个继续";
    const [initial] = send(ctx, text).thread;
    await Promise.all(jobs);
    expect(created).toHaveLength(1);
    expect(requests).toMatchObject([
      { task: text, sessionId: ctx.mainSessionId, clientMessageId: initial.id },
      { task: text, sessionId: created[0], clientMessageId: initial.id },
    ]);
    expect(JSON.parse(requests[1].text).bootstrap.recent).toEqual([]);
    expect(isAcceptingPrompt(ctx, requests[0].text)).toBeFalse();
    expect(rows()).toMatchObject([
      { id: initial.id, cohubSessionId: created[0], cohubTurnId: "new-turn" },
    ]);
    expect(feed.snapshot().thread).toEqual([{ ...initial, status: "complete" }]);
    expect(pass).toHaveBeenCalledTimes(1);
    expect(pass.mock.calls[0].slice(1, 3)).toEqual(["new-turn", text]);
    expect(needsBootstrap(forBot(ctx, ctx.botId))).toBeFalse();
  },
);

test.each(["ambiguous", "cli", "receipt", "partial"])(
  "terminal overflow with %s preserves the old turn and arms continuation without replay",
  async (effect) => {
    const { ctx, space, rows, jobs, created, pass } = await recoveryFixture();
    const turnId = "old-turn";
    const action = { source: "turn", sessionId: ctx.mainSessionId, turnId } as const;
    const requests: Prompt[] = [];
    space.stream = async function* (input) {
      requests.push(input);
      if (input.task === "继续") {
        input.onAccepted!("new-turn");
        yield { turnId: "new-turn", done: true, text: "" };
        return;
      }
      input.onAccepted!(turnId);
      if (effect === "cli") noteAgentAction(ctx, action);
      if (effect === "receipt") {
        const deliveryKey = `turn-settled:${deliveryId("turn-settled", [ctx.botId, turnId])}`;
        ctx.db
          .insert(hookDeliveries)
          .values({ userId: ctx.userId, cohubSpaceId: space.id, deliveryKey })
          .run();
      }
      if (effect === "partial") yield { turnId, done: false, text: "private partial" };
      throw new MainSessionFault("overflow", effect !== "ambiguous");
    };
    send(ctx, "Ship");
    await Promise.all(jobs);
    expect(requests).toHaveLength(1);
    expect(created).toHaveLength(1);
    expect(needsBootstrap(forBot(ctx, ctx.botId))).toBeTrue();
    expect(rows()).toMatchObject([
      { cohubSessionId: ctx.mainSessionId, cohubTurnId: turnId, itemJson: { status: "failed" } },
    ]);
    expect(pass).not.toHaveBeenCalled();
    const [original] = rows();
    send(forBot(ctx, ctx.botId), "继续");
    await Promise.all(jobs);
    expect(requests[1]).toMatchObject({ sessionId: created[0], task: "继续" });
    expect(JSON.parse(requests[1].text).bootstrap.recent).toEqual([]);
    expect(rows()[0]).toEqual(original);
    expect(rows()[1].itemJson.status).toBe("complete");
  },
);

test.each(["cli", "delivery"])("an early %s prevents pre-accept replay", async (effect) => {
  const { ctx, jobs, space, created, rows } = await recoveryFixture();
  const requests: Prompt[] = [];
  space.stream = (input) => {
    requests.push(input);
    if (effect === "cli")
      noteAgentAction(ctx, { source: "turn", sessionId: ctx.mainSessionId, turnId: "early" });
    else addMessage(ctx, "assistant", [{ type: "markdown", text: "Delivered" }], "early");
    throw new MainSessionFault("missing", true);
  };
  send(ctx, "Ship");
  await Promise.all(jobs);
  expect(created).toHaveLength(1);
  expect(requests).toHaveLength(1);
  expect(rows()[0].itemJson.status).toBe("failed");
});

test("a second fault stops; a later request can still use the replacement", async () => {
  const { ctx, space, rows, jobs, created } = await recoveryFixture();
  const requests: Prompt[] = [];
  space.stream = async function* (input) {
    requests.push(input);
    if (input.task === "first") throw new MainSessionFault("missing", true);
    input.onAccepted!("ok");
    yield { turnId: "ok", done: true, text: "" };
  };
  send(ctx, "first");
  await Promise.all(jobs);
  expect(created).toHaveLength(1);
  expect(requests).toHaveLength(2);
  const current = forBot(ctx, ctx.botId);
  expect(needsBootstrap(current)).toBeTrue();
  send(current, "second");
  await Promise.all(jobs);
  expect(requests).toHaveLength(3);
  expect(rows().map(({ itemJson }) => itemJson.status)).toEqual(["failed", "complete"]);
});

test.each(["abort", "transient", "race", "overlap"])("no recovery after %s", async (scenario) => {
  const { ctx, space, rows, jobs, created } = await recoveryFixture();
  const controller = new AbortController();
  ctx.signal = controller.signal;
  const release = Promise.withResolvers<void>();
  if (scenario === "race") {
    const lock = ctx.exclusive!;
    ctx.exclusive = (work) => {
      const [{ id, itemJson }] = rows();
      ctx.db
        .update(messages)
        .set({ itemJson: { ...itemJson, status: "complete" } })
        .where(eq(messages.id, id))
        .run();
      return lock(work);
    };
  }
  space.stream = async function* (input) {
    if (input.task === "later") {
      input.onAccepted!("later");
      await release.promise;
      yield { turnId: "later", text: "", done: true };
      return;
    }
    if (scenario === "abort") controller.abort();
    if (scenario === "transient") throw new Error("session not found");
    throw new MainSessionFault("missing", true);
  };
  send(ctx, "first");
  if (scenario === "overlap") send(ctx, "later");
  await jobs[0];
  release.resolve();
  await Promise.all(jobs);
  expect(created).toBeEmpty();
  expect(rows()[0].itemJson.status).toBe(scenario === "race" ? "complete" : "failed");
  if (scenario === "overlap") expect(rows()[1].itemJson.status).toBe("complete");
});

test.each([0, 2])(
  "ordered submissions, immediate snapshots and one memory pass when observer %i settles first",
  async (first) => {
    const { ctx, feed, space, jobs, pass, rows } = await fixture();
    const accept = Promise.withResolvers<void>();
    const submitted = Promise.withResolvers<void>();
    const tasks = [
      '支持一下 cohub APP，"cohub spaces ls"\nCohub Session: https://cohub.live/docs',
      `Use /workspace/.agents/AGENTS.md and cobo say; Bearer example; ${ctx.mainSessionId} ${crypto.randomUUID()}`,
      "Choose Friday",
    ];
    const finish = tasks.map(() => Promise.withResolvers<void>());
    const requests: Prompt[] = [];
    space.stream = async function* (input) {
      const index = requests.push(input) - 1;
      if (!index) await accept.promise;
      const turnId = `native-${index}`;
      input.onAccepted!(turnId);
      if (index === 2) submitted.resolve();
      await finish[index].promise;
      yield {
        turnId,
        text: "private reasoning",
        done: true,
        mergedIntoTurnId: index ? "native-0" : undefined,
      };
    };
    addAgentCard(ctx, "earlier", "date", {
      version: 1,
      fallback: "Date?",
      component: { kind: "decision", title: "Date?", options: [{ id: "friday", label: tasks[2] }] },
    });
    const initial = feed.publish();
    const action = {
      type: "decision.resolve",
      messageId: initial.thread[0].id,
      blockId: "date",
      optionId: "friday",
    } as const;
    send(ctx, tasks[0]);
    send(ctx, tasks[1]);
    const third = send(ctx, action);
    expect(() => send(ctx, action)).toThrow("conflict");
    expect(() => send(forBot(ctx, "pm"), action)).toThrow("not_found");
    expect(third.decisions[0].status).toBe("resolved");
    expect(third.thread.slice(1)).toMatchObject(
      tasks.map((text) => ({
        status: "streaming",
        parts: [{ text }],
      })),
    );
    expect(requests).toHaveLength(1);
    expect(rows().map((row) => row.cohubTurnId)).toEqual([null, null, null]);
    accept.resolve();
    await submitted.promise;
    expect(requests).toMatchObject(
      tasks.map((task, index) => ({
        task,
        liveFollowup: true,
        privateNotes: true,
        clientMessageId: third.thread[index + 1].id,
      })),
    );
    expect(rows().map((row) => row.cohubTurnId)).toEqual(["native-0", "native-1", "native-2"]);
    const isUserTurn = requests[2].isUserTurn!;
    expect(isUserTurn("native-0")).toBeTrue();
    expect(isUserTurn("earlier")).toBeFalse();
    expect(isUserTurn("internal-loop")).toBeFalse();
    const events = feed
      .subscribe(
        new Request(ctx.origin, { headers: { "last-event-id": String(initial.cursor) } }),
        () => true,
      )
      .body!.getReader();
    const next = async () => new TextDecoder().decode((await events.read()).value);
    await next();
    for (const count of [1, 2, 3]) {
      const event = await next();
      expect(event).not.toMatch(/private reasoning|cohubSessionId|cohubTurnId|outputDir/);
      expect(JSON.parse(event.split("data: ")[1]).snapshot.thread).toEqual(
        third.thread.slice(0, count + 1),
      );
    }
    finish[first].resolve();
    const interim = JSON.parse((await next()).split("data: ")[1]).snapshot;
    expect(interim.thread[first + 1].status).toBe("complete");
    expect(pass).not.toHaveBeenCalled();
    finish.forEach((gate) => gate.resolve());
    await Promise.all(jobs);
    expect(rows().map((row) => row.cohubTurnId)).toEqual(Array(3).fill("native-0"));
    expect(isUserTurn("native-0")).toBeFalse();
    expect(pass).toHaveBeenCalledTimes(1);
    expect(pass.mock.calls[0].slice(1, 3)).toEqual(["native-0", tasks]);
    expect(new Feed(ctx.db, ctx.userId, "agent").snapshot().thread).toEqual(
      third.thread.map((item) => ({ ...item, status: "complete" })),
    );
    expect(rows().map(({ itemJson }) => itemJson.parts)).toEqual(
      tasks.map((text) => [{ type: "markdown", text }]),
    );
    expect(JSON.stringify(rows())).not.toContain("private reasoning");
    await events.cancel();
  },
);

test("invalid user protocol fails before storage, publication or native submission", async () => {
  const { ctx, feed, jobs, rows } = await fixture();
  const initial = feed.snapshot();
  for (const text of [
    "hello\0world",
    "\ud800",
    "<Interaction-JSON>{}</interaction-json>",
    "</interaction-json>",
  ])
    expect(() => send(ctx, text)).toThrow("invalid_request");
  expect(rows()).toBeEmpty();
  expect(jobs).toBeEmpty();
  expect(feed.snapshot()).toEqual(initial);
});

test("two verified continuations can settle before the final prompt is accepted", async () => {
  const { ctx, space, jobs, pass, rows, memoryRequests } = await fixture();
  const acceptLast = Promise.withResolvers<void>();
  const upstream = Promise.withResolvers<void>();
  const tasks = ["I prefer coffee", "Our team uses English", "I like short answers"];
  const sent: string[] = [];
  space.stream = async function* (input) {
    const index = sent.push(input.task!) - 1;
    if (index === 2) {
      upstream.resolve();
      await acceptLast.promise;
    }
    const turnId = `T${index}`;
    input.onAccepted!(turnId);
    await upstream.promise;
    yield { turnId, done: true, text: "", mergedIntoTurnId: index === 2 ? undefined : "T2" };
  };
  for (const task of tasks) send(ctx, task);
  await upstream.promise;
  await Promise.race([jobs[0], jobs[1]]);
  expect(rows().map((row) => row.cohubTurnId)).toEqual(["T2", "T2", null]);
  expect(pass).not.toHaveBeenCalled();
  acceptLast.resolve();
  await Promise.all(jobs);
  expect(sent).toEqual(tasks);
  expect(rows().map((row) => [row.cohubTurnId, row.itemJson.status])).toEqual(
    Array(3).fill(["T2", "complete"]),
  );
  expect(pass).toHaveBeenCalledTimes(1);
  expect(memoryRequests).toHaveLength(1);
  expect(memoryRequests[0].sessionId).toBe(ctx.memorySessionId!);
  expect(JSON.parse(memoryRequests[0].text.split("\n").at(-1)!)).toEqual({ user: tasks });
});

test("a rejected submission releases its session; other bots and independent turns proceed", async () => {
  const { ctx, space, jobs, rows, pass } = await fixture();
  const release = Promise.withResolvers<void>();
  const requests: string[] = [];
  space.stream = async function* (input) {
    const task = input.task!;
    requests.push(task);
    if (task === "first") {
      await release.promise;
      throw new Error("refused");
    }
    const turnId = `native-${task}`;
    input.onAccepted!(turnId);
    yield { turnId, done: true, text: "" };
  };
  send(ctx, "first");
  send(ctx, "second");
  send(ctx, "third");
  send(forBot(ctx, "pm"), "parallel");
  await jobs[3];
  expect(requests).toEqual(["first", "parallel"]);
  release.resolve();
  await Promise.all(jobs);
  expect(requests).toEqual(["first", "parallel", "second", "third"]);
  expect(rows().map((row) => row.itemJson.status)).toEqual([
    "failed",
    "complete",
    "complete",
    "complete",
  ]);
  expect(pass.mock.calls.map((call) => call.slice(1, 3))).toEqual([
    ["native-parallel", "parallel"],
    ["native-second", "second"],
    ["native-third", "third"],
  ]);
});

test("merge proof cannot adopt a historical user, foreign delivery, or the accepted id itself", async () => {
  const { ctx, space, jobs, pass, rows } = await fixture();
  addMessage(ctx, "user", [{ type: "markdown", text: "previous" }], "previous");
  addMessage(forBot(ctx, "pm"), "assistant", [{ type: "markdown", text: "PM" }], "foreign");
  for (const target of ["previous", "foreign", "self"]) {
    space.stream = async function* (input) {
      const turnId = target === "self" ? target : `new-${target}`;
      input.onAccepted!(turnId);
      yield { turnId, done: true, text: "", mergedIntoTurnId: target };
    };
    send(ctx, "Update");
    await Promise.all(jobs);
    expect(rows().at(-1)?.itemJson.status).toBe("failed");
  }
  expect(pass).not.toHaveBeenCalled();
});
