import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadItem } from "@cobo/protocol";
import {
  changeMemory,
  emptyMemory,
  maxMemoryBytes,
  parseState,
} from "../../cobo-cli/platform-mod/tools/memory-state";
import { createCoboClient } from "../../sdk/src";
import { changeAgentMemory, coreMemory, refreshAgentMemory } from "./agent-memory";
import { findUser, registerUser } from "./auth/users";
import type { SpaceText } from "./cohub";
import { assistants, bots, messages } from "./db";
import { migrateLegacy } from "./db/migration-fixture";
import { createApiRuntime } from "./index";
import { recheckFile } from "./recheck";
import { agentTask, digest, forBot, syncRole } from "./team";
import { addMessage, send } from "./thread";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const shared = "memory/cobo.json";
const pm = "bots/pm/memory/cobo.json";
const cos = "bots/cos/memory/cobo.json";
const origin = "https://cobo.invalid";
const space = { id: "original-space", userUuid: "alice" };
const root = `/api/spaces/${space.id}`;
const item: ThreadItem = {
  id: "first-message",
  botId: "pm",
  role: "user",
  status: "complete",
  parts: [{ type: "markdown", text: "First conversation" }],
  createdAt: 500,
};

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "cobo-memory-"));
  const files = new Map<string, SpaceText>();
  const writes: string[] = [];
  const sessions: string[] = [];
  const faults = { failSecond: false, race: false, drop: false };
  let version = 0;
  function set(path: string, content: string) {
    const file = { content, size: Buffer.byteLength(content), mtimeMs: ++version };
    files.set(path, file);
    return file;
  }
  const transport = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        expect(url.origin).toBe("https://offline.invalid");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-alice");
        const body = init?.body && JSON.parse(String(init.body));
        switch (`${init?.method ?? "GET"} ${url.pathname}`) {
          case `GET ${root}`:
            return Response.json(space);
          case `POST ${root}/sessions`: {
            if (faults.failSecond && sessions.length === 1)
              return new Response(null, { status: 503 });
            sessions.push(body.title);
            return Response.json({
              session: { id: `new-session-${sessions.length}`, spaceId: space.id },
            });
          }
          case `GET ${root}/fs/file`: {
            const path = url.searchParams.get("path")!;
            const file = files.get(path);
            if (!file) return Response.json({ code: "path_not_found" }, { status: 404 });
            return Response.json({ ...file, path, encoding: "utf-8" });
          }
          case `PUT ${root}/fs/file`: {
            const file = files.get(body.path);
            expect(body.expected).toEqual(file && { size: file.size, mtimeMs: file.mtimeMs });
            writes.push(body.path);
            if (faults.race && file) {
              faults.race = false;
              set(
                body.path,
                body.path.endsWith("/ROLE.md")
                  ? `${file.content}Concurrent edit.\n`
                  : JSON.stringify(
                      changeMemory(parseState(file.content), {
                        action: "remember",
                        text: "并发写入",
                      }),
                    ),
              );
              return Response.json({ code: "version_conflict" }, { status: 409 });
            }
            return Response.json(faults.drop ? file : set(body.path, body.content));
          }
          default:
            throw new Error(`Unexpected SDK call ${url.pathname}`);
        }
      },
      { preconnect: fetch.preconnect },
    ),
  );
  cleanups.push(() => {
    transport.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, "db.sqlite");
  const old = new Database(path);
  try {
    migrateLegacy(old, dir, "agent-v1");
    old.run(
      "INSERT INTO users(id, logto_sub, cohub_user_id, display_name) VALUES ('owner','alice','alice','Alice')",
    );
    old.run("INSERT INTO user_preferences(user_id, locale) VALUES ('owner','en')");
    old.run("INSERT INTO logto_sessions VALUES ('old','opaque',2,4102444800000)");
    old.run(
      "INSERT INTO assistants(user_id, cohub_space_id, main_session_id, setup_version, space_state) VALUES ('owner',?,'original-cos',-1,'ready')",
      [space.id],
    );
    old.run("UPDATE bots SET main_session_id = 'original-pm' WHERE slug = 'pm'");
    old.run(
      "INSERT INTO messages(id, user_id, bot_id, cohub_session_id, item_json, created_at) VALUES (?, 'owner', 'pm', 'original-pm', ?, ?)",
      [item.id, JSON.stringify(item), item.createdAt],
    );
  } finally {
    old.close();
  }
  function start(integration = "agent") {
    const { app, service, close } = createApiRuntime({
      COBO_DB_PATH: path,
      COBO_INTEGRATION: integration,
      COBO_ORIGIN: origin,
      COHUB_BASE_URL: "https://offline.invalid",
      COHUB_SPACE_ID: "host",
      COBO_PLATFORM_MOD_SPACE_ID: "extension",
      LOGTO_APP_ID: "fixture",
      LOGTO_APP_SECRET: randomBytes(32).toString("hex"),
      LOGTO_COOKIE_SECRET: randomBytes(32).toString("hex"),
    });
    cleanups.push(close);
    const { db, auth } = service;
    const profile = {
      logtoSub: "alice",
      cohubUserId: "alice",
      displayName: "Alice",
      email: null,
      avatarUrl: null,
    };
    registerUser(db, profile);
    const principal = { ...findUser(db, profile)!, accessToken: "test-alice" };
    expect(principal.userId).toBe("owner");
    spyOn(auth, "readPrincipal").mockResolvedValue(principal);
    spyOn(auth, "hasSession").mockReturnValue(true);
    const api = createCoboClient({
      fetch: async (url, init) => {
        const headers = new Headers(init.headers);
        headers.set("origin", origin);
        return app.request(url, { ...init, headers });
      },
    });
    return { app, service, db, api, principal };
  }
  return { files, writes, sessions, faults, set, start, ...start() };
}

test("agent upgrades both existing chats once, resumes partial setup and supports direct rollback", async () => {
  const { db, start, api, sessions, writes, faults, files, set } = fixture();
  const old = set("memory/entries.json", "old notes");
  const kept = set(
    pm,
    JSON.stringify(changeMemory(emptyMemory(), { action: "remember", text: "Use lists" })),
  );
  await expect(api.recheckFile("missing")).rejects.toMatchObject({ status: 404 });
  expect(sessions).toBeEmpty();
  expect(writes).toBeEmpty();
  faults.failSecond = true;
  await expect(api.workbench()).rejects.toMatchObject({ status: 503 });
  expect(db.select().from(assistants).get()?.memorySessionId).toBe("new-session-1");
  faults.failSecond = false;
  const [snapshot] = await Promise.all([api.workbench(), api.workbench()]);
  expect(snapshot.thread).toEqual([item]);
  expect(snapshot.viewer).toMatchObject({ id: "owner", preferences: { locale: "en" } });
  expect(db.select().from(messages).get()?.agentPromptHash).toBeNull();
  expect(db.$client.query("SELECT * FROM logto_sessions").get()).toEqual({
    session_id: "old",
    data: "opaque",
    version: 2,
    expires_at: 4102444800000,
  });
  expect(db.$client.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(snapshot.memory).toMatchObject([{ text: "Use lists", botId: "pm" }]);
  expect(JSON.stringify(snapshot)).not.toMatch(/original-space|original-pm|new-session-/);
  expect(db.select().from(assistants).get()).toMatchObject({
    setupVersion: -1,
    cohubSpaceId: space.id,
    mainSessionId: "original-cos",
    memorySessionId: "new-session-1",
  });
  expect(db.select().from(bots).orderBy(bots.slug).all()).toMatchObject([
    { slug: "cos", mainSessionId: "original-cos", memorySessionId: "new-session-1" },
    { slug: "pm", mainSessionId: "original-pm", memorySessionId: "new-session-2" },
  ]);
  expect(files.get(pm)).toEqual(kept);
  expect(files.get("memory/entries.json")).toEqual(old);
  expect(writes.sort()).toEqual([cos, shared]);
  const direct = start("direct");
  expect(await direct.api.workbench()).toMatchObject({
    chatOnly: true,
    memory: [],
    thread: [item],
  });
  await expect(direct.api.addMemory({ text: "Ignore" })).rejects.toMatchObject({ status: 404 });
  await direct.service.run(direct.principal, (ctx) => {
    expect(ctx.memorySessionId).toBeNull();
    expect(forBot(ctx, "pm").memorySessionId).toBeNull();
  });
  expect((await start().api.workbench()).memory).toEqual(snapshot.memory);
  expect(sessions).toEqual(["Cobo Memory", "Cobo Memory"]);
  await api.createBot({
    slug: "writer",
    name: "Writer",
    role: "Editor",
    instructions: "Use simple language",
    antiJobs: "No publishing",
    avatar: "mint",
  });
  expect(sessions.slice(2)).toEqual(["Cobo", "Cobo Memory"]);
  expect(files.has("bots/writer/memory/cobo.json")).toBeTrue();
  expect(files.get("bots/writer/ROLE.md")?.content).toContain("Use simple language");
});

test("role sync preserves supplements through MVCC retries and versions the full verified file", async () => {
  const { api, service, principal, files, set, faults, writes } = fixture();
  const path = "bots/pm/ROLE.md";
  const personal = "# My notes\n领会用户意图。\n";
  set(path, personal);
  const instructions = "    Read <notes>\nKeep formatting.\n";
  await api.updateBot("pm", { instructions });
  const first = files.get(path)!.content;
  expect(first).toStartWith(personal);
  const body = first.split("\n")[3];
  expect(JSON.parse(body).instructions).toBe(instructions);
  expect(first).toContain(`<!-- cobo:profile ${digest(body)} -->`);
  const extra = "\nPrefer Markdown.\n";
  set(path, first + extra);
  writes.length = 0;
  await service.run(principal, async (workspace) => {
    const ctx = forBot(workspace, "pm");
    const version = () => JSON.parse(agentTask(ctx, "继续").text).roleVersion;
    await syncRole(ctx);
    expect(version()).toBe(digest(first + extra));
    expect(writes).toBeEmpty();
  });
  faults.race = true;
  await api.updateBot("pm", { instructions: "Ask before publishing." });
  const saved = files.get(path)!.content;
  expect(saved).toStartWith(personal);
  expect(saved).toEndWith(`${extra}Concurrent edit.\n`);
  expect(saved).not.toContain("Keep formatting.");
  expect(saved).toContain("Ask before publishing.");
  expect(writes).toEqual([path, path]);
  await service.run(principal, async (workspace) => {
    const ctx = forBot(workspace, "pm");
    await syncRole(ctx);
    expect(JSON.parse(agentTask(ctx, "继续").text).roleVersion).toBe(digest(saved));
    const altered = set(path, saved.replace("Ask before publishing.", "Modified"));
    await expect(syncRole(ctx)).rejects.toThrow("conflict");
    expect(files.get(path)).toEqual(altered);
    expect(() => agentTask(ctx, "继续")).toThrow("conflict");
    set(path, personal);
    faults.drop = true;
    await expect(syncRole(ctx)).rejects.toThrow("unavailable");
    expect(() => agentTask(ctx, "继续")).toThrow("conflict");
  });
});

test("agent panel enforces origin, scope and protocol; MVCC retries preserve writes, verify forget and reject stale changes", async () => {
  const { app, api, sessions, writes, faults, files, service, principal } = fixture();
  for (const source of ["", "https://elsewhere.invalid"]) {
    const res = await app.request("/api/memory", { method: "POST", headers: { origin: source } });
    expect(res.status).toBe(403);
  }
  expect(sessions).toBeEmpty();
  await api.workbench();
  for (const text of [
    "  \t\n",
    "bad\0note",
    "bad\ud800",
    "<interaction-json>",
    "</INTERACTION-JSON>",
  ]) {
    await expect(api.addMemory({ text })).rejects.toMatchObject({ code: "invalid_request" });
    const response = await app.request("/api/memory", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    expect(response.status).toBe(400);
  }
  await expect(api.addMemory({ text: "Try" }, "unknown")).rejects.toMatchObject({ status: 404 });
  expect(writes).toHaveLength(3);
  faults.race = true;
  const { memory } = await api.addMemory({ text: "Use English" }, "pm");
  expect(memory.map((entry) => entry.text)).toEqual(["并发写入", "Use English"]);
  const id = memory[1].id;
  await expect(api.editMemory(id, { text: "Other bot" }, "cos")).rejects.toMatchObject({
    status: 404,
  });
  await expect(api.forgetMemory(id)).rejects.toMatchObject({ status: 404 });
  await api.editMemory(id, { text: "Use Chinese" }, "pm");
  expect((await api.forgetMemory(id, "pm")).memory).toEqual([memory[0]]);
  const saved = files.get(pm)!.content;
  expect(saved).not.toMatch(/English|Chinese/);
  expect(parseState(saved).forgotten).toHaveLength(2);
  await service.run(principal, async (ctx) => {
    const op = { action: "remember", text: "Use Chinese" } as const;
    await expect(changeAgentMemory(ctx, "pm", op, false)).rejects.toThrow("forbidden");
    await changeAgentMemory(forBot(ctx, "pm"), "pm", op, false);
  });
  expect(files.get(pm)!.content).toBe(saved);
  faults.drop = true;
  await expect(api.addMemory({ text: "Not persisted" })).rejects.toMatchObject({ status: 409 });
  expect((await api.workbench()).memory).toEqual([memory[0]]);
});

test("manual memory survives SDK, file, feed and restart as supplied without adding runtime fields", async () => {
  const { api, files, start, service, principal } = fixture();
  const id = "11111111-2222-4333-8444-555555555555";
  const text = `    支持一下 cohub APP，cohub spaces ls，cobo say，Bearer example，密码示例\n/workspace/.agents/AGENTS.md original-cos\nhttps://s-${id}-3000.cohub.live/w/${id}\n`;
  const snapshot = await api.addMemory({ text }, "pm");
  expect(snapshot.memory).toEqual([
    { id: expect.any(String), botId: "pm", text, updatedAt: expect.any(Number) },
  ]);
  expect(parseState(files.get(pm)!.content).entries[0].text).toBe(text);
  await service.run(principal, (ctx) => {
    expect(coreMemory(forBot(ctx, "pm")).personal).toEqual([text]);
    expect(coreMemory(ctx).personal).toEqual([]);
  });
  expect((await start().api.workbench()).memory).toEqual(snapshot.memory);
  expect(JSON.stringify(snapshot)).not.toMatch(
    /original-space|original-pm|new-session-|cohubTurnId/,
  );
});

test("legacy interaction examples stay readable alongside valid notes but never enter agent prompts", async () => {
  const { api, service, principal, set, files } = fixture();
  const text = '<interaction-json>{"fallback":"Example"}</interaction-json>';
  const entries = [
    { id: "example", text, updatedAt: 1 },
    { id: "style", text: "Use lists", updatedAt: 2 },
  ];
  const old = set(
    shared,
    JSON.stringify({ ...emptyMemory(), entries, log: [{ text, updatedAt: 3 }] }),
  );
  const snapshot = await api.workbench();
  expect(snapshot.memory).toEqual(entries);
  expect(snapshot.memoryUnavailable).toBeUndefined();
  expect(snapshot.thread).toEqual([item]);
  await service.run(principal, async (ctx) => {
    expect(coreMemory(ctx).shared).toEqual(["Use lists"]);
    await expect(
      changeAgentMemory(ctx, undefined, { action: "remember", text }, true),
    ).rejects.toThrow("invalid_request");
  });
  expect(files.get(shared)).toEqual(old);
  expect((await api.addMemory({ text: "New note" })).memory.slice(0, 2)).toEqual(entries);
});

test("memory entries are projected by scope and schema, not by UUID or binding matches", async () => {
  const { api, db, set, files, writes } = fixture();
  const product = crypto.randomUUID();
  const privateId = crypto.randomUUID();
  const uuidInText = "38aecfea-bfb3-40ff-aa0b-ccd00fabcd9b";
  db.update(messages).set({ cohubTurnId: privateId }).run();
  const entries = [
    { id: product, text: "Morning meetings", updatedAt: 1 },
    { id: privateId, text: "Turn example", updatedAt: 2 },
    { id: "original-pm", text: "Bot example", updatedAt: 3 },
    { id: "uuid", text: uuidInText, updatedAt: 4 },
  ];
  const original = set(
    shared,
    JSON.stringify({ ...emptyMemory(), entries, log: [{ text: "Hidden log", updatedAt: 5 }] }),
  );
  const snapshot = await api.workbench();
  expect(snapshot.memory).toEqual(entries);
  await expect(api.addMemory({ text: "<interaction-json>" })).rejects.toMatchObject({
    code: "invalid_request",
  });
  expect(files.get(shared)).toEqual(original);
  const broken = set(shared, "{incomplete");
  expect(await api.workbench()).toMatchObject({
    memoryUnavailable: ["shared"],
    memory: [],
    thread: [item],
  });
  await expect(api.addMemory({ text: "New note" })).rejects.toMatchObject({ status: 503 });
  await expect(api.editMemory(product, { text: "Edit" })).rejects.toMatchObject({ status: 503 });
  await expect(api.forgetMemory(product)).rejects.toMatchObject({ status: 503 });
  const healthy = await api.addMemory({ text: "Use lists" }, "pm");
  expect(healthy.memoryUnavailable).toEqual(["shared"]);
  expect(healthy.memory).toMatchObject([{ botId: "pm", text: "Use lists" }]);
  expect(files.get(shared)).toEqual(broken);
  expect(writes).not.toContain(shared);
  set(shared, original.content);
  const repaired = await api.workbench();
  expect(repaired.memoryUnavailable).toBeUndefined();
  expect(repaired.memory).toEqual([...snapshot.memory, ...healthy.memory]);
});

test("a broken personal file drops stale notes without blocking native replies or healthy passes", async () => {
  const { api, service, principal, set, writes, files } = fixture();
  await api.addMemory({ text: "Start early" });
  await api.addMemory({ text: "Old preference" }, "pm");
  const broken = set(pm, " ".repeat(maxMemoryBytes) + JSON.stringify(emptyMemory()));
  writes.length = 0;
  await expect(api.addMemory({ text: "New note" }, "pm")).rejects.toMatchObject({ status: 503 });
  expect(files.get(pm)).toEqual(broken);
  expect(writes).toBeEmpty();
  await service.run(principal, async (workspace) => {
    const ctx = forBot(workspace, "pm");
    expect(ctx.feed.snapshot().memoryUnavailable).toEqual(["pm"]);
    expect(coreMemory(ctx)).toEqual({ shared: ["Start early"], personal: [] });
    await refreshAgentMemory(ctx);
    const jobs: Promise<void>[] = [];
    ctx.background = (job) => jobs.push(job);
    let prompt = "";
    ctx.space.stream = async function* (input) {
      prompt = input.text;
      input.onAccepted!("turn-1");
      yield { turnId: "turn-1", text: "Ready", done: true };
    };
    ctx.space.promptCache = async () => null;
    ctx.space.memoryPass = async () => {
      set(pm, JSON.stringify(emptyMemory()));
      return JSON.stringify({
        ops: [
          { scope: "personal", text: "I like lists" },
          { scope: "shared", text: "We use UTC" },
        ],
      });
    };
    send(ctx, "I like lists. Share with the team: We use UTC.");
    await Promise.all(jobs);
    expect(JSON.parse(prompt).preferences).toEqual({ shared: ["Start early"], personal: [] });
    expect(JSON.parse(prompt)).not.toHaveProperty("memory");
  });
  const state = await api.workbench();
  expect(state.thread[0]).toEqual(item);
  expect(state.thread).toHaveLength(2);
  expect(state.thread.at(-1)).toMatchObject({
    role: "user",
    status: "complete",
    parts: [{ text: "I like lists. Share with the team: We use UTC." }],
  });
  expect(state.memory.map((entry) => entry.text)).toEqual(["Start early", "We use UTC"]);
  expect(state.memoryUnavailable).toBeUndefined();
  expect(writes).toEqual([shared]);
});

test("restart closes an interrupted private turn on the user item, without an assistant or recheck", async () => {
  const { service, principal, start } = fixture();
  const sent = await service.run(principal, (ctx) =>
    addMessage(ctx, "user", [{ type: "markdown", text: "Pending work" }]),
  );
  expect(sent.status).toBe("streaming");
  const restored = await start().api.workbench();
  expect(restored.thread).toEqual([item, { ...sent, status: "failed" }]);
  expect(restored.bots?.find((bot) => bot.slug === sent.botId)?.status).toBe("error");
});

test("restart discards agent drafts and rechecks a bound reply in place, but preserves direct drafts", async () => {
  const { service, principal, start, db } = fixture();
  const draft = [{ type: "markdown" as const, text: "Unverified draft" }];
  const { id, source } = await service.run(principal, (ctx) => {
    const { slug, name, role, instructions, antiJobs } = ctx.feed.snapshot().bots![0];
    const source = JSON.stringify({
      bot: { slug, name, role, instructions, antiJobs },
      task: "Export",
      outputDir: `bots/${slug}/deliverables/${crypto.randomUUID()}`,
      memory: { shared: ["Prior preference"], personal: [] },
    });
    addMessage(ctx, "user", [{ type: "markdown", text: "Export" }], "turn-1");
    const { id } = addMessage(ctx, "assistant", draft);
    db.$client.run("UPDATE messages SET cohub_turn_id = ?, agent_prompt_hash = ? WHERE id = ?", [
      "turn-1",
      digest(source),
      id,
    ]);
    addMessage(ctx, "assistant", draft);
    return { id, source };
  });
  const restarted = start();
  const { thread } = await restarted.api.workbench();
  expect(thread.at(-2)).toMatchObject({ id, status: "failed", parts: [], canRecheck: true });
  expect(thread.at(-1)).toMatchObject({ status: "failed", parts: [] });
  expect(thread.at(-1)?.canRecheck).toBeUndefined();
  await restarted.service.run(restarted.principal, async (ctx) => {
    ctx.space.recheckFile = async (_, { targetFor }) => `${targetFor(source).outputDir}/report.md`;
    ctx.space.openFile = async () => new Blob(["Verified report"]).stream();
    const verified = await recheckFile(ctx, id);
    expect(verified.thread).toHaveLength(thread.length);
    expect(verified.thread.at(-2)).toMatchObject({
      id,
      status: "complete",
      parts: [{ type: "interaction" }],
    });
    expect(verified.artifacts).toHaveLength(1);
  });
  const direct = start("direct");
  await direct.service.run(direct.principal, (ctx) => addMessage(ctx, "assistant", draft));
  const restored = await start("direct").api.workbench();
  expect(restored.thread.at(-1)).toMatchObject({ status: "failed", parts: draft });
});

test("background file refresh publishes SSE and injects bounded role-specific facts only into main tasks", async () => {
  const { api, service, principal, set } = fixture();
  const snapshot = await api.workbench();
  const stream = api.watch(snapshot, AbortSignal.timeout(2000));
  const unavailable = stream.next();
  set(pm, "{}");
  await service.run(principal, refreshAgentMemory);
  expect((await unavailable).value).toMatchObject({ memory: [], memoryUnavailable: ["pm"] });
  const next = stream.next();
  const entries = Array.from({ length: 10 }, (_, n) => ({
    id: `note-${n}`,
    text: `Preference ${n}`,
    updatedAt: n,
  }));
  set(
    shared,
    JSON.stringify({ ...emptyMemory(), entries, log: [{ text: "Internal log", updatedAt: 22 }] }),
  );
  set(
    pm,
    JSON.stringify(changeMemory(emptyMemory(), { action: "remember", text: "Use headings" })),
  );
  set(
    cos,
    JSON.stringify(changeMemory(emptyMemory(), { action: "remember", text: "No headings" })),
  );
  await service.run(principal, async (ctx) => {
    await refreshAgentMemory(ctx);
    const input = coreMemory(forBot(ctx, "pm"));
    expect(input).toEqual({
      shared: entries
        .slice(2)
        .reverse()
        .map((e) => e.text),
      personal: ["Use headings"],
    });
    expect(JSON.stringify(input)).not.toMatch(/Internal log|No headings/);
    const prompt = agentTask(forBot(ctx, "pm"), "继续", input);
    expect(JSON.parse(prompt.text).preferences).toEqual({
      shared: ["Preference 9", "Preference 8"],
      personal: ["Use headings"],
    });
    expect(prompt.text).not.toMatch(/Internal log|No headings|Preference 7/);
  });
  const update = (await next).value!;
  expect(update.memoryUnavailable).toBeUndefined();
  expect(update.memory).toHaveLength(12);
  expect(update.artifacts).toBeEmpty();
  expect(update.thread).toEqual([item]);
  expect(JSON.stringify(update)).not.toMatch(/Internal log|new-session-|original-space/);
  await stream.return();
});
