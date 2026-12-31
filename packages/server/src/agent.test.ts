import { afterEach, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkbenchSnapshot } from "@cobo/protocol";
import { createCoboClient, type CoboClient } from "../../sdk/src";
import { findUser, registerUser } from "./auth/users";
import { assistants, bots } from "./db";
import { createApiRuntime } from "./index";

const env = {
  NODE_ENV: "production",
  COBO_INTEGRATION: "agent",
  COBO_DB_PATH: ":memory:",
  COBO_ORIGIN: "https://cobo.invalid",
  COHUB_SPACE_ID: "deployment",
  COBO_PLATFORM_MOD_SPACE_ID: "extension",
  LOGTO_APP_ID: "fixture",
  LOGTO_APP_SECRET: randomBytes(32).toString("hex"),
  LOGTO_COOKIE_SECRET: randomBytes(32).toString("hex"),
};
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const question =
  '<interaction-json>{"version":1,"fallback":"Ship?","component":{"kind":"decision","title":"Ship?","options":[{"id":"yes","label":"Go"}]}}</interaction-json>';
const fakeCard =
  '<interaction-json>{"version":1,"fallback":"No attachment","component":{"kind":"artifact","title":"Fake","artifactId":"untrusted"}}</interaction-json>';
const document = "# Inbox\n\nRetry keeps one copy.\n";
const json = Response.json;

type Prompt = { sessionId: string; content: { text: string }[] };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "agent-"));
  const dbPath = join(dir, "test.sqlite");
  const observed = {
    fault: "",
    sessions: 0,
    creates: [] as unknown[],
    mounts: [] as unknown[],
    commands: [] as string[],
    prompts: [] as Prompt[],
    reads: [] as string[],
    unexpected: [] as string[],
  };
  const mounted = new Set<string>();
  const files = new Map<string, string>();
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname: path, searchParams: params } = new URL(req.url);
      const userUuid = /^Bearer fixture-(alice|bob)$/.exec(
        req.headers.get("authorization") ?? "",
      )?.[1];
      if (!userUuid) {
        observed.unexpected.push(path);
        return new Response(null, { status: 401 });
      }
      const { fault } = observed;
      const spaceId = fault === "host" ? "deployment" : `personal-${userUuid}`;
      const space = { id: spaceId, userUuid: fault === "foreign" ? "elsewhere" : userUuid };
      const root = `/api/spaces/${spaceId}`;
      const body = req.method === "POST" ? await req.json() : null;
      if (path === "/api/spaces") {
        observed.creates.push(body);
        return json({ space });
      }
      if (path === root) return json(space);
      if (path === `${root}/sessions`) {
        if (req.method === "POST")
          return json({ session: { id: `${spaceId}-${++observed.sessions}`, spaceId, userUuid } });
        return json({
          sessions: [{ spaceId, activeTurn: fault === "busy" ? { id: "active" } : null }],
        });
      }
      if (
        path === "/api/tasks" &&
        params.get("status") === "active" &&
        params.get("spaceId") === spaceId
      )
        return json({ runs: fault === "active" ? [{}] : [] });
      if (
        path === "/api/spaces/extension/checkpoints/latest/fs/file" &&
        params.get("path") === "AGENTS.md"
      ) {
        if (fault === "denied") return new Response(null, { status: 403 });
        const content = fault === "old" ? "CLI" : "cobo-delivery-v1";
        return json({
          path: "AGENTS.md",
          encoding: "utf-8",
          content,
          size: content.length,
          mtimeMs: 1,
        });
      }
      if (path === `${root}/mods`) {
        if (req.method === "POST") {
          observed.mounts.push(body);
          if (fault !== "not-mounted") mounted.add(spaceId);
          return json({ ok: true });
        }
        const mod = {
          id: "mounted",
          spaceId,
          enabled: fault !== "disabled",
          mountSlug: "cobo",
          mountPath: "/mods/cobo",
          modSpaceId: fault === "conflict" ? "different" : "extension",
        };
        const other = { mountSlug: "untouched", mountPath: "/mods/untouched", modSpaceId: "other" };
        return json({
          items: mounted.has(spaceId) || fault === "conflict" ? [other, mod] : [other],
        });
      }
      if (path === `${root}/commands`) {
        observed.commands.push(body.command);
        return json({ taskRunId: `check-${userUuid}` });
      }
      if (path === `/api/tasks/check-${userUuid}`)
        return json({
          run: {
            id: `check-${userUuid}`,
            spaceId,
            status: "completed",
            result: { exitCode: fault === "probe" ? 1 : 0 },
          },
        });
      if (path === `${root}/fs/stat` || path === `${root}/fs/download`) {
        const target = params.get("path")!;
        const content = files.get(target) ?? (fault === "preexisting" ? "old" : undefined);
        if (content === undefined) return json({ code: "path_not_found" }, { status: 404 });
        if (path.endsWith("/stat"))
          return json({
            path: target,
            type: fault === "link" ? "symlink" : "file",
            size: content.length,
          });
        observed.reads.push(target);
        return new Response(content);
      }
      const isPrompt = path === `${root}/prompt`;
      if (isPrompt) observed.prompts.push(body);
      const sessionId = isPrompt ? body.sessionId : path.split("/")[3];
      const session = { id: sessionId, spaceId: fault === "session" ? "other" : spaceId, userUuid };
      const base = `/api/sessions/${sessionId}`;
      if (sessionId?.startsWith(`${spaceId}-`)) {
        if (path === base) return json({ session, space });
        const submitted = observed.prompts.at(-1)!;
        const id = `private-turn-${observed.prompts.length}`;
        const userText = submitted.content[0].text;
        const direct = !userText.startsWith("{");
        const target = direct ? "" : JSON.parse(userText).deliveryPath;
        const turn = {
          id,
          sessionId,
          userUuid,
          status: "completed",
          executionKind: "agent",
          sequence: 1,
          userText,
          assistantText: question,
        };
        if (isPrompt) {
          if (!direct && !["missing", "answer"].includes(fault))
            files.set(
              target,
              fault === "blank"
                ? " "
                : fault === "large"
                  ? "a".repeat(2 * 1024 * 1024 + 1)
                  : fault === "private"
                    ? target
                    : document,
            );
          return json({
            mode: "immediate",
            session,
            turn: {
              ...turn,
              meta: direct || fault === "start-chat" ? { mode: "chat" } : null,
              sessionId: fault === "misrouted" ? "other" : sessionId,
            },
          });
        }
        if (path === `${base}/turns/${id}`)
          return json({
            session,
            turn: {
              ...turn,
              id: fault === "other-turn" ? "stale" : id,
              status: fault === "unfinished" ? "running" : "completed",
              meta: fault === "end-chat" ? { mode: "chat" } : null,
              userText: fault === "mismatch" ? "unrelated" : userText,
              intermediateSummary: {
                toolCallCount: fault === "no-tools" || fault === "answer" ? 0 : 2,
              },
              assistantContent: [
                { type: "tool_result", text: "RAW OUTPUT" },
                {
                  type: "text",
                  text:
                    fault === "answer" || fault === "end-chat"
                      ? `[answer] ${question}`
                      : `Saved! ${target} ${fakeCard}`,
                },
              ],
            },
          });
        if (path === `${base}/files`)
          return json({
            sessionId,
            files: [
              {
                path: fault === "other-bot" ? target.replace("bots/pm/", "bots/cos/") : target,
                kinds: ["write"],
                lastTurnSequence: 1,
                lastTurnId: fault === "stale" ? "previous" : id,
              },
            ],
          });
      }
      observed.unexpected.push(path);
      return new Response(null, { status: 404 });
    },
  });
  cleanups.push(async () => {
    await upstream.stop(true);
    rmSync(dir, { recursive: true, force: true });
    expect(observed.unexpected).toBeEmpty();
  });
  function start(integration = "agent") {
    const { app, service, close } = createApiRuntime({
      ...env,
      COBO_DB_PATH: dbPath,
      COBO_INTEGRATION: integration,
      COHUB_BASE_URL: upstream.url.origin,
    });
    const { db, auth } = service;
    const principals = new Map(
      ["alice", "bob"].map((name) => {
        const profile = {
          logtoSub: name,
          cohubUserId: name,
          displayName: name,
          avatarUrl: null,
          email: null,
        };
        registerUser(db, profile);
        return [name, { ...findUser(db, profile)!, accessToken: `fixture-${name}` }];
      }),
    );
    spyOn(auth, "readPrincipal").mockImplementation(
      async (req) => principals.get(req.headers.get("cookie")!) ?? null,
    );
    spyOn(auth, "hasSession").mockReturnValue(true);
    const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
    const stop = async () => {
      await api.stop(true);
      await close();
    };
    cleanups.push(stop);
    const client = (name: string, origin = env.COBO_ORIGIN) =>
      createCoboClient({
        origin: api.url.origin,
        fetch: (url, init) => {
          const headers = new Headers(init.headers);
          headers.set("cookie", name);
          if (origin) headers.set("origin", origin);
          return fetch(url, { ...init, headers });
        },
      });
    return {
      alice: client("alice"),
      bob: client("bob"),
      client,
      db,
      app,
      stop: async () => {
        cleanups.pop();
        await stop();
      },
    };
  }
  return { start, observed, files };
}

async function finish(client: CoboClient, initial: WorkbenchSnapshot) {
  for await (const state of client.watch(initial, AbortSignal.timeout(2000)))
    if (!state.thread.some((item) => item.status === "streaming")) return state;
  throw new Error("No terminal event");
}

test("agent requires Logto and separate platform and deployment identities; no callback surface", async () => {
  for (const patch of [
    { COBO_AUTH_MODE: "dev", NODE_ENV: "test" },
    { COBO_PLATFORM_MOD_SPACE_ID: "" },
    { COHUB_SPACE_ID: "" },
    { COHUB_SPACE_ID: "extension" },
  ])
    expect(() => createApiRuntime({ ...env, ...patch })).toThrow();
  const { app, close, service } = createApiRuntime({
    ...env,
    COHUB_EXECUTION_SIGNING_KEY: "ignored",
  });
  cleanups.push(close);
  expect(service.auth.readExecution(new Request(env.COBO_ORIGIN))).toBeNull();
  for (const path of [
    "internal/agent/artifact",
    "internal/agent/bot-tell",
    "webhooks/triggers/x",
    "memory",
    "bots/pm/memory",
    "loops",
  ])
    expect((await app.request(`/api/${path}`, { method: "POST" })).status).toBe(404);
});

test("upgrade and rollback retain bindings and history; consent also gates old decisions", async () => {
  const { start, observed } = fixture();
  const old = start("direct");
  const before = await finish(
    old.alice,
    await old.alice.sendMessage({ text: "Scope?", botId: "pm" }),
  );
  const { messageId, blockId } = before.decisions[0];
  const action = { type: "decision.resolve", messageId, blockId, optionId: "yes" } as const;
  const owner = before.viewer.id;
  await old.stop();
  const { alice, bob, client, stop } = start();
  const initial = await alice.workbench();
  expect(initial.agent).toBeTrue();
  expect(initial.thread).toEqual(before.thread);
  expect(initial.viewer.id).toBe(owner);
  await expect(alice.interact(action)).rejects.toMatchObject({ status: 403 });
  await expect(alice.sendMessage({ text: "old page" })).rejects.toMatchObject({ status: 403 });
  await expect(alice.interact(action, (await bob.workbench()).viewer.id)).rejects.toMatchObject({
    status: 403,
  });
  for (const origin of ["", "https://other.invalid"])
    await expect(client("alice", origin).interact(action, owner)).rejects.toMatchObject({
      status: 403,
    });
  expect(observed.mounts).toBeEmpty();
  expect(observed.commands).toBeEmpty();
  expect((await alice.workbench()).decisions[0].status).toBe("pending");
  const result = await finish(alice, await alice.interact(action, owner));
  expect(result.decisions[0].status).toBe("resolved");
  expect(result.artifacts).toHaveLength(1);
  expect(observed.prompts[1].sessionId).toBe(observed.prompts[0].sessionId);
  await expect(alice.interact(action)).rejects.toMatchObject({ status: 403 });
  await stop();
  const rollback = start("direct");
  const restored = await rollback.alice.workbench();
  expect(restored.chatOnly).toBeTrue();
  expect(restored.thread).toEqual(result.thread);
  expect(observed.creates).toHaveLength(2);
  expect(observed.sessions).toBe(4);
});

test("installation is opt-in, non-destructive, idle-only, verified and retryable", async () => {
  const { start, observed } = fixture();
  const { alice, db } = start();
  for (const fault of ["host", "foreign"]) {
    observed.fault = fault;
    await expect(alice.workbench()).rejects.toThrow();
    expect(db.select().from(assistants).all()).toBeEmpty();
  }
  observed.fault = "";
  const initial = await alice.workbench();
  const submit = () => alice.sendMessage({ text: "make file" }, initial.viewer.id);
  for (const fault of ["foreign", "session", "conflict", "active", "busy", "denied", "old"]) {
    observed.fault = fault;
    await expect(submit()).rejects.toThrow();
    expect(observed.mounts).toBeEmpty();
  }
  for (const fault of ["not-mounted", "probe", "disabled"]) {
    observed.fault = fault;
    await expect(submit()).rejects.toThrow();
    expect(observed.prompts).toBeEmpty();
  }
  observed.fault = "";
  const result = await finish(alice, await submit());
  expect(result.artifacts).toHaveLength(1);
  expect(observed.mounts).toHaveLength(2);
  expect(observed.commands).toHaveLength(2);
  expect(observed.commands[0]).toContain("grep -Fq cobo-delivery-v1 /mods/cobo/AGENTS.md");
  expect(observed.commands[0]).toContain("/mods/cobo/.cohub/APPEND_SYSTEM.md");
  expect(observed.commands[0]).toContain("/mods/cobo/.agents/skills/cobo-delivery/SKILL.md");
});

test("one read-only mount serves PM, CoS and later teammates; only verified bytes reach their owner", async () => {
  const { start, observed, files } = fixture();
  const { alice, bob, db } = start();
  const initial = await alice.workbench();
  expect(initial.bots?.[1].starters[0]).toContain("Markdown");
  const { viewer } = await alice.updatePreferences({ locale: "en" });
  await alice.updateBot("pm", { instructions: "Test retries" });
  for (const botId of ["pm", "cos", "editor"]) {
    if (botId === "editor")
      await alice.createBot({
        slug: botId,
        name: "Editor",
        role: "Writer",
        instructions: "Edit",
        antiJobs: "No publishing",
        avatar: "mint",
      });
    const bot = (await alice.workbench()).bots!.find((item) => item.slug === botId)!;
    const text = bot.starters[0];
    expect(text).toContain("Markdown");
    const state = await finish(alice, await alice.sendMessage({ text, botId }, viewer.id));
    const prompt = observed.prompts.at(-1)!;
    expect(prompt).toMatchObject({ mode: "agent", accessMode: "full_access", harness: "cohub" });
    expect(prompt).not.toHaveProperty("systemPrompt");
    expect(prompt).not.toHaveProperty("env");
    const task = JSON.parse(prompt.content[0].text);
    expect(task).toMatchObject({
      bot: { slug: botId, instructions: bot.instructions, antiJobs: bot.antiJobs },
      task: text,
    });
    expect(task.deliveryPath).toMatch(
      new RegExp(`^bots/${botId}/deliverables/[a-f0-9-]{36}/${botId}-[0-9-]+\\.md$`),
    );
    expect(JSON.stringify(state)).not.toMatch(
      /RAW OUTPUT|personal-alice|private-turn|deliverables\/|untrusted/,
    );
    const item = state.thread.at(-1)!;
    const part = item.parts[0];
    if (part?.type !== "interaction" || part.spec.component.kind !== "artifact")
      throw new Error(JSON.stringify(item));
    const input = {
      type: "artifact.open",
      messageId: item.id,
      blockId: part.blockId,
      artifactId: part.spec.component.artifactId,
    } as const;
    const preview = await alice.previewArtifact(input);
    expect(preview.headers.get("x-cobo-preview")).toBe("markdown");
    expect(await preview.text()).toBe(document);
    const download = await alice.downloadArtifact(input);
    expect(download.headers.get("content-disposition")).toContain(`${botId}-`);
    expect(await download.text()).toBe(document);
    await expect(bob.downloadArtifact(input)).rejects.toMatchObject({ status: 404 });
    await expect(
      alice.previewArtifact({ ...input, messageId: state.thread[0].id }),
    ).rejects.toMatchObject({ status: 404 });
    files.set(task.deliveryPath, "Changed later");
    await expect(alice.downloadArtifact(input)).rejects.toMatchObject({ status: 409 });
  }
  expect(observed.creates).toEqual([
    { name: "Cobo", mods: [] },
    { name: "Cobo", mods: [] },
  ]);
  expect(observed.mounts).toEqual([{ mountSlug: "cobo", modSpaceId: "extension" }]);
  expect(observed.commands).toHaveLength(3);
  expect(new Set(observed.prompts.map((p) => p.sessionId)).size).toBe(3);
  expect(
    db
      .select()
      .from(bots)
      .all()
      .every((row) => !row.memorySessionId),
  ).toBeTrue();
});

test("unverified turns, false success, missing write evidence and unsafe bytes never create a card", async () => {
  const { start, observed } = fixture();
  const { alice } = start();
  const owner = (await alice.workbench()).viewer.id;
  const submit = async () =>
    finish(alice, await alice.sendMessage({ text: "Write a spec", botId: "pm" }, owner));
  for (const fault of [
    "start-chat",
    "end-chat",
    "misrouted",
    "other-turn",
    "unfinished",
    "mismatch",
    "no-tools",
    "other-bot",
    "stale",
    "missing",
    "link",
    "blank",
    "large",
    "private",
  ]) {
    observed.fault = fault;
    const state = await submit();
    expect(state.artifacts, fault).toBeEmpty();
    expect(state.thread.at(-1), fault).toMatchObject({ status: "failed", parts: [] });
    if (fault === "stale") expect(observed.reads).toBeEmpty();
  }
  observed.fault = "answer";
  const state = await finish(alice, await alice.sendMessage({ text: "What do we need?" }, owner));
  expect(state.decisions).toHaveLength(1);
  expect(state.artifacts).toBeEmpty();
  expect(state.thread.at(-1)?.status).toBe("complete");
  expect(JSON.stringify(state)).not.toContain("[answer]");
  observed.fault = "preexisting";
  const count = observed.prompts.length;
  expect((await submit()).thread.at(-1)?.status).toBe("failed");
  expect(observed.prompts).toHaveLength(count);
});
