import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InteractionParser, type InteractionAction, type WorkbenchSnapshot } from "@cobo/protocol";
import { createCoboClient } from "../../sdk/src";
import { openDatabase } from "./db";
import { demoCards } from "./demo-cards";
import { Feed } from "./feed";
import { createApiRuntime } from "./index";
import { importReply, registerDecision } from "./thread";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "cobo-cards-"));
  const path = join(dir, "app.sqlite");
  const origin = "http://127.0.0.1:5173";
  const api = createApiRuntime({
    COBO_AUTH_MODE: "dev",
    NODE_ENV: "test",
    COBO_ORIGIN: origin,
    COBO_DB_PATH: path,
  });
  cleanups.push(async () => {
    await api.close();
    rmSync(dir, { recursive: true });
  });
  const login = await api.app.request("/api/auth/login");
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const request = async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    return api.app.request(url, { ...init, headers });
  };
  const client = createCoboClient({ fetch: request });
  const principal = await api.service.auth.readPrincipal(
    new Request(origin, { headers: { cookie } }),
  );
  const ctx = await api.service.run(principal!, (ctx) => ctx);
  const prompts: string[] = [];
  ctx.space.stream = async function* ({ text }) {
    prompts.push(text);
    yield { turnId: crypto.randomUUID(), text: "OK", done: true };
  };
  async function reject(input: object, status = 400) {
    const response = await request("/api/interactions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    expect(response.status).toBe(status);
  }
  function persisted() {
    const db = openDatabase(path);
    try {
      return new Feed(db, ctx.userId).snapshot().decisions;
    } finally {
      db.$client.close();
    }
  }
  async function complete(initial: WorkbenchSnapshot) {
    const controller = new AbortController();
    try {
      for await (const state of client.watch(
        initial,
        AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
      )) {
        const reply = state.thread.at(-1);
        if (reply?.status === "complete") return state;
        expect(reply?.parts.every((part) => part.type === "markdown")).toBeTrue();
        expect(state.decisions).toBeEmpty();
      }
      throw new Error("No completed reply");
    } finally {
      controller.abort();
    }
  }
  return { client, ctx, prompts, reject, persisted, complete };
}

const demo = (text: string) => demoCards(text, "en")!.join("");

test("offline scenarios parse as split bilingual cards and leave ordinary messages alone", () => {
  for (const [zh, en, kind] of [
    ["方案对比", "Compare plans", "comparison"],
    ["多选", "Multi-select", "multi"],
    ["确认简报", "Confirm briefing", "brief"],
  ]) {
    for (const locale of ["zh-CN", "en"] as const) {
      const parser = new InteractionParser(locale);
      const chunks = demoCards(locale === "en" ? en : zh, locale)!;
      expect(chunks.flatMap((chunk) => parser.push(chunk))).toMatchObject([
        { type: "interaction", spec: { component: { kind } } },
      ]);
      expect(parser.finish()).toBeEmpty();
    }
  }
  expect(demoCards("帮我整理晨报", "zh-CN")).toBeUndefined();
  expect(demoCards("08:00", "en")).toBeUndefined();
});

test("even a closed block stays inert until completion; only the final version can be chosen once", async () => {
  const { ctx, client, reject, prompts, persisted, complete } = await fixture();
  const published = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const reply = ctx.space.stream;
  ctx.space.stream = async function* () {
    const turnId = crypto.randomUUID();
    let text = "";
    for (const chunk of demoCards("多选", "en")!) {
      text += chunk;
      yield { turnId, text, done: false };
    }
    published.resolve();
    await finish.promise;
    yield { turnId, text: demo("方案对比"), done: true };
  };
  const sent = await client.sendMessage({ text: "compare" });
  const origin = { messageId: sent.thread.at(-1)!.id, blockId: "b1" };
  const stale = { ...origin, type: "multi.submit", optionIds: ["calendar"] };
  try {
    await published.promise;
    const state = await client.workbench();
    expect(state.decisions).toBeEmpty();
    expect(state.thread.at(-1)).toMatchObject({
      status: "streaming",
      parts: [{ type: "markdown" }],
    });
    await reject(stale, 409);
  } finally {
    finish.resolve();
  }
  const done = await complete(sent);
  expect(done.decisions).toMatchObject([
    { ...origin, kind: "comparison", status: "pending", optionId: null },
  ]);
  expect(persisted()).toEqual(done.decisions);
  ctx.space.stream = reply;
  const action = { ...origin, type: "comparison.choose", optionId: "full" } as const;
  await reject(stale);
  await reject({ ...action, type: "decision.resolve" });
  await reject({ ...action, optionId: "unused" });
  await reject({ ...action, blockId: "b2" }, 404);
  await reject({ ...action, messageId: sent.thread.at(-2)!.id }, 404);
  const results = await Promise.allSettled([client.interact(action), client.interact(action)]);
  expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(prompts).toEqual(["Briefing format: In depth"]);
  expect(persisted()).toMatchObject([{ ...origin, status: "resolved", optionId: "full" }]);
});

test("multi and edited brief are validated against their own blocks and persisted in display order", async () => {
  const { ctx, client, prompts, reject, persisted } = await fixture();
  importReply(ctx, "scheduled-turn", demo("多选") + demo("确认简报"));
  const initial = await client.workbench();
  const messageId = initial.thread[0].id;
  const multi: InteractionAction = {
    type: "multi.submit",
    messageId,
    blockId: "b1",
    optionIds: ["weather", "calendar"],
  };
  const field = { id: "frequency", optionId: "daily" };
  const brief: InteractionAction = {
    type: "brief.confirm",
    messageId,
    blockId: "b2",
    time: "09:15",
    parameters: [field],
  };
  for (const invalid of [
    { ...multi, blockId: "b2" },
    { ...multi, optionIds: [] },
    { ...multi, optionIds: ["calendar", "calendar"] },
    { ...multi, optionIds: ["calendar", "daily"] },
    { ...multi, text: "override" },
    { ...brief, time: "9:15" },
    { ...brief, time: "23:60" },
    { ...brief, parameters: [] },
    { ...brief, parameters: [field, field] },
    { ...brief, parameters: [{ ...field, id: "other" }] },
    { ...brief, parameters: [{ ...field, optionId: "calendar" }] },
    { ...brief, parameters: [{ ...field, label: "override" }] },
    { ...brief, title: "override" },
  ])
    await reject(invalid);
  expect(prompts).toBeEmpty();
  expect(await client.workbench()).toEqual(initial);
  const first = await client.interact(multi);
  expect(first.thread.at(-2)?.parts).toEqual([
    { type: "markdown", text: "Briefing sections: Calendar, Weather" },
  ]);
  await reject(multi, 409);
  const second = await client.interact(brief);
  await reject({ ...brief, time: "10:45" }, 409);
  expect(prompts).toEqual([
    "Briefing sections: Calendar, Weather",
    "My briefing: 09:15\nFrequency: Daily",
  ]);
  expect(second.decisions.find((card) => card.kind === "multi")).toMatchObject({
    status: "resolved",
    optionIds: ["calendar", "weather"],
  });
  expect(second.decisions.find((card) => card.kind === "brief")).toMatchObject({
    status: "resolved",
    time: "08:30",
    confirmation: { time: "09:15", parameters: [field] },
  });
  expect(persisted()).toEqual(second.decisions);
});

test("registered decisions keep precedence; decoded labels survive while malformed cards fall back", async () => {
  const { ctx, client, persisted, reject } = await fixture();
  registerDecision(ctx, "cli-turn", "b1", {
    kind: "decision",
    title: "Go?",
    options: [{ id: "yes", label: "Yes" }],
  });
  const label = demo("多选").replace("Weather", "\\u002fworkspace/private.txt");
  const malformed = demo("多选").replace("Weather", "bad\\u0000label");
  importReply(
    ctx,
    "cli-turn",
    demo("方案对比") + label + malformed + demo("确认简报").slice(0, -5),
  );
  const state = await client.workbench();
  expect(JSON.stringify(state)).not.toMatch(/bad\\u0000label|interaction-json/);
  expect(state.thread[1].parts.map((part) => part.type)).toEqual([
    "markdown",
    "interaction",
    "markdown",
    "markdown",
  ]);
  expect(state.decisions).toHaveLength(2);
  expect(state.decisions.find((card) => card.blockId === "b2")?.options.at(-1)?.label).toBe(
    "/workspace/private.txt",
  );
  const action = {
    type: "decision.resolve",
    messageId: state.thread[0].id,
    blockId: "b1",
    optionId: "yes",
  } as const;
  await reject({ ...action, type: "comparison.choose" });
  await reject({ ...action, messageId: state.thread[1].id }, 404);
  await client.interact(action);
  expect(persisted().find((card) => card.blockId === "b1")).toMatchObject({
    status: "resolved",
    optionId: "yes",
  });
});
