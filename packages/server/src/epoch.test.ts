import { afterEach, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { WorkbenchSnapshot } from "@cobo/protocol";
import { HttpError } from "@neta-art/cohub";
import { findUser, registerUser } from "./auth/users";
import { collaborationCommand, workerOwner } from "./cli/collaboration";
import { workbenchCommand } from "./cli/workbench";
import { FakeCohubAdapter, SdkCohubAdapter } from "./cohub";
import { MainSessionFault } from "./cohub/session-fault";
import { assistants, handoffBindings, handoffs, loops, messages, workers } from "./db";
import { prepareMain, rotateMain } from "./epoch";
import { needsBootstrap } from "./epoch-store";
import { fail } from "./errors";
import { createApiRuntime } from "./index";
import { legacyAgentLoopPrompt, loopPrompt } from "./loops";
import type { Workspace } from "./service";
import { botForSession, forBot } from "./team";
import { addMessage } from "./thread";

const origin = "https://cobo.invalid";
const reset = "/api/bots/cos/reset-context";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture() {
  const { app, service, close } = createApiRuntime({
    NODE_ENV: "test",
    COBO_INTEGRATION: "agent",
    COBO_ORIGIN: origin,
    COBO_DB_PATH: ":memory:",
    COBO_PLATFORM_MOD_SPACE_ID: "mod",
    COHUB_SPACE_ID: "host",
    COHUB_BASE_URL: "http://127.0.0.1:1",
    LOGTO_APP_ID: "fixture",
    LOGTO_APP_SECRET: randomBytes(32).toString("hex"),
    LOGTO_COOKIE_SECRET: randomBytes(32).toString("hex"),
  });
  const { db } = service;
  const profile = {
    logtoSub: "alice",
    cohubUserId: "alice",
    displayName: "Alice",
    avatarUrl: null,
    email: null,
  };
  registerUser(db, profile);
  const owner = { ...findUser(db, profile)!, accessToken: "fixture" };
  const auth = spyOn(service.auth, "readPrincipal").mockResolvedValue(owner);
  const space = await new FakeCohubAdapter("alice").createSpace({ origin, modSpaceId: "mod" });
  const upstream = spyOn(SdkCohubAdapter.prototype, "getSpace").mockResolvedValue(space);
  cleanups.push(async () => {
    upstream.mockRestore();
    await close();
  });
  db.insert(assistants)
    .values({
      userId: owner.userId,
      cohubSpaceId: space.id,
      mainSessionId: await space.createSession("main"),
      setupVersion: -1,
      spaceState: "ready",
    })
    .run();
  const ctx = await service.run(owner, (ctx) => ctx);
  const created: string[] = [];
  space.createMain = async () => {
    const id = await space.createSession("main");
    created.push(id);
    return id;
  };
  space.prepareAgent = async () => {};
  const post = (path: string, payload: object = {}, headers: Record<string, string> = {}) =>
    app.request(path, {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/json",
        "x-cobo-allow-agent": owner.userId,
        ...headers,
      },
      body: JSON.stringify(payload),
    });
  return { app, ctx, db, space, created, post, auth };
}

test.each(["saved", "retried", "dropped"])(
  "role repair (%s) cannot publish a speculative memory snapshot",
  async (result) => {
    const { ctx, space } = await fixture();
    const path = "memory/cobo.json";
    const before = (await space.files.read(path))!;
    const write = space.files.write.bind(space.files);
    const update = (text: string) =>
      write({
        path,
        content: JSON.stringify({
          ...JSON.parse(before.content),
          entries: [{ id: "shared", text, updatedAt: 1 }],
        }),
        encoding: "utf-8",
      });
    await update("Before repair");
    spyOn(space.files, "write").mockImplementation(async (input) => {
      expect(input.path).toBe("bots/cos/ROLE.md");
      if (result === "dropped") return;
      await write(input);
      await update("After repair");
      if (result === "retried") throw new HttpError("Version conflict", 409, null);
    });
    if (result === "dropped") {
      await expect(prepareMain(ctx, true)).rejects.toThrow("unavailable");
      expect(ctx.feed.memoryEntries).toBeEmpty();
    } else {
      await prepareMain(ctx, true);
      expect(ctx.feed.memoryEntries).toMatchObject([{ text: "After repair" }]);
    }
  },
);

test("reset requires the same signed-in owner, explicit agent consent and an empty object", async () => {
  const { created, post, auth } = await fixture();
  const denied: Record<string, string>[] = [
    { origin: "" },
    { origin: "https://other.invalid" },
    { "sec-fetch-site": "same-site" },
    { "x-cobo-allow-agent": "" },
    { "x-cobo-allow-agent": "other" },
  ];
  for (const headers of denied) expect((await post(reset, {}, headers)).status).toBe(403);
  auth.mockResolvedValueOnce(null);
  expect((await post(reset)).status).toBe(401);
  expect((await post(reset, { botId: "pm" })).status).toBe(400);
  expect((await post(`${reset}?extra=1`)).status).toBe(400);
  expect((await post("/api/bots/unknown/reset-context")).status).toBe(404);
  expect(created).toBeEmpty();
});

function startWorker({ db, userId, botId, space, mainSessionId }: Workspace) {
  db.insert(workers)
    .values({
      userId,
      botId,
      cohubSpaceId: space.id,
      ownerSessionId: mainSessionId,
      id: "task",
      spawnKey: "key",
      sessionId: "worker",
      turnId: "active",
      status: "running",
    })
    .run();
}

function startHandoff({ db, userId }: Workspace) {
  db.insert(handoffs)
    .values({
      id: "transfer",
      userId,
      fromBotId: "cos",
      toBotId: "pm",
      goal: "Review",
      deliveryKey: "key",
      sourceTurnId: "earlier",
      targetTurnId: "review",
    })
    .run();
}

test.each(["worker", "handoff"])(
  "a running %s keeps setup idle for both teammates",
  async (kind) => {
    const { ctx, space, created, post } = await fixture();
    if (kind === "worker") startWorker(forBot(ctx, "pm"));
    else startHandoff(ctx);
    const checked = spyOn(space, "prepareAgent");
    await prepareMain(ctx, false);
    expect((await post(reset)).status).toBe(200);
    expect((await post("/api/bots/pm/reset-context")).status).toBe(200);
    expect(created).toHaveLength(2);
    expect(checked.mock.calls.map(([id, , busy]) => [id, busy])).toEqual([
      [ctx.mainSessionId, true],
      [created[0], true],
      [created[1], true],
    ]);
  },
);

async function assignment(kind: "worker" | "handoff" | "legacy") {
  const runtime = await fixture();
  const { ctx, space, db } = runtime;
  const jobs: Promise<void>[] = [];
  const pending: PromiseWithResolvers<"completed" | "failed">[] = [];
  ctx.background = (job) => jobs.push(job);
  space.createWorker = () => space.createSession("main");
  space.waitNative = async () => {
    const result = Promise.withResolvers<"completed" | "failed">();
    pending.push(result);
    return result.promise;
  };
  const submit = spyOn(space, "submit");
  const source = {
    sessionId: ctx.mainSessionId,
    turnId: "source",
    deliveryKey: "assignment",
    prompt: "Review",
    source: "turn",
  } as const;
  await collaborationCommand(ctx, {
    ...source,
    ...(kind === "worker"
      ? { action: "spawn", payload: { task: "Review" } }
      : { action: "tell", payload: { toBotId: "pm", goal: "Review" } }),
  });
  if (kind === "legacy") db.delete(handoffBindings).run();
  const report = () => {
    if (kind === "worker") {
      const { sessionId, turnId } = db.select().from(workers).get()!;
      return collaborationCommand(forBot(ctx, workerOwner(ctx, sessionId, turnId!)), {
        ...source,
        sessionId,
        turnId: turnId!,
        action: "wake",
        payload: { report: "Done" },
      });
    }
    const pm = forBot(ctx, "pm");
    const { id, targetTurnId } = db.select().from(handoffs).get()!;
    return collaborationCommand(pm, {
      ...source,
      sessionId: pm.mainSessionId,
      turnId: targetTurnId!,
      action: "report",
      payload: { handoffId: id, report: "Done" },
    });
  };
  async function finish(index: number, result: "completed" | "failed" = "completed") {
    pending[index].resolve(result);
    await jobs[index];
  }
  return { ...runtime, source, report, finish, submit };
}

test.each(["worker", "handoff", "legacy"] as const)(
  "manual reset preserves the accepted %s report until the owner delivers",
  async (kind) => {
    const { ctx, db, created, post, source, report, finish, submit } = await assignment(kind);
    const { feed, mainSessionId } = ctx;
    expect(feed.snapshot().resetBlocked).toBeUndefined();
    const accepted = ctx.exclusive!(report);
    const resetting = post(reset);
    await accepted;
    await finish(0);
    const turnId =
      kind === "worker"
        ? db.select().from(workers).get()!.wakeTurnId!
        : db.select().from(handoffs).get()!.reportTurnId!;
    const response = await resetting;
    expect(response.status).toBe(409);
    expect(created).toBeEmpty();
    expect(feed.snapshot().resetBlocked).toEqual(["cos"]);
    expect((await post("/api/bots/pm/reset-context")).status).toBe(200);
    await workbenchCommand(botForSession(ctx, mainSessionId), {
      ...source,
      turnId,
      action: "say",
      payload: { text: "Reviewed" },
    });
    const before = feed.snapshot();
    expect(before.thread).toMatchObject([{ parts: [{ text: "Reviewed" }] }]);
    expect(before.resetBlocked).toEqual(["cos"]);
    await finish(1);
    expect(feed.snapshot().cursor).toBeGreaterThan(before.cursor);
    expect(feed.snapshot()).not.toHaveProperty("resetBlocked");
    expect((await post(reset)).status).toBe(200);
    expect(() => botForSession(ctx, mainSessionId)).toThrow("forbidden");
    expect(created).toHaveLength(2);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(feed.snapshot().thread).toEqual(before.thread);
  },
);

test("a lost wake receipt cannot cause a second acceptance across a manual reset", async () => {
  const { ctx, space, created, post, report, finish } = await assignment("worker");
  const send = space.submit;
  const accepted: string[] = [];
  space.submit = async (input) => {
    const id = await send(input);
    accepted.push(id);
    if (accepted.length === 1) throw new Error("lost receipt");
    return id;
  };
  await expect(report()).rejects.toThrow("lost receipt");
  const response = await post(reset);
  await report();
  expect(accepted).toEqual([accepted[0], accepted[0]]);
  expect(response.status).toBe(409);
  expect(created).toBeEmpty();
  await finish(0);
  await finish(1, "failed");
  expect(ctx.feed.snapshot()).not.toHaveProperty("resetBlocked");
  expect((await post(reset)).status).toBe(200);
});

test("failure without a wake receipt releases the report claim", async () => {
  const { ctx, space, post, report, finish } = await assignment("worker");
  space.submit = async () => {
    throw new Error("unavailable");
  };
  const before = ctx.feed.snapshot();
  await expect(report()).rejects.toThrow("unavailable");
  const blocked = ctx.feed.snapshot();
  expect(blocked.resetBlocked).toEqual(["cos"]);
  expect(blocked.cursor).toBeGreaterThan(before.cursor);
  await finish(0, "failed");
  expect(ctx.feed.snapshot().cursor).toBeGreaterThan(blocked.cursor);
  expect(ctx.feed.snapshot()).not.toHaveProperty("resetBlocked");
  expect((await post(reset)).status).toBe(200);
});

test.each(["received", "submitted"] as const)(
  "manual reset waits only for a live %s loop on this bot",
  async (status) => {
    const { app, ctx, db, created, post, space } = await fixture();
    space.waitWebhooks = async (names) => {
      expect(names).toEqual(["trigger-daily"]);
    };
    const runJson = {
      status,
      summary: null,
      turnId: status === "submitted" ? "live" : null,
      failures: status === "received" ? 2 : 0,
    };
    db.insert(loops)
      .values({
        id: "daily",
        userId: ctx.userId,
        botId: "pm",
        title: "Daily",
        hookName: "trigger-daily",
        triggerJson: { kind: "webhook" },
        lastTriggeredAt: Date.now(),
        runJson,
      })
      .run();
    const path = "/api/bots/pm/reset-context";
    expect((await post(path)).status).toBe(409);
    expect(created).toBeEmpty();
    expect((await post(reset)).status).toBe(200);
    expect(ctx.feed.snapshot().resetBlocked).toEqual(["pm"]);
    db.update(loops)
      .set({ lastTriggeredAt: Date.now() - 6 * 60_000 })
      .run();
    if (status === "submitted") {
      expect(ctx.feed.snapshot().resetBlocked).toEqual(["pm"]);
      db.update(loops)
        .set({ lastTriggeredAt: Date.now() - 31 * 60_000 })
        .run();
    }
    const before = db.select().from(loops).get();
    const refreshed = await app.request("/api/workbench");
    const snapshot = WorkbenchSnapshot.parse(await refreshed.json());
    expect(snapshot).not.toHaveProperty("resetBlocked");
    expect(snapshot.notifications).toBeEmpty();
    expect(snapshot.loops[0]).toMatchObject({ enabled: true, lastRun: { status } });
    expect(db.select().from(loops).get()).toEqual(before);
    expect((await post(path)).status).toBe(200);
    const after = ctx.feed.snapshot();
    expect(after.loops[0].lastRun?.status).toBe("failed");
    expect(after.loops[0].enabled).toBe(status === "submitted");
    expect(after.notifications).toHaveLength(status === "received" ? 1 : 0);
    expect(after).not.toHaveProperty("resetBlocked");
  },
);

test("manual reset rechecks report ownership at commit, but a hard failure still recovers", async () => {
  const { ctx, db, space, created, post } = await fixture();
  startWorker(ctx);
  space.prepareAgent = async () => {
    db.update(workers).set({ status: "reported", wakeTurnId: "accepted" }).run();
  };
  expect((await post(reset)).status).toBe(409);
  expect(forBot(ctx, "cos").mainSessionId).toBe(ctx.mainSessionId);
  space.prepareAgent = async (id) => {
    if (id === ctx.mainSessionId) throw new MainSessionFault("missing");
  };
  const current = await prepareMain(ctx, true);
  expect(created).toHaveLength(2);
  expect(current.mainSessionId).toBe(created[1]);
  expect(db.select().from(workers).get()?.ownerSessionId).toBe(ctx.mainSessionId);
});

test("reset bypasses the old target, retains the conversation and pins outstanding work", async () => {
  const { ctx, db, space, created, post } = await fixture();
  const { mainSessionId } = ctx;
  const pm = forBot(ctx, "pm");
  addMessage(ctx, "assistant", [{ type: "markdown", text: "原文" }], "earlier");
  addMessage(pm, "user", [{ type: "markdown", text: "In progress" }]);
  startWorker(ctx);
  startHandoff(ctx);
  const before = ctx.feed.snapshot();
  const rows = db.select().from(messages).all();
  const checked = spyOn(space, "prepareAgent");
  const prompt = spyOn(space, "stream");
  const response = await post(reset);
  expect(response.status).toBe(200);
  const raw = await response.json();
  const after = WorkbenchSnapshot.parse(raw);
  expect(after).toEqual({ ...before, cursor: after.cursor });
  expect(JSON.stringify(raw)).not.toContain(space.id);
  expect(prompt).not.toHaveBeenCalled();
  expect(created).toHaveLength(1);
  expect(checked.mock.calls).toEqual([[created[0], "mod", true]]);
  expect(db.select().from(messages).all()).toEqual(rows);
  expect(db.select().from(handoffBindings).get()).toMatchObject({
    fromSessionId: mainSessionId,
    toSessionId: pm.mainSessionId,
  });
  expect(db.select().from(workers).get()?.ownerSessionId).toBe(created[0]);
  expect(db.select().from(assistants).get()?.mainSessionId).toBe(created[0]);
  expect(forBot(ctx, "pm").mainSessionId).toBe(pm.mainSessionId);
  expect(needsBootstrap(forBot(ctx, "cos"))).toBeTrue();
  expect(await space.files.read("bots/cos/ROLE.md")).not.toBeNull();
  await expect(ctx.exclusive!(() => rotateMain(ctx))).rejects.toThrow("forbidden");
  expect(created).toHaveLength(1);
});

test.each(["missing", "archived"] as const)(
  "%s preflight submits once, on the verified replacement only",
  async (reason) => {
    const { ctx, db, space, created, post } = await fixture();
    const old = forBot(ctx, "pm");
    space.prepareAgent = async (id) => {
      if (id === old.mainSessionId) throw new MainSessionFault(reason);
      await space.checkSession(id);
    };
    const prompt = spyOn(space, "stream");
    const response = await post("/api/messages", { botId: "pm", text: "继续" });
    expect(response.status).toBe(200);
    expect(created).toHaveLength(1);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[0][0].sessionId).toBe(created[0]);
    expect(db.select().from(messages).get()?.cohubSessionId).toBe(created[0]);
    expect(forBot(ctx, "cos").mainSessionId).toBe(ctx.mainSessionId);
    expect(await space.files.read("bots/pm/ROLE.md")).not.toBeNull();
  },
);

test("other errors never rotate, and a bad replacement cannot cause recursive recovery", async () => {
  const { ctx, space, created } = await fixture();
  const errorMessage = "Context overflow recovery failed: compaction_no_effect";
  for (const error of [
    Object.assign(new Error(errorMessage), {
      status: "failed",
      errorMessage,
      summary: { finishReason: "failed", text: errorMessage },
    }),
    Object.assign(new Error("missing"), { reason: "missing" }),
    ...[403, 404, 409, 429, 503].map((status) => new HttpError("failed", status, null)),
  ]) {
    space.prepareAgent = async () => {
      throw error;
    };
    await expect(prepareMain(ctx, true)).rejects.toBe(error);
  }
  expect(created).toBeEmpty();
  space.prepareAgent = async () => {
    throw new MainSessionFault("archived");
  };
  await expect(prepareMain(ctx, true)).rejects.toBeInstanceOf(MainSessionFault);
  expect(created).toHaveLength(1);
  expect(forBot(ctx, "cos").mainSessionId).toBe(ctx.mainSessionId);
});

test("only the exact failed submission may rotate while streaming; recheck after preflight", async () => {
  const { ctx, space, created, post } = await fixture();
  const user = addMessage(ctx, "user", [{ type: "markdown", text: "go" }]);
  expect(ctx.feed.snapshot()).not.toHaveProperty("resetBlocked");
  expect((await post(reset)).status).toBe(409);
  await expect(rotateMain(ctx, "other")).rejects.toThrow("conflict");
  expect(created).toBeEmpty();
  space.prepareAgent = async () => {
    addMessage(ctx, "user", [{ type: "markdown", text: "follow-up" }]);
  };
  await expect(rotateMain(ctx, user.id)).rejects.toThrow("conflict");
  expect(created).toHaveLength(1);
  expect(forBot(ctx, "cos").mainSessionId).toBe(ctx.mainSessionId);
});

async function scheduled() {
  const runtime = await fixture();
  const { ctx, db, space } = runtime;
  const loop = { id: "daily", botId: ctx.botId, title: "Daily" };
  const spec = {
    sessionId: ctx.mainSessionId,
    text: loopPrompt(loop, true),
    cronExpression: "0 9 * * *",
    timezone: "UTC",
  };
  const job = await space.createCronJob(spec);
  db.insert(loops)
    .values({
      ...loop,
      userId: ctx.userId,
      triggerJson: { kind: "schedule", cron: spec.cronExpression, timezone: spec.timezone },
      scheduleCron: spec.cronExpression,
      timezone: spec.timezone,
      cohubCronJobId: job,
    })
    .run();
  space.checkScheduledTurns = async () => {};
  return { ...runtime, job, spec, legacy: legacyAgentLoopPrompt(loop) };
}

test("manual reset waits for this teammate's native tick, but not another bot or delegation", async () => {
  const { ctx, space, post, created, spec, legacy } = await scheduled();
  const check = spyOn(space, "checkScheduledTurns").mockImplementationOnce(async () =>
    fail("conflict"),
  );
  const prepare = spyOn(space, "prepareAgent");
  expect((await post(reset)).status).toBe(409);
  expect(check.mock.calls).toEqual([[ctx.mainSessionId, new Set([spec.text, legacy])]]);
  expect(created).toBeEmpty();
  expect(prepare).not.toHaveBeenCalled();
  startHandoff(ctx);
  startWorker(ctx);
  expect((await post("/api/bots/pm/reset-context")).status).toBe(200);
  expect(check).toHaveBeenCalledTimes(1);
  expect((await post(reset)).status).toBe(200);
  expect(check).toHaveBeenCalledTimes(3);
  expect(() => botForSession(ctx, ctx.mainSessionId)).toThrow("forbidden");
  expect((await space.listCronJobs())[0].sessionId).toBe(created[1]);
});

test("a tick starting during reset rolls back the staged schedule before switching", async () => {
  const { ctx, db, space, post, job, spec, legacy } = await scheduled();
  const before = await space.listCronJobs();
  const checks: boolean[] = [];
  space.checkScheduledTurns = async (sessionId, prompts) => {
    expect(sessionId).toBe(ctx.mainSessionId);
    expect(prompts).toEqual(new Set([spec.text, legacy]));
    const jobs = await space.listCronJobs();
    checks.push(jobs.find(({ id }) => id === job)!.enabled);
    if (jobs.length === 2) fail("conflict");
  };
  expect((await post(reset)).status).toBe(409);
  expect(checks).toEqual([true, false]);
  expect(await space.listCronJobs()).toEqual(before);
  expect(db.select().from(loops).get()?.cohubCronJobId).toBe(job);
  expect(forBot(ctx, "cos").mainSessionId).toBe(ctx.mainSessionId);
});

test("a hard fault still moves schedules without consulting the broken main", async () => {
  const { ctx, space, created } = await scheduled();
  const check = spyOn(space, "checkScheduledTurns");
  const next = await rotateMain(ctx, new MainSessionFault("overflow"));
  expect(check).not.toHaveBeenCalled();
  expect(next.mainSessionId).toBe(created[0]);
  expect((await space.listCronJobs())[0].sessionId).toBe(created[0]);
});

test("failure committing the new binding restores the previous schedule", async () => {
  const { ctx, db, space, job } = await scheduled();
  const before = await space.listCronJobs();
  db.$client.exec(`CREATE TRIGGER refuse_swap BEFORE UPDATE OF main_session_id ON assistants
    BEGIN SELECT RAISE(ABORT, 'blocked'); END`);
  const staged = spyOn(space, "createCronJob");
  await expect(rotateMain(ctx)).rejects.toThrow();
  expect(staged).toHaveBeenCalledTimes(1);
  expect(await space.listCronJobs()).toEqual(before);
  expect(db.select().from(loops).get()?.cohubCronJobId).toBe(job);
  expect(forBot(ctx, "cos").mainSessionId).toBe(ctx.mainSessionId);
});
