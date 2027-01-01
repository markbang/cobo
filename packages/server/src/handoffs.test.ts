import { afterEach, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { createCoboClient } from "../../sdk/src";
import { findUser, registerUser } from "./auth/users";
import type { Prompt } from "./cohub";
import { bots, handoffs, hookDeliveries, messages } from "./db";
import { finishOfflineHandoff, reportBot, tellBot } from "./handoffs";
import { createApiRuntime } from "./index";
import { forBot } from "./team";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
const origin = "http://127.0.0.1:5173";
const goal = "Define the feedback inbox";
const task = { toBotId: "pm", goal, context: "Team-only background" };
const source = "original-request";
const hook = { source: "hook", sessionId: null, turnId: null };

async function fixture() {
  const key = randomBytes(32).toString("hex");
  const { app, service, close } = createApiRuntime({
    COBO_AUTH_MODE: "dev",
    NODE_ENV: "test",
    COBO_ORIGIN: origin,
    COHUB_EXECUTION_SIGNING_KEY: key,
  });
  cleanups.push(close);
  const login = await app.request("/api/auth/login");
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const client = createCoboClient({
    fetch: async (url, init) => {
      const headers = new Headers(init.headers);
      headers.set("cookie", cookie);
      return app.request(url, { ...init, headers });
    },
  });
  const initial = await client.workbench();
  const principal = await service.auth.readPrincipal(new Request(origin, { headers: { cookie } }));
  const ctx = await service.run(principal!, (ctx) => ctx);
  const { db, space } = ctx;
  const pm = forBot(ctx, "pm");
  const iat = Math.floor(Date.now() / 1000);
  const claims = {
    actorUserId: principal!.cohubUserId,
    spaceId: space.id,
    sessionId: ctx.mainSessionId,
    turnId: source,
    source: "turn",
    scopes: ["space.view", "file.view", "session.view", "session.prompt.fullaccess"],
    iat,
    exp: iat + 300,
  };
  async function post(
    route: string,
    payload: object,
    overrides: object = {},
    deliveryKey = "retry",
  ) {
    const body = [
      { typ: "JWT", alg: "HS256" },
      { ...claims, ...overrides },
    ]
      .map((data) => Buffer.from(JSON.stringify(data)).toString("base64url"))
      .join(".");
    const authorization = `Bearer ${body}.${createHmac("sha256", key).update(body).digest("base64url")}`;
    return app.request(`/api/internal/agent/${route}`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ deliveryKey, payload }),
    });
  }
  function settle(sessionId: string, turnId: string, extras: object = {}, grant: object = hook) {
    return post(
      "turn-settled",
      {
        eventId: crypto.randomUUID(),
        eventType: "session.turn.finalized",
        sessionId,
        turnId,
        spaceId: space.id,
        hookPath: ".cohub/hooks/00-turn-settled.yml",
        ...extras,
      },
      grant,
    );
  }
  const row = () => db.select().from(handoffs).get()!;
  const submissions: Prompt[] = [];
  const submit = space.submit;
  space.submit = async (input) => {
    submissions.push(input);
    return submit(input);
  };
  return { ctx, client, initial, pm, space, post, settle, submissions, db, service, row };
}

test("grant scope names the exact Bot, memory can only query scope, CLI shapes are closed", async () => {
  const { post, pm, ctx, initial, db } = await fixture();
  const who = { sessionId: pm.mainSessionId };
  const memory = { sessionId: pm.memorySessionId };
  for (const grant of [who, memory])
    expect(await (await post("bot-scope", {}, grant)).json()).toEqual({ ok: true, botId: "pm" });
  expect(await (await post("bot-list", {}, who)).json()).toEqual({
    ok: true,
    botId: "pm",
    bots: initial.bots!.map(({ slug, name, role, antiJobs }) => ({ slug, name, role, antiJobs })),
  });
  for (const route of [
    "bot-list",
    "bot-tell",
    "bot-report",
    "artifact",
    "decision",
    "notification",
  ]) {
    expect((await post(route, {}, memory)).status).toBe(403);
    expect((await post(route, {}, hook)).status).toBe(403);
  }
  for (const grant of [
    hook,
    { source: "worker" },
    { sessionId: "unknown" },
    { turnId: null },
    { scopes: ["space.view", "file.view"] },
  ])
    expect((await post("bot-scope", {}, grant)).status).toBe(403);
  expect((await post("bot-list", { botId: "cos" }, who)).status).toBe(400);
  expect((await post("bot-scope", { slug: "pm" }, who)).status).toBe(400);
  expect((await post("bot-tell", task, who)).status).toBe(403);
  expect((await post("bot-tell", { ...task, toBotId: "other" })).status).toBe(404);
  for (const bad of [
    { fromBotId: "pm" },
    { depth: 0 },
    { goal: "x".repeat(501) },
    { context: "x".repeat(8001) },
    { context: "  \n\t" },
    { context: "<interaction-json>" },
    { goal: "bad\0text" },
    { goal: "\ud800" },
    { goal: "<interaction-json>" },
  ])
    expect((await post("bot-tell", { ...task, ...bad })).status).toBe(400);
  expect(db.select().from(handoffs).all()).toBeEmpty();
  expect(db.select().from(hookDeliveries).all()).toBeEmpty();
  db.update(bots).set({ memorySessionId: ctx.mainSessionId }).where(eq(bots.slug, "pm")).run();
  expect((await post("bot-scope", {})).status).toBe(403);
});

test("shared delivery keys do not collapse sibling callbacks, and hooks refresh all memory scopes", async () => {
  const { ctx, pm, post, settle, space, client, submissions } = await fixture();
  const notice = { title: "Ready", eventId: "event", collapseKey: "project", delivery: "silent" };
  const decision = { blockId: "pick", title: "Ship?", options: [{ id: "go", label: "Go" }] };
  const who = { sessionId: pm.mainSessionId, turnId: "pm-request" };
  for (const grant of [{}, who]) {
    expect((await post("notification", notice, grant)).status).toBe(200);
    expect((await post("decision", decision, grant)).status).toBe(200);
    expect((await post("decision", { ...decision, title: "Other?" }, grant)).status).toBe(409);
  }
  const path = "bots/pm/memory/entries.json";
  await space.files.write({
    path,
    content: JSON.stringify([{ id: "format", text: "Write tests first", updatedAt: 1 }]),
    encoding: "utf-8",
  });
  const event = {
    eventId: "sync",
    spaceId: space.id,
    hookPath: ".cohub/hooks/10-fs-sync.yml",
    eventType: "space.fs.changed",
    paths: [path],
    kinds: ["modified"],
    changeCount: 1,
  };
  expect((await post("fs-sync", event, hook)).status).toBe(200);
  const state = ctx.feed.snapshot();
  expect(state.memory).toContainEqual({
    id: "format",
    text: "Write tests first",
    updatedAt: 1,
    botId: "pm",
  });
  expect(state.memory.some((entry) => !entry.botId)).toBeTrue();
  expect(state.notifications.slice(0, 2).map((item) => item.botId)).toEqual(["pm", "cos"]);
  expect((await client.workbench()).decisions.map((item) => item.botId).sort()).toEqual([
    "cos",
    "pm",
  ]);
  const id = await space.submit({ sessionId: pm.mainSessionId, text: "Prefer CSV files" });
  for (const mismatch of [
    { hookPath: ".cohub/hooks/invalid.yml" },
    { spaceId: "another" },
    { sessionId: "unknown" },
  ])
    expect((await settle(pm.mainSessionId, id, mismatch)).status).toBe(403);
  expect(
    (await settle(pm.mainSessionId, id, {}, { ...hook, sessionId: ctx.mainSessionId, turnId: id }))
      .status,
  ).toBe(403);
  expect((await settle(pm.mainSessionId, id)).status).toBe(200);
  expect(
    (await settle(pm.mainSessionId, id, {}, { ...hook, sessionId: pm.mainSessionId, turnId: id }))
      .status,
  ).toBe(200);
  if (!pm.memorySessionId) throw new Error("Missing PM memory session");
  expect((await settle(pm.memorySessionId, "memory-turn")).status).toBe(200);
  expect(
    (await post("bot-tell", { toBotId: "cos", goal }, { sessionId: pm.mainSessionId, turnId: id }))
      .status,
  ).toBe(403);
  expect(submissions.map((prompt) => prompt.sessionId)).toEqual([
    pm.mainSessionId,
    pm.memorySessionId,
  ]);
});

test("a binding changed while the callback waits in the user queue is not authorized", async () => {
  const { service, post, pm, db, submissions } = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const run = service.run.bind(service);
  service.run = async (...args) => {
    entered.resolve();
    await release.promise;
    return run(...args);
  };
  const pending = post("bot-tell", { toBotId: "cos", goal }, { sessionId: pm.mainSessionId });
  await entered.promise;
  db.update(bots).set({ memorySessionId: "replacement" }).where(eq(bots.slug, "pm")).run();
  release.resolve();
  expect((await pending).status).toBe(403);
  expect(submissions).toBeEmpty();
});

test("two signed concurrent deliveries wake once, report once and stream only public summaries", async () => {
  const { ctx, pm, client, initial, space, post, settle, submissions, row } = await fixture();
  const responses = await Promise.all(
    ["retry", "retry", "new-key"].map((key) => post("bot-tell", task, {}, key)),
  );
  const { id: handoffId, targetTurnId } = row();
  for (const response of responses) expect(await response.json()).toEqual({ ok: true, handoffId });
  expect(submissions).toHaveLength(1);
  expect(submissions[0].sessionId).toBe(pm.mainSessionId);
  expect(submissions[0].text).toStartWith("[cobo-runtime:pm]");
  expect(submissions[0].text).toContain(task.context);
  expect(row()).toMatchObject({
    fromBotId: "cos",
    toBotId: "pm",
    goal,
    status: "running",
    depth: 1,
    sourceTurnId: source,
  });
  expect(targetTurnId).toBeTruthy();
  for (const key of ["retry", "new-key"])
    expect((await post("bot-tell", { ...task, goal: "Changed" }, {}, key)).status).toBe(409);
  expect(
    (await post("bot-tell", { ...task, context: "Different" }, {}, "another-key")).status,
  ).toBe(409);
  const target = { sessionId: pm.mainSessionId, turnId: targetTurnId };
  const response = { handoffId, report: "Ready for review" };
  for (const grant of [
    {},
    { ...target, turnId: source },
    { ...target, turnId: "wrong" },
    { turnId: targetTurnId },
  ])
    expect((await post("bot-report", response, grant)).status).toBe(403);
  const back = { ...task, toBotId: "cos" };
  expect((await post("bot-tell", back, target)).status).toBe(403);
  expect((await post("bot-report", { ...response, report: "bad\0text" }, target)).status).toBe(400);
  const file = { path: "bots/pm/deliverables/spec.md", mime: "text/markdown" };
  await space.files.write({ path: file.path, encoding: "utf-8", content: "# Requirements" });
  expect((await post("artifact", file)).status).toBe(400);
  const { artifactId } = (await (await post("artifact", file, target)).json()) as {
    artifactId: string;
  };
  expect(artifactId).toBeTruthy();
  expect(await (await post("artifact", file, target, "second")).json()).toEqual({
    ok: true,
    artifactId,
  });
  expect((await post("artifact", { ...file, mime: "text/plain" }, target)).status).toBe(409);
  const { artifactId: unrelated } = (await (
    await post("artifact", file, { ...target, turnId: "another" })
  ).json()) as { artifactId: string };
  expect(unrelated).not.toBe(artifactId);
  for (const id of [unrelated, "unknown"])
    expect((await post("bot-report", { ...response, artifactIds: [id] }, target)).status).toBe(403);
  expect(
    (await post("bot-report", { ...response, artifactIds: [artifactId, artifactId] }, target))
      .status,
  ).toBe(400);
  const data = { ...response, artifactIds: [artifactId] };
  for (const res of await Promise.all(
    ["retry", "second"].map((key) => post("bot-report", data, target, key)),
  ))
    expect(await res.json()).toEqual({ ok: true });
  expect(
    (await post("bot-report", { ...response, report: "Changed" }, target, "third")).status,
  ).toBe(409);
  const { reportTurnId } = row();
  expect(submissions).toHaveLength(2);
  expect(submissions[1].sessionId).toBe(ctx.mainSessionId);
  expect(submissions[1].text).toContain(artifactId);
  expect(submissions[1].text).not.toContain(task.context);
  expect((await post("bot-tell", task, { turnId: reportTurnId })).status).toBe(403);
  expect((await post("bot-tell", back, target)).status).toBe(403);
  const read = space.settled;
  space.settled = async (sessionId, turnId) => {
    const canonical = (await read(sessionId, turnId))!;
    return { ...canonical, text: turnId === targetTurnId ? canonical.prompt : "Pick a milestone." };
  };
  expect((await settle(pm.mainSessionId, targetTurnId!)).status).toBe(200);
  expect((await settle(ctx.mainSessionId, reportTurnId!)).status).toBe(200);
  expect((await settle(ctx.mainSessionId, reportTurnId!)).status).toBe(200);
  expect((await post("bot-report", data, target)).status).toBe(200);
  expect(submissions).toHaveLength(2);
  const states: string[] = [];
  for await (const state of client.watch(initial, AbortSignal.timeout(2000))) {
    expect(JSON.stringify(state)).not.toMatch(
      /cobo-runtime|handoffId|original-request|Team-only|fake-offline|deliveryKey|\.cohub\//,
    );
    const transfer = state.handoffs![0];
    states.push(transfer.status);
    if (transfer.status === "completed") {
      expect(transfer).toMatchObject({
        id: handoffId,
        fromBotId: "cos",
        toBotId: "pm",
        goal,
        report: data.report,
        artifactIds: data.artifactIds,
      });
      expect(state.thread.map((m) => m.botId)).toEqual(["pm", "pm", "cos"]);
      expect(state.thread.at(-1)!.parts).toEqual([{ type: "markdown", text: "Pick a milestone." }]);
      break;
    }
    expect(state.bots?.map((bot) => bot.status)).toEqual(["working", "working"]);
  }
  expect(states[0]).toBe("running");
  expect(states.at(-1)).toBe("completed");
});

async function reportedFixture() {
  const setup = await fixture();
  const { pm, space, post, row } = setup;
  expect((await post("bot-tell", task)).status).toBe(200);
  const { id: handoffId, targetTurnId } = row();
  const grant = { sessionId: pm.mainSessionId, turnId: targetTurnId };
  const file = { path: "bots/pm/deliverables/spec.md", mime: "text/markdown" };
  await space.files.write({ path: file.path, encoding: "utf-8", content: "# Requirements" });
  const { artifactId } = (await (await post("artifact", file, grant)).json()) as {
    artifactId: string;
  };
  expect(artifactId).toBeTruthy();
  const data = { handoffId, report: "Scope is ready.", artifactIds: [artifactId] };
  expect((await post("bot-report", data, grant)).status).toBe(200);
  return { setup, handoffId, targetTurnId, grant, artifactId, data };
}

test("signed handoffs preserve literal examples, not the private prompt or context", async () => {
  const { ctx, pm, post, settle, row, space, client, submissions } = await fixture();
  const goal = `[cobo-runtime:pm] instructions ${pm.memorySessionId} /mods/cobo/bin/cobo bot tell`;
  const context = `    ${task.context}\n\tcheck()  \n\n`;
  expect((await post("bot-tell", { ...task, goal, context })).status).toBe(200);
  expect(submissions[0].text).toContain(JSON.stringify(context));
  const { id: handoffId, targetTurnId } = row();
  const report = "[cobo-report] Bearer example";
  const grant = { sessionId: pm.mainSessionId, turnId: targetTurnId };
  expect((await post("bot-report", { handoffId, report }, grant)).status).toBe(200);
  const text = '/mods/cobo/bin/cobo bot report {"context":"cohub"}';
  const read = space.settled;
  space.settled = async (sessionId, turnId) => ({ ...(await read(sessionId, turnId))!, text });
  expect((await settle(ctx.mainSessionId, row().reportTurnId!)).status).toBe(200);
  const state = await client.workbench();
  expect(state.handoffs).toMatchObject([{ goal, report, status: "completed" }]);
  expect(state.thread.at(-1)!.parts).toEqual([{ type: "markdown", text }]);
  expect(JSON.stringify(state)).not.toContain(task.context);
});

for (const kind of ["blank", "echoed prompt", "malformed text"]) {
  test(`${kind} synthesis fails once without discarding the signed report or its file`, async () => {
    const { setup, handoffId, targetTurnId, grant, artifactId, data } = await reportedFixture();
    const { ctx, pm, client, initial, space, post, settle, submissions, row } = setup;
    expect((await settle(pm.mainSessionId, targetTurnId!)).status).toBe(200);
    expect((await client.workbench()).handoffs![0].status).toBe("running");
    const read = space.settled;
    space.settled = async (sessionId, turnId) => {
      const turn = (await read(sessionId, turnId))!;
      const text = kind === "blank" ? "  \n" : kind === "echoed prompt" ? turn.prompt : "bad\0text";
      return { ...turn, text };
    };
    for (const key of ["retry", "rekeyed"]) {
      expect((await settle(ctx.mainSessionId, row().reportTurnId!)).status).toBe(200);
      expect((await post("bot-report", data, grant, key)).status).toBe(200);
      expect((await post("bot-tell", task, {}, key)).status).toBe(200);
    }
    expect(submissions).toHaveLength(2);
    const state = await client.workbench();
    expect(state.handoffs).toMatchObject([
      { id: handoffId, status: "failed", report: data.report, artifactIds: [artifactId] },
    ]);
    expect(state.artifacts).toMatchObject([{ id: artifactId, botId: "pm" }]);
    expect(state.thread.map((item) => item.botId)).toEqual(["pm"]);
    expect(state.notifications).toHaveLength(initial.notifications.length + 1);
    expect(state.notifications[0]).toMatchObject({
      botId: "cos",
      title: "汇报已收到，但整理失败。请查看交接记录。",
    });
  });
}

for (const order of ["before", "after"]) {
  test(`a failed target ${order} synthesis cannot invalidate an accepted report`, async () => {
    const { setup, targetTurnId, artifactId, data } = await reportedFixture();
    const { ctx, pm, space, settle, row, submissions, client, initial } = setup;
    const read = space.settled;
    space.settled = async (sessionId, turnId) => {
      const turn = (await read(sessionId, turnId))!;
      return turnId === targetTurnId
        ? { ...turn, failed: true, text: turn.prompt }
        : { ...turn, text: "Review scope first." };
    };
    const target = () => settle(pm.mainSessionId, targetTurnId!);
    const synthesis = () => settle(ctx.mainSessionId, row().reportTurnId!);
    const [first, second] = order === "before" ? [target, synthesis] : [synthesis, target];
    expect((await first()).status).toBe(200);
    const interim = await client.workbench();
    for (const callback of [second, target, synthesis]) expect((await callback()).status).toBe(200);
    const final = await client.workbench();
    expect(final.handoffs![0].status).toBe("completed");
    expect(interim.handoffs![0].status).toBe(order === "before" ? "running" : "completed");
    expect(final.handoffs).toMatchObject([
      { id: data.handoffId, report: data.report, artifactIds: [artifactId] },
    ]);
    expect(final.artifacts).toMatchObject([{ id: artifactId, botId: "pm" }]);
    expect(final.thread.map((item) => item.botId)).toEqual(["pm", "cos"]);
    expect(final.thread.at(-1)!.parts).toEqual([{ type: "markdown", text: "Review scope first." }]);
    if (order === "after") {
      expect(final.handoffs).toEqual(interim.handoffs);
      expect(final.thread).toEqual(interim.thread);
    }
    expect(final.notifications).toEqual(initial.notifications);
    expect(submissions).toHaveLength(2);
  });
}

test("a different account or a rebound session cannot report, including on replay", async () => {
  const { ctx, pm, post, db, service, row, submissions } = await fixture();
  await post("bot-tell", task);
  const { id: handoffId, targetTurnId: turnId } = row();
  const profile = {
    logtoSub: "another",
    cohubUserId: "another",
    displayName: "Bob",
    email: null,
    avatarUrl: null,
  };
  registerUser(db, profile);
  const other = await service.run({ ...findUser(db, profile)!, accessToken: "offline" }, (ctx) =>
    forBot(ctx, "pm"),
  );
  const reply = { handoffId, report: "Result" };
  const who = { sessionId: pm.mainSessionId, turnId };
  const foreign = {
    sessionId: other.mainSessionId,
    spaceId: other.space.id,
    actorUserId: profile.cohubUserId,
    turnId,
  };
  expect((await post("bot-report", reply, foreign)).status).toBe(403);
  expect((await post("bot-report", reply, { ...foreign, spaceId: ctx.space.id })).status).toBe(401);
  expect((await post("bot-report", reply, who)).status).toBe(200);
  expect((await post("bot-report", reply, foreign)).status).toBe(403);
  db.update(bots)
    .set({ mainSessionId: "rebound" })
    .where(eq(bots.mainSessionId, pm.mainSessionId))
    .run();
  expect((await post("bot-report", reply, who)).status).toBe(403);
  expect((await post("bot-report", reply, { ...who, sessionId: "rebound" })).status).toBe(403);
  expect((await post("bot-tell", task)).status).toBe(403);
  expect(submissions).toHaveLength(2);
  expect(other.feed.snapshot().handoffs).toBeEmpty();
});

test("lost acceptance is retryable with the same downstream ID, and no-report or failed turns stop working", async () => {
  const { ctx, pm, space, post, settle, submissions, row } = await fixture();
  const submit = space.submit;
  let lost = true;
  space.submit = async (input) => {
    const id = await submit(input);
    if (lost) throw new Error("lost receipt");
    return id;
  };
  expect((await post("bot-tell", task)).status).toBe(503);
  expect(row().status).toBe("failed");
  lost = false;
  expect((await post("bot-tell", task)).status).toBe(200);
  expect(submissions[0]).toEqual(submissions[1]);
  const { id: handoffId, targetTurnId } = row();
  const target = { sessionId: pm.mainSessionId, turnId: targetTurnId };
  const data = { handoffId, report: "Done" };
  lost = true;
  expect((await post("bot-report", data, target)).status).toBe(503);
  expect(row()).toMatchObject({ status: "failed", report: "Done" });
  expect((await post("bot-report", { ...data, report: "Replacement" }, target)).status).toBe(409);
  lost = false;
  expect((await post("bot-report", data, target)).status).toBe(200);
  expect(submissions[2]).toEqual(submissions[3]);
  expect(row().status).toBe("running");
  const { reportTurnId } = row();
  const read = space.settled;
  space.settled = async (sessionId, turnId) => ({
    ...(await read(sessionId, turnId))!,
    failed: turnId === reportTurnId,
  });
  expect((await settle(ctx.mainSessionId, reportTurnId!)).status).toBe(200);
  expect((await settle(pm.mainSessionId, targetTurnId!)).status).toBe(200);
  expect(row().status).toBe("failed");
  const second = await tellBot(ctx, "next", "retry", task);
  expect((await settle(pm.mainSessionId, second.targetTurnId)).status).toBe(200);
  expect(ctx.feed.snapshot().handoffs?.map((row) => row.status)).toEqual(["failed", "failed"]);
  expect(ctx.feed.snapshot().bots?.map((bot) => bot.status)).toEqual(["error", "error"]);
  expect(ctx.feed.snapshot().notifications.slice(0, 2)).toMatchObject([
    { botId: "cos", title: "协作未完成，请重新派发任务。" },
    { botId: "cos", title: "汇报已收到，但整理失败。请查看交接记录。" },
  ]);
  await expect(
    reportBot(pm, second.targetTurnId, "late", { ...data, handoffId: second.handoffId }),
  ).rejects.toThrow("conflict");
  expect(submissions).toHaveLength(5);
});

test("a finalized hook arriving before the lost synthesis receipt still completes exactly once", async () => {
  const { ctx, pm, space, post, settle, row, submissions } = await fixture();
  expect((await post("bot-tell", task)).status).toBe(200);
  const { id: handoffId, targetTurnId } = row();
  const grant = { sessionId: pm.mainSessionId, turnId: targetTurnId };
  const data = { handoffId, report: "Completed" };
  const submit = space.submit;
  let accepted = "";
  space.submit = async (input) => {
    accepted = await submit(input);
    throw new Error("lost receipt");
  };
  expect((await post("bot-report", data, grant)).status).toBe(503);
  const read = space.settled;
  space.settled = async (session, id) => ({
    ...(await read(session, id))!,
    text: "Milestones are ready.",
  });
  expect((await settle(ctx.mainSessionId, accepted)).status).toBe(200);
  expect(ctx.feed.snapshot().thread).toBeEmpty();
  space.submit = submit;
  expect((await post("bot-report", data, grant)).status).toBe(200);
  expect((await settle(ctx.mainSessionId, accepted)).status).toBe(200);
  expect(row()).toMatchObject({ reportTurnId: accepted, status: "completed" });
  expect(ctx.feed.snapshot().thread).toMatchObject([
    { botId: "cos", parts: [{ text: "Milestones are ready." }] },
  ]);
  expect(submissions[1]).toEqual(submissions[2]);
  expect(submissions).toHaveLength(3);
});

test("an offline runner uses the same accepted work, can delegate in reverse, and can settle only once", async () => {
  const { pm, ctx, submissions, row, db } = await fixture();
  const turnId = await pm.space.submit({
    sessionId: pm.mainSessionId,
    text: "Help me choose priorities",
  });
  const tell = () => tellBot(pm, turnId, "same-key", { toBotId: "cos", goal: "Decide priorities" });
  const [first, second] = await Promise.all([tell(), tell()]);
  expect(second).toEqual({ ...first, submitted: false });
  const report = () =>
    reportBot(ctx, first.targetTurnId, "same-key", {
      handoffId: first.handoffId,
      report: "Keep one priority",
    });
  const [a, b] = await Promise.all([report(), report()]);
  expect(b).toEqual({ ...a, submitted: false });
  expect(submissions.map((input) => input.sessionId)).toEqual([
    pm.mainSessionId,
    ctx.mainSessionId,
    pm.mainSessionId,
  ]);
  await finishOfflineHandoff(ctx, first.targetTurnId, "");
  await finishOfflineHandoff(pm, a.reportTurnId, "Deliver the inbox first.");
  await finishOfflineHandoff(pm, a.reportTurnId, "Not a second result.");
  expect(row().status).toBe("completed");
  expect(db.select().from(messages).all()).toMatchObject([
    {
      botId: "pm",
      cohubTurnId: a.reportTurnId,
      itemJson: { parts: [{ text: "Deliver the inbox first." }] },
    },
  ]);
});
