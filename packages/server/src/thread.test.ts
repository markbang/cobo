import { afterEach, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { initializeAgentMemory } from "./agent-memory";
import * as memory from "./agent-pass";
import { FakeCohubAdapter, type Prompt } from "./cohub";
import { assistants, bots, messages, openDatabase, userPreferences, users } from "./db";
import { Feed } from "./feed";
import type { Workspace } from "./service";
import { forBot } from "./team";
import { addAgentCard, addMessage, send } from "./thread";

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
