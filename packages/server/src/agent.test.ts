import { afterEach, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkbenchSnapshot } from "@cobo/protocol";
import { eq } from "drizzle-orm";
import { createCoboClient, type CoboClient } from "../../sdk/src";
import { coreMemory } from "./agent-memory";
import { findUser, registerUser } from "./auth/users";
import { assistants, bots, messages } from "./db";
import { createApiRuntime } from "./index";
import { botProfiles, digest, forBot } from "./team";
import { addMessage } from "./thread";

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
const publicJson = JSON.stringify({ shared: ["book"], personal: ["music"] });
const brandGuide = "# Cohub\n\n使用 Cohub。Try Cohub.";
const json = Response.json;

type Prompt = { sessionId: string; content: { text: string }[] };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "agent-"));
  const dbPath = join(dir, "test.sqlite");
  const observed = {
    fault: "",
    filename: "",
    response: "[file]",
    probeOutput: "",
    probeResult: undefined as Record<string, unknown> | undefined,
    mount: { id: "mounted", updatedAt: null as string | null },
    writes: [] as string[],
    sessions: 0,
    creates: [] as unknown[],
    mounts: [] as unknown[],
    commands: [] as string[],
    prompts: [] as Prompt[],
    passes: [] as Prompt[],
    memorySessions: new Set<string>(),
    reads: [] as string[],
    requests: [] as string[],
    mountRead: undefined as PromiseWithResolvers<void> | undefined,
    unexpected: [] as string[],
    verifying: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  };
  const mounted = new Set<string>();
  const files = new Map<string, string>();
  function writeTarget(target: string) {
    const { fault } = observed;
    if (fault === "missing") return;
    files.set(
      target,
      fault === "blank"
        ? " "
        : fault === "large"
          ? "a".repeat(2 * 1024 * 1024 + 1)
          : fault === "brand" || fault === "unreadable"
            ? brandGuide
            : target.endsWith(".json")
              ? publicJson
              : document,
    );
  }
  const managedFile = /^(?:memory\/cobo\.json|bots\/[a-z0-9-]+\/(?:memory\/cobo\.json|ROLE\.md))$/;
  const notes = new Map<string, { content: string; mtimeMs: number; size: number }>();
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
      observed.requests.push(
        `${req.method} ${path}${body?.paths ? ` ${[...body.paths].sort().join(" ")}` : ""}`,
      );
      if (path === `${root}/fs/files` && req.method === "POST") {
        const files = [],
          errors = [];
        for (const name of body.paths) {
          if (!managedFile.test(name)) observed.unexpected.push(name);
          const note = notes.get(`${spaceId}/${name}`);
          if (note) files.push({ path: name, encoding: "utf-8", ...note });
          else
            errors.push({
              path: name,
              status: 404,
              code: "path_not_found",
              message: "Missing memory",
            });
        }
        return json({ files, errors });
      }
      if (req.method !== "GET") observed.writes.push(path);
      if (path === "/api/spaces") {
        observed.creates.push(body);
        return json({ space });
      }
      if (path === root) return json(space);
      if (path === `${root}/sessions`) {
        if (req.method === "POST") {
          const id = `${spaceId}-${++observed.sessions}`;
          if (body.title === "Cobo Memory") observed.memorySessions.add(id);
          return json({
            session: { id, spaceId, userUuid, lastMessageAt: new Date().toISOString() },
          });
        }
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
      if (path === "/api/spaces/extension/checkpoints/latest/fs/file") {
        if (fault === "denied") return new Response(null, { status: 403 });
        const name = params.get("path");
        let content: string;
        if (name === "AGENTS.md")
          content =
            fault === "old"
              ? "cobo-delivery-v1"
              : "cobo-delivery-v1 cobo-delivery-v2 cobo-delivery-v3";
        else if (name === ".agents/SYSTEM.md" && fault !== "missing-system")
          content = fault === "empty-system" ? "" : "Personal Agent\n";
        else return json({ code: "path_not_found" }, { status: 404 });
        return json({ path: name, encoding: "utf-8", content, size: content.length, mtimeMs: 1 });
      }
      if (path === `${root}/mods`) {
        if (req.method === "POST") {
          observed.mounts.push(body);
          if (fault !== "not-mounted") mounted.add(spaceId);
          return json({ ok: true });
        }
        observed.mountRead?.resolve();
        const mod = {
          ...observed.mount,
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
        if (fault === "probe-denied") return new Response("private failure", { status: 403 });
        return json({ taskRunId: `check-${userUuid}` });
      }
      if (path === `/api/tasks/check-${userUuid}`)
        return json({
          run: {
            id: `check-${userUuid}`,
            spaceId,
            status: fault === "probe-failed" ? "failed" : "completed",
            errorMessage: fault === "probe-error" ? "setup failed" : null,
            result:
              fault === "probe-legacy"
                ? undefined
                : (observed.probeResult ?? {
                    ok: fault !== "probe",
                    output: observed.probeOutput,
                    content: [],
                    exitCode: fault === "probe" ? 1 : 0,
                    truncated: false,
                    durationMs: 12,
                    termination: { reason: "exited", exitCode: fault === "probe" ? 1 : 0 },
                    outputTruncated: false,
                  }),
          },
        });
      if (path === `${root}/fs/file`) {
        const write = req.method === "PUT" ? await req.json() : null;
        const name = write?.path ?? params.get("path");
        if (!managedFile.test(name)) observed.unexpected.push(name);
        const key = `${spaceId}/${name}`;
        const old = notes.get(key);
        if (write) {
          if (old?.mtimeMs !== write.expected?.mtimeMs || old?.size !== write.expected?.size)
            return json({ code: "version_conflict" }, { status: 409 });
          if (fault === "dropped-role" && name.endsWith("/ROLE.md")) return json({ ok: true });
          notes.set(key, {
            content: write.content,
            size: Buffer.byteLength(write.content),
            mtimeMs: (old?.mtimeMs ?? 0) + 1,
          });
        }
        const note = notes.get(key);
        return note
          ? json({ path: name, encoding: "utf-8", ...note })
          : json({ code: "path_not_found" }, { status: 404 });
      }
      if (path === `${root}/fs/stat` || path === `${root}/fs/download`) {
        const target = params.get("path")!;
        const content = files.get(target) ?? (fault === "preexisting" ? "old" : undefined);
        if (content === undefined) return json({ code: "path_not_found" }, { status: 404 });
        if (path.endsWith("/stat"))
          return json({
            path: target,
            type: fault === "link" ? "symlink" : "file",
            size: Buffer.byteLength(content),
          });
        observed.reads.push(target);
        if (fault === "unreadable") return new Response(null, { status: 403 });
        if (fault === "invalid-utf8") return new Response(new Uint8Array([255]));
        if (fault === "nul") return new Response("A\0B");
        return new Response(content);
      }
      const isPrompt = path === `${root}/prompt`;
      const sessionId = isPrompt ? body.sessionId : path.split("/")[3];
      const session = {
        id: sessionId,
        spaceId: fault === "session" ? "other" : spaceId,
        userUuid,
        lastMessageAt: new Date().toISOString(),
      };
      const base = `/api/sessions/${sessionId}`;
      if (sessionId?.startsWith(`${spaceId}-`)) {
        if (path === base) {
          await observed.mountRead?.promise;
          return json({ session, space });
        }
        if (path === `${base}/turns/index`) return json({ session, turns: [], hasMore: false });
        if (observed.memorySessions.has(sessionId)) {
          if (isPrompt) observed.passes.push(body);
          const prompt = observed.passes.findLast((p) => p.sessionId === sessionId)!;
          const id = `pass-${observed.passes.indexOf(prompt) + 1}`;
          if (isPrompt || path === `${base}/turns/${id}`)
            return json({
              mode: "immediate",
              session,
              turn: {
                id,
                sessionId,
                userUuid,
                status: "completed",
                executionKind: "agent",
                userText: prompt.content[0].text,
                assistantText: '{"ops":[]}',
                intermediateSummary: { toolCallCount: 0 },
              },
            });
        }
        if (isPrompt) observed.prompts.push(body);
        const submitted = observed.prompts.at(-1)!;
        const id = `private-turn-${observed.prompts.length}`;
        const userText = submitted.content[0].text;
        const direct = !userText.startsWith("{");
        const task = direct ? null : JSON.parse(userText);
        const target = direct
          ? ""
          : (task.deliveryPath ??
            `${task.outputDir}/${observed.filename || `${task.bot?.slug ?? task.outputDir.split("/")[1]}-inbox.md`}`);
        const inline = ["answer", "chat", "readonly", "scratch"].includes(fault);
        const turn = {
          id,
          sessionId,
          userUuid,
          status: "completed",
          executionKind: "agent",
          sequence: 1,
          userContent: [{ type: "text", text: userText }],
          userText: userText.replace(/\s+/g, " ").trim(),
          assistantText: question,
        };
        if (isPrompt) {
          if (!direct && !inline) writeTarget(target);
          return json({
            mode: "immediate",
            session,
            turn: {
              ...turn,
              status: fault === "hold" || fault === "failed" ? "running" : "completed",
              meta: direct || fault === "start-chat" ? { mode: "chat" } : null,
              sessionId: fault === "misrouted" ? "other" : sessionId,
            },
          });
        }
        if (path === `${base}/turns/${id}` && fault === "hold") {
          observed.verifying.resolve();
          await observed.release.promise;
        }
        if (path === `${base}/turns/${id}`)
          return json({
            session,
            turn: {
              ...turn,
              id: fault === "other-turn" ? "stale" : id,
              status:
                fault === "unfinished" ? "running" : fault === "failed" ? "failed" : "completed",
              meta: fault === "end-chat" ? { mode: "chat" } : null,
              userUuid: fault === "other-user" ? "bob" : userUuid,
              executionKind: fault === "note" ? "note" : "agent",
              userText: fault === "mismatch" ? "unrelated" : turn.userText,
              userContent:
                fault === "raw-mismatch"
                  ? [{ type: "text", text: `${userText} ` }]
                  : turn.userContent,
              intermediateSummary: {
                toolCallCount: ["no-tools", "answer", "chat"].includes(fault) ? 0 : 2,
              },
              assistantContent: [
                { type: "tool_result", text: "RAW OUTPUT" },
                {
                  type: "text",
                  text:
                    fault === "answer" || fault === "end-chat"
                      ? `[answer] ${question}`
                      : fault === "recheck"
                        ? `Saved! ${target} ${fakeCard}${question}`
                        : observed.response,
                },
              ],
            },
          });
        if (path === `${base}/files`)
          return json({
            sessionId: fault === "file-session" ? "elsewhere" : sessionId,
            files: [
              ...(fault === "scratch" || fault === "with-scratch"
                ? [{ path: "scratch.txt", kinds: ["write"], lastTurnId: id, lastTurnSequence: 1 }]
                : []),
              ...(fault === "multiple"
                ? [
                    {
                      path: `${task.outputDir}/another.md`,
                      kinds: ["write"],
                      lastTurnId: id,
                      lastTurnSequence: 1,
                    },
                  ]
                : []),
              ...(!inline
                ? [
                    {
                      path:
                        fault === "other-bot"
                          ? target.replace("bots/pm/", "bots/cos/")
                          : fault === "other-dir"
                            ? target.replace(`${task.outputDir}/`, `${task.outputDir}2/`)
                            : target,
                      kinds: [fault === "read-only" ? "read" : "write"],
                      lastTurnSequence: fault === "wrong-sequence" ? 2 : 1,
                      lastTurnId: fault === "stale" ? "previous" : id,
                    },
                  ]
                : []),
            ],
          });
      }
      observed.unexpected.push(path);
      return new Response(null, { status: 404 });
    },
  });
  cleanups.push(async () => {
    observed.mountRead?.resolve();
    observed.release.resolve();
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
    // Seed both sides of a pre-CLI failed file delivery, including the exact v2 prompt hash.
    const historical = (text: string, botId = "pm") =>
      service.run(principals.get("alice")!, (workspace) => {
        const ctx = forBot(workspace, botId);
        const { slug, name, role, instructions, antiJobs } = botProfiles(
          db,
          ctx.userId,
          "agent",
        ).find((member) => member.slug === botId)!;
        const outputDir = `bots/${slug}/deliverables/${crypto.randomUUID()}`;
        const memory = coreMemory(ctx);
        const source = JSON.stringify({
          bot: { slug, name, role, instructions, antiJobs },
          task: text,
          outputDir,
          memory: memory.shared.length || memory.personal.length ? memory : undefined,
        });
        observed.prompts.push({ sessionId: ctx.mainSessionId, content: [{ text: source }] });
        const id = `private-turn-${observed.prompts.length}`;
        writeTarget(`${outputDir}/${observed.filename || `${botId}-inbox.md`}`);
        addMessage(ctx, "user", [{ type: "markdown", text }], id);
        const item = addMessage(ctx, "assistant", [], id);
        db.update(messages)
          .set({
            agentPromptHash: digest(source),
            itemJson: { ...item, status: "failed", canRecheck: true },
          })
          .where(eq(messages.id, item.id))
          .run();
        return ctx.feed.snapshot();
      });
    return {
      historical,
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
  return { start, observed, files, notes };
}

async function finish(client: CoboClient, initial: WorkbenchSnapshot) {
  for await (const state of client.watch(initial, AbortSignal.timeout(2000)))
    if (!state.thread.some((item) => item.status === "streaming")) return state;
  throw new Error("No terminal event");
}

test("agent requires Logto and separate identities; no legacy callbacks or unauthenticated changes", async () => {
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
  for (const path of ["internal/agent/artifact", "internal/agent/bot-tell"])
    expect((await app.request(`/api/${path}`, { method: "POST" })).status).toBe(404);
  for (const path of ["internal/cli/say", "webhooks/triggers/x"]) {
    const response = await app.request(`/api/${path}`, { method: "POST" });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
  }
  for (const path of ["memory", "bots/pm/memory", "loops"]) {
    expect((await app.request(`/api/${path}`, { method: "POST" })).status).toBe(403);
    expect(
      (await app.request(`/api/${path}`, { method: "POST", headers: { origin: env.COBO_ORIGIN } }))
        .status,
    ).toBe(401);
  }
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
  expect(result.artifacts).toBeEmpty();
  expect(result.thread.at(-1)).toMatchObject({ role: "user", status: "complete" });
  expect(observed.prompts[1].sessionId).toBe(observed.prompts[0].sessionId);
  await expect(alice.interact(action)).rejects.toMatchObject({ status: 403 });
  await stop();
  const rollback = start("direct");
  const restored = await rollback.alice.workbench();
  expect(restored.chatOnly).toBeTrue();
  expect(restored.thread).toEqual(result.thread);
  expect(observed.creates).toHaveLength(2);
  expect(observed.sessions).toBe(8);
  expect(observed.memorySessions.size).toBe(4);
  expect(restored.memory).toEqual([]);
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
  for (const fault of ["missing-system", "empty-system"]) {
    observed.fault = fault;
    await expect(submit()).rejects.toMatchObject({ status: 403 });
    expect(observed.mounts).toBeEmpty();
    expect(observed.commands).toBeEmpty();
  }
  for (const fault of ["not-mounted", "probe", "disabled"]) {
    observed.fault = fault;
    await expect(submit()).rejects.toThrow();
    expect(observed.prompts).toBeEmpty();
  }
  observed.fault = "";
  const result = await finish(alice, await submit());
  expect(result.artifacts).toBeEmpty();
  expect(result.thread).toMatchObject([{ role: "user", status: "complete" }]);
  expect(observed.mounts).toHaveLength(2);
  expect(observed.commands).toHaveLength(2);
  expect(observed.commands[0]).toContain("cobo-delivery-v3");
  for (const command of observed.commands)
    expect(command).toContain(
      [
        "test -f /mods/cobo/.agents/SYSTEM.md",
        "test ! -L /mods/cobo/.agents/SYSTEM.md",
        "test -s /mods/cobo/.agents/SYSTEM.md",
        "/bin/bash /mods/cobo/.cohub/setup.sh",
        "test ! -L /workspace/.agents",
        "test -f /workspace/.agents/SYSTEM.md",
        "test ! -L /workspace/.agents/SYSTEM.md",
        "cmp -s /mods/cobo/.agents/SYSTEM.md /workspace/.agents/SYSTEM.md",
      ].join(" && "),
    );
  expect(observed.commands[0]).toContain("command -v cobo");
  expect(observed.commands[0]).toContain("cobo --help");
  expect(observed.commands[0]).toContain("/mods/cobo/AGENTS.md");
  expect(observed.commands[0]).toContain("/mods/cobo/.cohub/APPEND_SYSTEM.md");
  expect(observed.commands[0]).toContain("/mods/cobo/.agents/skills/cobo-delivery/SKILL.md");
  expect(observed.commands[0]).toContain("test -r /mods/cobo/tools/cobo.ts");
  expect(observed.commands[0]).toContain("grep -Fq cobo-memory-v1 /mods/cobo/tools/cobo.ts");
  expect(observed.commands[0]).toContain("test -r /mods/cobo/tools/memory-state.ts");
  expect(observed.commands[0]).toContain(
    "grep -Fq cobo-memory-v1 /mods/cobo/.agents/skills/cobo-memory/SKILL.md",
  );
});

test("the actual preflight isolates setup output and reads the Mod with a system grep", async () => {
  const { start, observed } = fixture();
  const { alice } = start();
  await finish(
    alice,
    await alice.sendMessage({ text: "Start" }, (await alice.workbench()).viewer.id),
  );
  const home = mkdtempSync(join(tmpdir(), "cobo-probe-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const mod = join(home, "mod");
  cpSync(join(import.meta.dir, "../../cobo-cli/platform-mod"), mod, { recursive: true });
  const marker = "cobo-context-delta-v1";
  const guide = join(mod, "AGENTS.md");
  writeFileSync(guide, readFileSync(guide, "utf8").replaceAll(marker, "legacy"));
  const command = observed.commands[0]
    .replaceAll("/mods/cobo", '"$MOD"')
    .replaceAll("/home/node", '"$HOME"')
    .replaceAll("/workspace", '"$PWD"');
  function probe(code = 0) {
    const result = Bun.spawnSync(["/bin/sh", "-c", `{ ${command}; } 2>&1`], {
      cwd: home,
      env: { HOME: home, MOD: mod, PATH: `${home}/.local/bin:${process.env.PATH}` },
    });
    expect(result.exitCode).toBe(code);
    return result.stdout.toString();
  }
  expect(probe()).toBe("");
  writeFileSync(join(home, ".local/bin/grep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const setup = join(mod, ".cohub/setup.sh");
  const original = readFileSync(setup, "utf8");
  writeFileSync(setup, `echo ${marker} >&2\n${original}`);
  expect(probe()).toBe("");
  writeFileSync(setup, `echo ${marker}\n${original}`);
  const cmp = join(home, ".local/bin/cmp");
  writeFileSync(cmp, `#!/bin/sh\necho ${marker} >&2\ncommand -p cmp "$@"\n`, { mode: 0o755 });
  const cli = join(mod, "tools/cli.ts");
  appendFileSync(cli, `\nconsole.error("${marker}");\n`);
  expect(probe()).toBe("");
  appendFileSync(guide, `\n${marker}\n`);
  expect(probe()).toBe(`${marker}\n`);
  writeFileSync(cli, `console.error("${marker}"); process.exit(7);`);
  expect(probe(7)).toBe("");
  writeFileSync(cmp, "#!/bin/sh\nexit 8\n");
  expect(probe(8)).toBe("");
  const system = join(home, ".agents/SYSTEM.md");
  writeFileSync(system, "handwritten");
  expect(probe(1)).toBe("");
  expect(readFileSync(system, "utf8")).toBe("handwritten");
});

test("failed probes log only a fixed category without changing the public error", async () => {
  const { start, observed } = fixture();
  const { alice } = start();
  const initial = await alice.workbench();
  const submit = () => alice.sendMessage({ text: "private message" }, initial.viewer.id);
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    observed.probeResult = {
      exitCode: 1,
      output: "cobo-context-delta-v1\n",
      stderr: "private output",
    };
    await expect(submit()).rejects.toMatchObject({
      status: 503,
      code: "unavailable",
      message: "unavailable",
    });
    expect(log.mock.calls).toEqual([["cobo.agent_preflight_failed", "setup"]]);
    log.mockClear();
    observed.probeResult = undefined;
    observed.fault = "probe-denied";
    await expect(submit()).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect(log.mock.calls).toEqual([["cobo.agent_preflight_failed", "setup"]]);
    expect(observed.prompts).toBeEmpty();
    log.mockClear();
    observed.fault = "";
    await finish(alice, await submit());
    expect(log.mock.calls).toBeEmpty();
  } finally {
    log.mockRestore();
  }
});

test("one read-only mount serves PM, CoS and later teammates; only verified bytes reach their owner", async () => {
  const { start, observed, files, notes } = fixture();
  const { alice, bob, db, historical } = start();
  const initial = await alice.workbench();
  expect(initial.bots?.[1].starters[0]).not.toContain("Markdown");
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
    expect(bot.starters[0]).not.toContain("Markdown");
    const rolePath = `bots/${botId}/ROLE.md`;
    const roleFile = () => notes.get(`personal-alice/${rolePath}`)!.content;
    if (botId === "pm" || botId === "editor") expect(roleFile()).toContain(bot.instructions);
    const text = bot.starters.at(-1)!;
    expect(text).toContain("Markdown");
    const state = await finish(alice, await alice.sendMessage({ text, botId }, viewer.id));
    const prompt = observed.prompts.at(-1)!;
    expect(prompt).toMatchObject({
      mode: "agent",
      accessMode: "full_access",
      harness: "cohub",
      model: "gpt-6.3-astra",
      thinkingLevel: "high",
      contextWindow: 400000,
    });
    expect(prompt).not.toHaveProperty("systemPrompt");
    expect(prompt).not.toHaveProperty("env");
    const task = JSON.parse(prompt.content[0].text);
    for (const field of [bot.name, bot.role, bot.instructions, bot.antiJobs])
      expect(roleFile()).toContain(JSON.stringify(field).slice(1, -1));
    expect(task).toEqual({
      delivery: "cli",
      bot: { slug: botId, name: bot.name },
      rolePath,
      roleVersion: digest(roleFile()),
      statePath: `bots/${botId}/STATE.md`,
      task: text,
      outputDir: expect.stringMatching(new RegExp(`^bots/${botId}/deliverables/[a-f0-9-]{36}$`)),
    });
    expect(JSON.stringify(state)).not.toMatch(
      /RAW OUTPUT|personal-alice|private-turn|deliverables\/|untrusted/,
    );
    expect(state.thread.at(-1)).toMatchObject({ role: "user", status: "complete" });
    expect(state.artifacts.some((file) => file.botId === botId)).toBeFalse();
    const old = await historical(text, botId);
    const recovered = await alice.recheckFile(old.thread.at(-1)!.id);
    const item = recovered.thread.at(-1)!;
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
    files.set(observed.reads.at(-1)!, "Changed later");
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
      .every(
        (row) =>
          row.memorySessionId &&
          observed.memorySessions.has(row.memorySessionId) &&
          row.mainSessionId &&
          !observed.memorySessions.has(row.mainSessionId),
      ),
  ).toBeTrue();
  expect(observed.memorySessions.size).toBe(5);
  expect(observed.passes).toHaveLength(3);
  expect(new Set(observed.passes.map((p) => p.sessionId)).size).toBe(3);
  for (const pass of observed.passes) {
    expect(pass).toMatchObject({ mode: "agent", accessMode: "read_only", harness: "cohub" });
    expect(pass.content[0].text).toStartWith("Memory pass:");
  }
});

test("delta requires a verified Mod and a warm accepted context, isolated per user and Bot", async () => {
  const { start, observed } = fixture();
  const { alice, bob, stop } = start();
  observed.fault = "chat";
  const text = "  Continue\n原样保留 🚀";
  async function ask(client: CoboClient, botId = "cos") {
    const owner = (await client.workbench()).viewer.id;
    const state = await finish(client, await client.sendMessage({ text, botId }, owner));
    expect(state.thread.at(-1)).toMatchObject({ status: "complete", parts: [{ text }] });
    const raw = observed.prompts.at(-1)!.content[0].text;
    return JSON.parse(raw);
  }
  for (const output of ["", "unexpected cobo-context-delta-v1"]) {
    observed.probeOutput = output;
    expect((await ask(alice)).bot.slug).toBe("cos");
  }
  observed.probeOutput = "cobo-context-delta-v1\n";
  const full = await ask(alice);
  expect(full.bot.slug).toBe("cos");
  expect(observed.commands.at(-1)).toContain("grep -Fq cobo-context-delta-v1 /mods/cobo/AGENTS.md");
  const delta = await ask(alice);
  expect(delta).toEqual({
    delivery: "cli",
    task: text,
    outputDir: expect.stringMatching(/^bots\/cos\/deliverables\/[a-f0-9-]{36}$/),
  });
  expect(delta.outputDir).not.toBe(full.outputDir);
  expect((await ask(alice, "pm")).bot.slug).toBe("pm");
  expect((await ask(bob)).bot.slug).toBe("cos");
  expect(await ask(alice)).not.toHaveProperty("bot");
  await stop();
  const next = start();
  expect((await ask(next.alice)).bot.slug).toBe("cos");
  expect(await ask(next.alice)).not.toHaveProperty("bot");
  observed.probeOutput = "";
  expect((await ask(next.alice)).bot.slug).toBe("cos");
});

test("SDK command output and legacy stdout require exact, complete and consistent delta evidence", async () => {
  const { start, observed } = fixture();
  const { alice } = start();
  const owner = (await alice.workbench()).viewer.id;
  const marker = "cobo-context-delta-v1";
  observed.fault = "chat";
  observed.probeOutput = `${marker}\n`;
  async function full() {
    const state = await finish(alice, await alice.sendMessage({ text: "Next?" }, owner));
    expect(state.thread.at(-1)?.status).toBe("complete");
    return "bot" in JSON.parse(observed.prompts.at(-1)!.content[0].text);
  }
  expect(await full()).toBeTrue();
  expect(await full()).toBeFalse();
  for (const evidence of [
    { output: marker },
    { stdout: marker, stderr: "private output" },
    { stdout: `${marker}\n` },
    { output: marker, stdout: marker },
    { output: marker, termination: null },
  ]) {
    observed.probeResult = { exitCode: 0, ...evidence };
    expect(await full()).toBeFalse();
  }
  for (const evidence of [
    { stderr: marker },
    { output: ` ${marker}` },
    { output: `${marker}\n\n` },
    { stdout: `${marker}\r\n` },
    { stdout: `${marker} ` },
    { output: `${marker}\n`, stdout: marker },
    { output: marker, stdout: "" },
    { output: null, stdout: marker },
    { output: marker, stdout: [marker] },
    { output: marker, truncated: true },
    { output: marker, outputTruncated: true },
    { output: marker, stderr: marker },
    { output: marker, termination: { reason: "exited", exitCode: 0, outputTruncated: true } },
  ]) {
    observed.probeResult = { exitCode: 0, ...evidence };
    expect(await full()).toBeTrue();
    observed.probeResult = undefined;
    expect(await full()).toBeTrue();
  }
  observed.fault = "probe-legacy";
  expect(await full()).toBeTrue();
});

test("failed or contradictory command receipts never start the agent", async () => {
  const { start, observed } = fixture();
  const { alice } = start();
  const owner = (await alice.workbench()).viewer.id;
  const submit = () => alice.sendMessage({ text: "Start" }, owner);
  const success = { ok: true, exitCode: 0, output: "cobo-context-delta-v1\n" };
  for (const evidence of [
    {},
    { ok: false },
    { ...success, exitCode: undefined },
    { ...success, ok: false },
    { ...success, exitCode: 1 },
    { ...success, exitCode: "0" },
    { ...success, termination: "exited" },
    { ...success, termination: { reason: "exited" } },
    { ...success, termination: { reason: "exited", exitCode: 1 } },
    { ...success, termination: { reason: "timed_out", exitCode: 0 } },
    { ...success, termination: { reason: "aborted", exitCode: 0 } },
  ]) {
    observed.probeResult = evidence;
    await expect(submit()).rejects.toMatchObject({ status: 503, code: "unavailable" });
  }
  observed.probeResult = success;
  for (const fault of ["probe-failed", "probe-error"]) {
    observed.fault = fault;
    await expect(submit()).rejects.toMatchObject({ status: 503, code: "unavailable" });
  }
  expect(observed.prompts).toBeEmpty();
});

test("accepted failures can seed a delta but hashed user turns never offer file retry, even after recovery", async () => {
  const { start, observed } = fixture();
  const old = start();
  const owner = (await old.alice.workbench()).viewer.id;
  observed.probeOutput = "cobo-context-delta-v1";
  async function send(text: string, fault: string) {
    observed.fault = fault;
    const state = await finish(old.alice, await old.alice.sendMessage({ text }, owner));
    const item = state.thread.at(-1)!;
    expect(item).toMatchObject({
      role: "user",
      parts: [{ text }],
      status: fault === "chat" ? "complete" : "failed",
    });
    expect(item).not.toHaveProperty("canRecheck");
    return item;
  }
  await send("Rejected", "start-chat");
  await send("Accepted", "failed");
  const failed = await send("Delta failure", "failed");
  const last = await send("Delta success", "chat");
  expect(observed.prompts.map((p) => !!JSON.parse(p.content[0].text).bot)).toEqual([
    true,
    true,
    false,
    false,
  ]);
  for (const item of [failed, last]) {
    const row = old.db.select().from(messages).where(eq(messages.id, item.id)).get()!;
    expect(row.agentPromptHash).toMatch(/^[a-f0-9]{64}$/);
    await expect(old.alice.recheckFile(item.id)).rejects.toMatchObject({ status: 404 });
  }
  old.db
    .update(messages)
    .set({ itemJson: { ...last, status: "streaming" } })
    .where(eq(messages.id, last.id))
    .run();
  await old.stop();
  observed.fault = "failed";
  const { alice, db } = start();
  const initial = await alice.workbench();
  const restored =
    initial.thread.at(-1)?.status === "streaming" ? await finish(alice, initial) : initial;
  expect(restored.thread.at(-1)).toEqual({ ...last, status: "failed" });
  db.update(messages)
    .set({ itemJson: { ...last, status: "failed", parts: [], canRecheck: true } })
    .where(eq(messages.id, last.id))
    .run();
  expect((await alice.workbench()).thread.at(-1)).not.toHaveProperty("canRecheck");
  await expect(alice.recheckFile(last.id)).rejects.toMatchObject({ status: 404 });
  expect(observed.reads).toBeEmpty();
});

test("only changes to the transmitted shared and personal hints refresh the full context", async () => {
  const { start, observed } = fixture();
  const { alice } = start();
  observed.fault = "chat";
  observed.probeOutput = "cobo-context-delta-v1";
  const owner = (await alice.workbench()).viewer.id;
  async function ask() {
    await finish(alice, await alice.sendMessage({ text: "Next?" }, owner));
    return JSON.parse(observed.prompts.at(-1)!.content[0].text);
  }
  expect(await ask()).toHaveProperty("roleVersion");
  await alice.addMemory({ text: "中".repeat(150) });
  expect(await ask()).not.toHaveProperty("bot");
  const shared = await alice.addMemory({ text: "Use Markdown" });
  const id = shared.memory.find((item) => item.text === "Use Markdown")!.id;
  expect((await ask()).preferences).toEqual({ shared: ["Use Markdown"], personal: [] });
  expect(await ask()).not.toHaveProperty("bot");
  const personal = await alice.addMemory({ text: "中文" }, "cos");
  const own = personal.memory.find((item) => item.botId === "cos")!.id;
  expect((await ask()).preferences).toEqual({ shared: ["Use Markdown"], personal: ["中文"] });
  await alice.editMemory(own, { text: "English" }, "cos");
  expect((await ask()).preferences.personal).toEqual(["English"]);
  await alice.forgetMemory(id);
  expect((await ask()).preferences).toEqual({ shared: [], personal: ["English"] });
  await alice.forgetMemory(own, "cos");
  const cleared = await ask();
  expect(cleared).toHaveProperty("roleVersion");
  expect(cleared).not.toHaveProperty("preferences");
  expect(await ask()).not.toHaveProperty("bot");
});

test("ready messages verify the current role and all team memory in one SDK request", async () => {
  const { start, observed, notes } = fixture();
  const { alice } = start();
  const owner = (await alice.workbench()).viewer.id;
  const send = (text: string) => alice.sendMessage({ text }, owner);
  observed.fault = "failed";
  await finish(alice, await send("First"));
  const root = "/api/spaces/personal-alice";
  const session = `/api/sessions/${observed.prompts[0].sessionId}`;
  const role = notes.get("personal-alice/bots/cos/ROLE.md")!;
  const memory = notes.get("personal-alice/memory/cobo.json")!;
  observed.fault = "hold";
  for (const busy of [false, true]) {
    const text = busy ? "While busy" : "After setup";
    const entries = [{ id: "hint", text, updatedAt: 100 }];
    for (const [note, content] of [
      [role, `${role.content}\n${text}\n`],
      [memory, JSON.stringify({ ...JSON.parse(memory.content), entries })],
    ] as const)
      Object.assign(note, { content, size: Buffer.byteLength(content), mtimeMs: note.mtimeMs + 1 });
    observed.requests.length = 0;
    observed.mountRead = Promise.withResolvers<void>();
    observed.verifying = Promise.withResolvers<void>();
    const snapshot = await send(text);
    await observed.verifying.promise;
    const startTurn = observed.requests.indexOf(`GET ${root}/fs/stat`);
    expect(startTurn).toBeGreaterThan(0);
    expect(observed.requests.slice(1, 3).sort()).toEqual([`GET ${session}`, `GET ${root}/mods`]);
    expect(observed.requests[0]).toBe(`GET ${root}`);
    expect(observed.requests.slice(3, startTurn)).toEqual([
      ...(!busy ? [`POST ${root}/commands`, "GET /api/tasks/check-alice"] : []),
      `POST ${root}/fs/files bots/cos/ROLE.md bots/cos/memory/cobo.json bots/pm/memory/cobo.json memory/cobo.json`,
    ]);
    expect(snapshot.memory).toEqual(entries);
    expect(JSON.parse(observed.prompts.at(-1)!.content[0].text)).toMatchObject({
      roleVersion: digest(role.content),
      preferences: { shared: [text] },
    });
  }
  observed.release.resolve();
});

test("preflight requires a verified member role and versions local additions without changing chats", async () => {
  const { start, observed, notes } = fixture();
  observed.probeOutput = "cobo-context-delta-v1";
  const { alice } = start();
  const owner = (await alice.workbench()).viewer.id;
  const send = () => alice.sendMessage({ text: "Next?" }, owner);
  observed.fault = "dropped-role";
  await expect(send()).rejects.toThrow();
  expect(observed.prompts).toBeEmpty();
  observed.fault = "chat";
  await finish(alice, await send());
  const role = notes.get("personal-alice/bots/cos/ROLE.md")!;
  const edit = `${role.content}\nUse plain language.\n`;
  Object.assign(role, { content: edit, size: Buffer.byteLength(edit), mtimeMs: role.mtimeMs + 1 });
  await finish(alice, await send());
  const [first, next] = observed.prompts;
  expect(next.sessionId).toBe(first.sessionId);
  expect(notes.get("personal-alice/bots/cos/ROLE.md")!.content).toBe(edit);
  expect(JSON.parse(first.content[0].text).roleVersion).not.toBe(digest(edit));
  expect(JSON.parse(next.content[0].text).roleVersion).toBe(digest(edit));
  expect(next.content[0].text).not.toContain("Use plain language");
  await finish(alice, await send());
  expect(JSON.parse(observed.prompts[2].content[0].text)).not.toHaveProperty("roleVersion");
});

test("a public brand survives the task but neither agent notes nor automatic writes reach the user", async () => {
  const { start, observed } = fixture();
  const { alice } = start();
  const text = `支持一下 cohub APP。Cohub Space, cohub apps, https://cohub.live/docs\n${crypto.randomUUID()} /workspace/.agents/AGENTS.md cobo say "Bearer example"`;
  observed.fault = "chat";
  observed.response = "Cohub 使用指南已完成。";
  const state = await finish(
    alice,
    await alice.sendMessage({ text }, (await alice.workbench()).viewer.id),
  );
  expect(JSON.parse(observed.prompts[0].content[0].text).task).toBe(text);
  expect(state.thread[0].parts).toEqual([{ type: "markdown", text }]);
  expect(state.thread).toHaveLength(1);
  expect(state.thread[0].status).toBe("complete");
  expect(state.artifacts).toBeEmpty();
  observed.fault = "brand";
  const saved = await finish(alice, await alice.sendMessage({ text }, state.viewer.id));
  expect(saved.artifacts).toBeEmpty();
  expect(saved.thread).toHaveLength(2);
  expect(saved.thread.at(-1)).toMatchObject({ role: "user", status: "complete" });
  expect(observed.reads).toBeEmpty();
});

test("recheck recovers a historical file in place once, without running tasks or importing actions", async () => {
  const { start, observed, files } = fixture();
  const old = start();
  observed.fault = "unreadable";
  const failed = await old.historical("介绍   Cohub");
  const [original, reply] = failed.thread;
  await expect(old.alice.recheckFile(reply.id)).rejects.toThrow();
  expect(reply).toMatchObject({ status: "failed", canRecheck: true });
  const redacted = {
    ...original,
    parts: [{ type: "markdown" as const, text: "介绍   [private]" }],
  };
  const submitted = observed.prompts[0].content[0];
  const { bot, task, outputDir } = JSON.parse(submitted.text);
  const date = new Date(reply.createdAt).toISOString().slice(0, 10);
  const path = `${outputDir}/pm-${date}.md`;
  const envelope = { bot, task, deliveryPath: path };
  submitted.text = JSON.stringify(envelope);
  files.set(path, files.get(`${outputDir}/pm-inbox.md`)!);
  // Recreate the pre-v2 row and its original, dated SDK request.
  const { canRecheck: _, ...legacy } = reply;
  old.db
    .update(messages)
    .set({ agentPromptHash: null, itemJson: legacy })
    .where(eq(messages.id, reply.id))
    .run();
  old.db.update(messages).set({ itemJson: redacted }).where(eq(messages.id, original.id)).run();
  await old.stop();
  const { alice, bob, client, app, db } = start();
  const writes = [...observed.writes];
  const retry = () => alice.recheckFile(reply.id);
  await expect(bob.recheckFile(reply.id)).rejects.toMatchObject({ status: 404 });
  await expect(client("guest").recheckFile(reply.id)).rejects.toMatchObject({ status: 401 });
  for (const origin of ["", "https://other.invalid"])
    await expect(client("alice", origin).recheckFile(reply.id)).rejects.toMatchObject({
      status: 403,
    });
  await expect(alice.recheckFile(original.id)).rejects.toMatchObject({ status: 404 });
  const endpoint = `/api/messages/${reply.id}/recheck`;
  for (const [url, body] of [
    [`${endpoint}?path=other`, undefined],
    [endpoint, '{"path":"other"}'],
  ] as const) {
    const response = await app.request(url, {
      method: "POST",
      headers: { cookie: "alice", origin: env.COBO_ORIGIN },
      body,
    });
    expect(response.status).toBe(400);
  }
  observed.fault = "recheck";
  await expect(retry()).rejects.toMatchObject({ status: 409 });
  expect((await alice.workbench()).thread).toEqual([redacted, reply]);
  db.update(messages).set({ itemJson: original }).where(eq(messages.id, original.id)).run();
  const before = await alice.workbench();
  expect(before.thread).toEqual([original, reply]);
  const content = `${brandGuide}\nCohub Session personal-alice private-turn-1 Bearer example\n${path}`;
  files.set(path, content);
  const origin = db.select().from(messages).where(eq(messages.id, original.id)).get()!;
  db.update(messages).set({ cohubTurnId: null }).where(eq(messages.id, original.id)).run();
  await expect(retry()).rejects.toMatchObject({ status: 409 });
  db.update(messages)
    .set({ cohubTurnId: origin.cohubTurnId })
    .where(eq(messages.id, original.id))
    .run();
  for (const fault of [
    "foreign",
    "session",
    "other-user",
    "other-turn",
    "unfinished",
    "note",
    "end-chat",
    "answer",
    "mismatch",
    "raw-mismatch",
    "no-tools",
    "other-bot",
    "stale",
    "read-only",
    "wrong-sequence",
    "link",
  ]) {
    observed.fault = fault;
    await expect(retry()).rejects.toThrow();
  }
  observed.fault = "recheck";
  for (const patch of [
    { bot: { ...envelope.bot, slug: "cos" } },
    { task: "介绍 another" },
    { extra: true },
    { deliveryPath: path.replace("bots/pm/", "bots/cos/") },
    { deliveryPath: path.replace(/\/[^/]+\/pm-/, "/../pm-") },
    { deliveryPath: path.replace(/\/[^/]+\/pm-/, "/00000000-0000-0000-0000-000000000000/pm-") },
    { deliveryPath: path.replace(/\d{4}-\d\d-\d\d/, "1990-01-01") },
    { deliveryPath: `${path}.md` },
  ]) {
    submitted.text = JSON.stringify({ ...envelope, ...patch });
    files.set(JSON.parse(submitted.text).deliveryPath, content);
    await expect(retry()).rejects.toThrow();
  }
  submitted.text = JSON.stringify(envelope);
  expect(observed.reads).toEqual([`${outputDir}/pm-inbox.md`]);
  for (const unsafe of ["<interaction-json>", " ", "a".repeat(2 * 1024 * 1024 + 1)]) {
    files.set(path, unsafe);
    await expect(retry()).rejects.toThrow();
  }
  expect(await alice.workbench()).toEqual(before);
  files.set(path, content);
  const reads = observed.reads.length;
  const [recovered, duplicate] = await Promise.all([retry(), retry()]);
  expect(duplicate).toEqual(recovered);
  expect(observed.reads).toHaveLength(reads + 1);
  expect(recovered.thread).toHaveLength(2);
  expect(recovered.thread[0]).toEqual(original);
  const item = recovered.thread[1];
  expect(item).toMatchObject({
    id: reply.id,
    botId: "pm",
    createdAt: reply.createdAt,
    status: "complete",
  });
  expect(item.canRecheck).toBeUndefined();
  expect(item.parts).toHaveLength(1);
  expect(recovered.artifacts).toHaveLength(1);
  expect(recovered.decisions).toBeEmpty();
  const input = {
    type: "artifact.open",
    messageId: reply.id,
    blockId: `file-${recovered.artifacts[0].id}`,
    artifactId: recovered.artifacts[0].id,
  } as const;
  expect(await (await alice.downloadArtifact(input)).text()).toBe(content);
  files.set(path, "Changed");
  await expect(alice.downloadArtifact(input)).rejects.toMatchObject({ status: 409 });
  expect(observed.writes).toEqual(writes);
});

test("unverified turns fail without importing a reply or offering a file retry", async () => {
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
    "raw-mismatch",
  ]) {
    observed.fault = fault;
    const state = await submit();
    expect(state.artifacts, fault).toBeEmpty();
    expect(state.thread.at(-1), fault).toMatchObject({
      role: "user",
      status: "failed",
      parts: [{ text: "Write a spec" }],
    });
    expect(state.thread.at(-1)?.canRecheck).toBeUndefined();
    expect(state.thread.some((item) => item.role === "assistant")).toBeFalse();
  }
  expect(observed.reads).toBeEmpty();
  observed.fault = "answer";
  const state = await finish(alice, await alice.sendMessage({ text: "What do we need?" }, owner));
  expect(state.decisions).toBeEmpty();
  expect(state.artifacts).toBeEmpty();
  expect(state.thread.at(-1)?.status).toBe("complete");
  expect(JSON.stringify(state)).not.toContain("[answer]");
  observed.fault = "preexisting";
  const count = observed.prompts.length;
  expect((await submit()).thread.at(-1)?.status).toBe("failed");
  expect(observed.prompts).toHaveLength(count);
});

test("legacy file retries still require write evidence and safe bytes", async () => {
  const { start, observed } = fixture();
  const { alice, historical } = start();
  for (const fault of [
    "no-tools",
    "other-bot",
    "other-dir",
    "file-session",
    "multiple",
    "wrong-sequence",
    "read-only",
    "stale",
    "missing",
    "link",
    "blank",
    "large",
    "invalid-utf8",
    "nul",
  ]) {
    observed.fault = fault;
    const state = await historical("Write a spec");
    await expect(alice.recheckFile(state.thread.at(-1)!.id), fault).rejects.toThrow();
    expect((await alice.workbench()).artifacts).toBeEmpty();
    if (fault === "stale") expect(observed.reads).toBeEmpty();
  }
});

test.each([
  { label: "legacy", marker: "", mount: {}, delta: false },
  { label: "same", mount: {}, delta: true },
  { label: "changed timestamp", mount: { updatedAt: "2026-12-31T16:00:00Z" }, delta: false },
  { label: "missing timestamp", mount: { updatedAt: undefined }, delta: false },
  { label: "non-string timestamp", mount: { updatedAt: 1 }, delta: false },
  { label: "replaced", mount: { id: "another" }, delta: false },
  { label: "unknown", mount: { id: "" }, delta: false },
])("busy refresh and mount proof: $label", async ({ marker, mount, delta }) => {
  const { start, observed } = fixture();
  const { alice, db } = start();
  observed.probeOutput = marker ?? "cobo-context-delta-v1";
  Object.assign(observed, { fault: "hold", response: `PRIVATE RAW ${question}` });
  const owner = (await alice.workbench()).viewer.id;
  const initial = await alice.sendMessage({ text: "怎么排？" }, owner);
  expect(initial.thread).toMatchObject([{ role: "user", status: "streaming" }]);
  await observed.verifying.promise;
  expect((await alice.workbench()).thread).toEqual(initial.thread);
  expect(observed.prompts).toHaveLength(1);
  observed.verifying = Promise.withResolvers<void>();
  Object.assign(observed.mount, mount);
  const followup = await alice.sendMessage({ text: "Again" }, owner);
  expect(observed.mounts).toHaveLength(1);
  expect(observed.commands).toHaveLength(1);
  expect(followup.thread).toMatchObject([
    initial.thread[0],
    { role: "user", status: "streaming", parts: [{ type: "markdown", text: "Again" }] },
  ]);
  await observed.verifying.promise;
  expect(observed.prompts.map((prompt) => JSON.parse(prompt.content[0].text).task)).toEqual([
    "怎么排？",
    "Again",
  ]);
  expect(observed.prompts.map((p) => !!JSON.parse(p.content[0].text).bot)).toEqual([true, !delta]);
  expect((await alice.workbench()).thread).toEqual(followup.thread);
  observed.release.resolve();
  const final = await finish(alice, followup);
  expect(final.thread).toEqual(followup.thread.map((item) => ({ ...item, status: "complete" })));
  expect(final.decisions).toBeEmpty();
  expect(final.artifacts).toBeEmpty();
  expect(JSON.stringify(db.select().from(messages).all())).not.toMatch(
    /PRIVATE RAW|interaction-json/,
  );
});

test("plain questions, read-only checks and model decisions stay private without CLI delivery", async () => {
  const { start, observed } = fixture();
  const { alice } = start();
  const owner = (await alice.workbench()).viewer.id;
  for (const [fault, response, text = "有什么建议？"] of [
    ["chat", "你好！"],
    ["readonly", "文件里有三行。"],
    ["readonly", "检查了旧文件，内容没有变化。"],
    ["readonly", "The document is not ready."],
    ["readonly", "文件已生成是什么意思？"],
    ["readonly", "已保存你的偏好", "请保存我的偏好：简短回答。"],
    ["readonly", "已写入记忆", "记住我喜欢简短回答。"],
    ["readonly", "已忘记这条偏好。"],
    ["readonly", "Saved your preference.", "Please save my preference for short answers."],
    ["scratch", "先修登录，再写周报。"],
    ["chat", "Markdown 文件和 CSV 文件用途不同。"],
    ["chat", question],
  ]) {
    Object.assign(observed, { fault, response });
    const result = await finish(alice, await alice.sendMessage({ text }, owner));
    const reply = result.thread.at(-1)!;
    expect(reply.status).toBe("complete");
    expect(reply.canRecheck).toBeUndefined();
    expect(reply).toMatchObject({ role: "user", parts: [{ type: "markdown", text }] });
    expect(result.decisions).toBeEmpty();
    expect(result.artifacts).toBeEmpty();
    await expect(alice.recheckFile(reply.id)).rejects.toMatchObject({ status: 404 });
  }
  expect(observed.reads).toBeEmpty();
});

test("a receipt, forged card, or success language alone never proves a write", async () => {
  const { start, observed } = fixture();
  const { alice } = start();
  const owner = (await alice.workbench()).viewer.id;
  for (const response of [
    "[file]",
    "[answer] [file]",
    "文件已生成。",
    "已交付，请查收。",
    "已写入 plan.md",
    "已生成 文件",
    "I saved the file.",
    "File created!",
    "Saved!",
    fakeCard,
    "",
  ]) {
    Object.assign(observed, { fault: "chat", response });
    const result = await finish(alice, await alice.sendMessage({ text: "What now?" }, owner));
    const reply = result.thread.at(-1)!;
    expect(reply, response).toMatchObject({
      role: "user",
      status: "complete",
      parts: [{ text: "What now?" }],
    });
    expect(reply.canRecheck).toBeUndefined();
    expect(result.artifacts).toBeEmpty();
    expect(result.decisions).toBeEmpty();
  }
});

test("one current native write, not a model path or card, selects the file and MIME", async () => {
  const { start, observed, files } = fixture();
  const { alice, historical } = start();
  observed.fault = "with-scratch";
  observed.response = `Saved! bots/pm/deliverables/wrong.md ${fakeCard}${question}`;
  for (const [filename, mime, preview] of [
    ["计划-1_2.csv", "text/csv", "code"],
    ["info.json", "application/json", "code"],
    ["notes.txt", "text/plain", "code"],
    ["page.html", "text/html", "html"],
    ["spec.md", "text/markdown", "markdown"],
    ["a".repeat(80) + ".md", "text/markdown", "markdown"],
    ["outputDir.txt", "text/plain", "code"],
    ["private-turn-1.md", "text/markdown", "markdown"],
    [`${crypto.randomUUID()}.md`, "text/markdown", "markdown"],
  ]) {
    observed.filename = filename;
    const old = await historical("Export");
    const result = await alice.recheckFile(old.thread.at(-1)!.id);
    const reply = result.thread.at(-1)!;
    expect(reply.status).toBe("complete");
    expect(reply.parts).toHaveLength(1);
    expect(result.decisions).toBeEmpty();
    expect(JSON.stringify(result)).not.toMatch(/wrong|untrusted|Saved!|scratch|deliverables\//);
    const part = reply.parts[0];
    if (part.type !== "interaction" || part.spec.component.kind !== "artifact")
      throw new Error(filename);
    const { artifactId, title } = part.spec.component;
    expect(title).toBe(filename);
    expect(result.artifacts.find((f) => f.id === artifactId)).toMatchObject({
      name: filename,
      mime,
    });
    const input = {
      type: "artifact.open",
      artifactId,
      blockId: part.blockId,
      messageId: reply.id,
    } as const;
    const view = await alice.previewArtifact(input);
    expect(view.headers.get("x-cobo-preview")).toBe(preview);
    expect(view.headers.get("content-type")).toStartWith("text/plain");
    expect(view.headers.get("content-security-policy")).toContain("sandbox");
    const expected = mime === "application/json" ? publicJson : document;
    expect(await view.text()).toBe(expected);
    const download = await alice.downloadArtifact(input);
    if (preview === "html")
      expect(download.headers.get("content-type")).toBe("application/octet-stream");
    expect(await download.text()).toBe(expected);
    expect(files.has(observed.reads.at(-1)!)).toBeTrue();
  }
});

test("invalid and nested filenames never reach the reader", async () => {
  const { start, observed } = fixture();
  const { alice, historical } = start();
  observed.response = "Done";
  for (const name of [
    "../oops.md",
    "child/plan.md",
    "a\\b.json",
    "space here.csv",
    "x.md.html",
    "?a.txt",
    ".md",
    "a.js",
    "a.md\n",
    "a".repeat(81) + ".md",
  ]) {
    observed.filename = name;
    const old = await historical("Export");
    await expect(alice.recheckFile(old.thread.at(-1)!.id), name).rejects.toThrow();
    const result = await alice.workbench();
    expect(result.thread.at(-1), name).toMatchObject({ status: "failed", parts: [] });
    expect(result.artifacts).toBeEmpty();
  }
  expect(observed.reads).toBeEmpty();
});

test("legacy recheck refuses CLI-only tasks even with a matching hash and a valid on-disk write", async () => {
  const { start, observed } = fixture();
  const { alice, db, historical } = start();
  const before = await historical("Export");
  const reply = before.thread.at(-1)!;
  const submitted = observed.prompts[0].content[0];
  const task = JSON.parse(submitted.text);
  expect(task).not.toHaveProperty("delivery");
  submitted.text = JSON.stringify({ ...task, delivery: "cli" });
  db.update(messages)
    .set({ agentPromptHash: digest(submitted.text) })
    .where(eq(messages.id, reply.id))
    .run();
  await expect(alice.recheckFile(reply.id)).rejects.toMatchObject({ status: 400 });
  expect(observed.reads).toBeEmpty();
  expect(await alice.workbench()).toEqual(before);
});

test("v2 retries bind the original task, profile and random directory across restart", async () => {
  const { start, observed } = fixture();
  const old = start();
  await old.alice.addMemory({ text: "Use headings" }, "pm");
  Object.assign(observed, { fault: "unreadable", filename: "计划.csv", response: "准备好了。" });
  const state = await old.historical(`Export   weekly\n${"weekly   notes ".repeat(200)}`.trim());
  const reply = state.thread.at(-1)!;
  await expect(old.alice.recheckFile(reply.id)).rejects.toThrow();
  expect(reply).toMatchObject({ status: "failed", parts: [], canRecheck: true });
  await old.stop();
  const { alice, bob } = start();
  expect((await alice.workbench()).thread.at(-1)?.canRecheck).toBeTrue();
  await expect(bob.recheckFile(reply.id)).rejects.toThrow();
  const before = [...observed.writes];
  const submitted = observed.prompts[0].content[0];
  const source = submitted.text;
  const task = JSON.parse(source);
  expect(task.memory).toEqual({ shared: [], personal: ["Use headings"] });
  observed.fault = "";
  const retry = () => alice.recheckFile(reply.id);
  for (const patch of [
    { memory: { shared: [], personal: ["Other note"] } },
    { task: "Other" },
    { bot: { ...task.bot, role: "Other" } },
    { outputDir: `bots/pm/deliverables/${crypto.randomUUID()}` },
    { deliveryPath: `${task.outputDir}/pm-2026-01-01.md`, outputDir: undefined },
  ]) {
    submitted.text = JSON.stringify({ ...task, ...patch });
    await expect(retry()).rejects.toThrow();
  }
  submitted.text = source;
  for (const fault of [
    "mismatch",
    "raw-mismatch",
    "other-user",
    "stale",
    "readonly",
    "wrong-sequence",
    "other-dir",
    "other-bot",
    "read-only",
    "multiple",
  ]) {
    observed.fault = fault;
    await expect(retry()).rejects.toThrow();
  }
  expect(observed.reads).toHaveLength(1);
  observed.fault = "";
  const result = await retry();
  expect(result.artifacts).toMatchObject([{ mime: "text/csv", name: "计划.csv" }]);
  expect(result.thread.at(-1)).toMatchObject({ id: reply.id, status: "complete" });
  expect(result.thread.at(-1)?.canRecheck).toBeUndefined();
  expect(await retry()).toEqual(result);
  expect(observed.writes).toEqual(before);
});
