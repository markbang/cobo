import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SessionFileRecord } from "@neta-art/cohub";
import { eq } from "drizzle-orm";
import { assistants, bots, messages, type CoboDatabase } from "../src/db";

function legacy(db: CoboDatabase, userId: string, cohubSpaceId: string, sessions: Set<string>) {
  db.insert(assistants)
    .values({
      userId,
      cohubSpaceId,
      setupVersion: -1,
      spaceState: "ready",
      mainSessionId: "old-cos",
    })
    .run();
  db.update(bots).set({ mainSessionId: "old-pm" }).where(eq(bots.slug, "pm")).run();
  db.insert(bots)
    .values({
      userId,
      slug: "editor",
      name: "校对员",
      role: "校对文案",
      instructions: "检查错别字。",
      antiJobs: "不翻译。",
      avatar: "plum",
    })
    .run();
  for (const [botId, text] of [
    ["cos", "旧会话的周报已核对。"],
    ["pm", "旧项目的验收已完成。"],
  ]) {
    const cohubSessionId = `old-${botId}`;
    sessions.add(cohubSessionId);
    const id = crypto.randomUUID();
    db.insert(messages)
      .values({
        userId,
        id,
        botId,
        cohubSessionId,
        cohubTurnId: crypto.randomUUID(),
        itemJson: {
          id,
          botId,
          role: "assistant",
          status: "complete",
          createdAt: Date.now(),
          parts: [{ type: "markdown", text }],
        },
      })
      .run();
  }
}

function workspaceFiles(workspace: string) {
  function target(path: string) {
    assert.match(
      path,
      /^(?:memory\/cobo\.json|bots\/[a-z0-9-]+\/(?:memory\/cobo\.json|ROLE\.md))$/,
    );
    return join(workspace, path);
  }
  function read(path: string, batchHook?: RegExp) {
    const disk = batchHook?.test(path) ? join(workspace, path) : target(path);
    const stat = statSync(disk, { throwIfNoEntry: false });
    if (!stat) return { path, status: 404, code: "path_not_found", message: "Missing file" };
    const { size, mtimeMs } = stat;
    return { path, size, mtimeMs, content: readFileSync(disk, "utf8"), encoding: "utf-8" };
  }
  return async (req: Request, batch: boolean, batchHook?: RegExp) => {
    if (batch) {
      const paths: string[] = (await req.json()).paths;
      const results = paths.map((path) => read(path, batchHook));
      return Response.json({
        files: results.filter((r) => !r.status),
        errors: results.filter((r) => r.status),
      });
    }
    if (req.method === "GET") {
      const result = read(new URL(req.url).searchParams.get("path")!);
      return Response.json(result, { status: result.status ?? 200 });
    }
    assert.equal(req.method, "PUT");
    const { path, expected, content, encoding } = await req.json();
    assert.equal(encoding, "utf-8");
    const disk = target(path);
    const stat = statSync(disk, { throwIfNoEntry: false });
    if (stat ? expected?.mtimeMs !== stat.mtimeMs || expected?.size !== stat.size : expected)
      return Response.json({ code: "conflict" }, { status: 409 });
    mkdirSync(dirname(disk), { recursive: true });
    writeFileSync(disk, content);
    return Response.json({ ok: true });
  };
}

export type MemoryStep = {
  task: string;
  mergedTasks?: string[];
  tool?: { action: "learn" | "remember" | "forget"; text: string };
  pass?: { scope: "shared" | "personal"; text: string }[] | null;
  core?: { shared: string[]; personal: string[] };
};

type MainTurn = {
  id: string;
  sequence: number;
  sessionId: string;
  userText: string;
};

type RunCli = (args: string[]) => Promise<{
  changed?: boolean;
  entries?: { id: string; text: string }[];
}>;

async function runTool(run: RunCli, { action, text }: NonNullable<MemoryStep["tool"]>) {
  const shared = ["--scope", "shared"];
  if (action === "forget") {
    const { entries } = await run(["memory", "list", ...shared]);
    const entry = entries?.find((item) => item.text === text);
    assert.ok(entry);
    assert.equal((await run(["memory", "forget", entry.id, ...shared])).changed, true);
  } else {
    const args = action === "learn" ? [] : shared;
    assert.equal((await run(["memory", action, text, ...args])).changed, true);
  }
}

export function agentMemoryFixture({
  workspace,
  space,
  sessions,
  script,
}: {
  workspace: string;
  space: { id: string; userUuid: string };
  sessions: Set<string>;
  files: SessionFileRecord[];
  script: MemoryStep[];
}) {
  const { id: spaceId, userUuid } = space;
  const root = `/api/spaces/${spaceId}`;
  const fs = workspaceFiles(workspace);
  const upgraded = !!process.argv[4];
  const firstPass = Promise.withResolvers<void>();
  const expectedPasses = new Map<string, MemoryStep>();
  const turns = new Map<string, { id: string; sessionId: string; sequence: number }>();
  let db: CoboDatabase;

  return {
    release: firstPass.resolve,
    seed(database: CoboDatabase, userId: string) {
      db = database;
      if (upgraded) legacy(db, userId, space.id, sessions);
    },
    async main(turn: MainTurn, run: RunCli, step: MemoryStep) {
      if (upgraded) assert.equal(turn.sessionId, "old-cos");
      const { core, tool } = step;
      if (tool?.action !== "forget" && step.pass !== null) expectedPasses.set(step.task, step);
      const { preferences } = JSON.parse(turn.userText);
      if (core) {
        for (const scope of ["shared", "personal"] as const) {
          const expected = [...core[scope]].sort();
          assert.deepEqual([...(preferences?.[scope] ?? [])].sort(), expected);
          const { entries } = await run(["memory", "list", "--scope", scope]);
          assert.deepEqual(entries?.map(({ text }) => text).sort(), expected);
        }
      }
      if (tool) await runTool(run, tool);
    },
    async handle(req: Request, batchHook?: RegExp) {
      const { pathname } = new URL(req.url);
      if (pathname === `${root}/fs/file` || pathname === `${root}/fs/files`)
        return fs(req, pathname.endsWith("/files"), batchHook);
      if (pathname === `${root}/prompt`) {
        const { accessMode, mode, harness, sessionId, content, thinkingLevel, contextWindow } =
          await req.clone().json();
        if (accessMode === "full_access") return;
        assert.deepEqual(
          [mode, harness, accessMode, thinkingLevel, contextWindow],
          ["agent", "cohub", "read_only", "low", 100_000],
        );
        const owner = db.select().from(assistants).get()!;
        assert.equal(sessionId, owner.memorySessionId);
        assert.notEqual(sessionId, owner.mainSessionId);
        assert.ok(sessionId && sessions.has(sessionId));
        const userText = content[0].text;
        assert.match(userText, /^Memory pass:/);
        const payload = JSON.parse(userText.split("\n").at(-1));
        const step = expectedPasses.get(
          Array.isArray(payload.user) ? payload.user[0] : payload.user,
        );
        assert.ok(step, "Unexpected memory pass");
        expectedPasses.delete(step.task);
        const personal = [...(step.core?.personal ?? [])];
        if (step.tool?.action === "learn") personal.unshift(step.tool.text);
        const user = step.mergedTasks ? [step.task, ...step.mergedTasks] : step.task;
        assert.deepEqual(payload, { user, ...(personal.length && { personal }) });
        const session = { id: sessionId, spaceId, userUuid };
        const turn = {
          id: crypto.randomUUID(),
          sessionId,
          userUuid,
          userText,
          userContent: content,
          meta: { mode, harness, accessMode },
          sequence: turns.size + 1,
          status: "completed",
          executionKind: "agent",
          completedAt: new Date().toISOString(),
          intermediateSummary: { toolCallCount: 0 },
          assistantText: JSON.stringify({ ops: step.pass ?? [] }),
        };
        turns.set(turn.id, turn);
        return Response.json({
          mode: "immediate",
          session,
          turn: { ...turn, status: "running", assistantText: undefined },
        });
      }
      const [, sessionId, turnId] =
        /^\/api\/sessions\/([^/]+)\/turns\/([^/]+)$/.exec(pathname) ?? [];
      if (!sessions.has(sessionId)) return;
      const session = { id: sessionId, spaceId, userUuid };
      if (turnId === "index")
        return Response.json({
          session: { ...session, lastMessageId: null, lastMessageAt: new Date().toISOString() },
          hasMore: false,
          turns: [...turns.values()].filter((t) => t.sessionId === sessionId),
        });
      const turn = turns.get(turnId);
      if (turn) {
        assert.equal(turn.sessionId, sessionId);
        if (script[0].pass && turn.sequence === 1) await firstPass.promise;
        return Response.json({ session, turn });
      }
    },
  };
}
