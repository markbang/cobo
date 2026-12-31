import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { SessionFileRecord } from "@neta-art/cohub";
import { createApiRuntime } from "../src";
import { findUser, registerUser } from "../src/auth/users";
import { serverOptions } from "../src/server";
import { agentMemoryFixture, type MemoryStep } from "./agent-memory-fixture";
import { sandbox } from "./parity-cli";

export type Step = MemoryStep & {
  opening?: string;
  answer?: string;
  failed?: boolean;
  file?: { name: string; content: string };
  commands?: string[][];
  delegate?: { to: string; goal: string; report: string };
  worker?: { task: string; report: string };
};

const workspace = process.argv[2];
const script: Step[] = JSON.parse(process.argv[3]);
const userUuid = "alice";
const spaceId = "personal-alice";
const space = { id: spaceId, userUuid };
const root = `/api/spaces/${spaceId}`;
const json = Response.json;
const sessions = new Set<string>();
const files: SessionFileRecord[] = [];
const memory = agentMemoryFixture({ workspace, space, sessions, files, script });
const api = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response(null, { status: 503 }),
});
const cli = sandbox(workspace, api.url.origin);
const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
function gate(name: string) {
  if (!gates.has(name)) gates.set(name, Promise.withResolvers<void>());
  return gates.get(name)!;
}
createInterface({ input: process.stdin }).on("line", (name) =>
  name === "pass" ? memory.release() : gate(name).resolve(),
);

type Turn = {
  sessionId: string;
  id: string;
  sequence: number;
  userUuid: string;
  userText: string;
  userContent: { type: string; text: string }[];
  executionKind: string;
  status: string;
  assistantText: string;
  completedAt?: string;
};
const turns: Turn[] = [];
const sessionTurns = (id: string) => turns.filter((turn) => turn.sessionId === id);
function session(id: string) {
  const activeTurn = sessionTurns(id).find((turn) => turn.status === "running");
  return { id, spaceId, userUuid, activeTurn };
}
function commands(turn: Turn) {
  const { token, requests } = cli.issue(userUuid, spaceId, turn.sessionId, turn.id);
  const checks = ["/api/me", root, `/api/sessions/${turn.sessionId}/turns/${turn.id}`];
  return async (args: string[], denied = false) => {
    const start = requests.length;
    const result = await cli.run(token, args, denied);
    // Ignore concurrent polling of other sessions; owner checks must precede the command itself.
    const verified = requests.slice(start).filter((path) => checks.includes(path));
    assert.deepEqual(verified.slice(0, checks.length), checks);
    return result;
  };
}
function finish(turn: Turn, failed = false) {
  turn.status = failed ? "failed" : "completed";
  turn.assistantText = "PRIVATE_NOTES [file] /workspace/PRIVATE_TOOL_RESULT";
  turn.completedAt = new Date().toISOString();
}

async function followUp(owner: Turn, step: Step, id: string) {
  const child = turns.at(-1)!;
  assert.notEqual(child.sessionId, owner.sessionId);
  assert.ok(child.userText.includes(id));
  const run = commands(child);
  await gate("report").promise;
  if (step.delegate) {
    const { bot, task } = JSON.parse(child.userText);
    assert.equal(bot.slug, step.delegate.to);
    assert.ok(task.includes(step.delegate.goal));
    assert.ok(task.includes("PRIVATE_CONTEXT"));
    const team = await run(["bot", "list"]);
    assert.equal(team.botId, step.delegate.to);
    assert.ok(
      team.bots.some(
        (member: { slug: string; isPrimary: boolean }) => member.slug === "cos" && member.isPrimary,
      ),
    );
    await run(["report", id, step.delegate.report]);
  } else {
    assert.ok(child.userText.includes(step.worker!.task));
    await run(["say", "PRIVATE_WORKER_OUTPUT"], true);
    await run(["wake", step.worker!.report]);
  }
  finish(child);
  const resumed = turns.at(-1)!;
  assert.equal(resumed.sessionId, owner.sessionId);
  assert.notEqual(resumed.id, owner.id);
  const { bot, task } = JSON.parse(resumed.userText);
  assert.equal(bot.slug, "cos");
  assert.ok(task.includes((step.delegate ?? step.worker)!.report));
  await commands(resumed)(["say", step.answer!]);
  finish(resumed);
}

async function perform(turn: Turn) {
  const step = script[turn.sequence - 1];
  const { bot, task, outputDir } = JSON.parse(turn.userText);
  assert.equal(bot.slug, "cos");
  assert.equal(task, step.task);
  const run = commands(turn);
  await memory.main(turn, run);
  if (step.opening) {
    await run(["say", step.opening]);
    await gate("continue").promise;
  }
  for (const args of step.commands ?? []) await run(args);
  if (step.file) {
    const { name, content } = step.file;
    assert.match(outputDir, /^bots\/cos\/deliverables\/[a-f0-9-]{36}$/);
    assert.match(name, /^清单\.(csv|md)$/);
    const path = `${outputDir}/${name}`;
    mkdirSync(join(workspace, outputDir), { recursive: true });
    writeFileSync(join(workspace, path), content, { flag: "wx" });
    const timestamp = new Date().toISOString();
    files.push({
      path,
      kinds: ["write"],
      lastKind: "write",
      changeCount: 1,
      firstChangedAt: timestamp,
      lastChangedAt: timestamp,
      lastTurnId: turn.id,
      lastTurnSequence: turn.sequence,
    });
    await run(["artifact", path]);
  }
  if (step.delegate || step.worker) {
    const { handoffId, workerId } = step.delegate
      ? await run(["tell", step.delegate.to, step.delegate.goal, "--context", "PRIVATE_CONTEXT"])
      : await run([
          "spawn",
          "--model",
          "deepseek-flash",
          "--provider",
          "cohub",
          "--thinking-level",
          "medium",
          "--context-window",
          "120000",
          step.worker!.task,
        ]);
    const id = step.delegate ? handoffId : workerId;
    assert.ok(id);
    if (step.worker) {
      const status = await run(["worker", "get", id]);
      assert.equal(status.workerId, id);
      assert.equal(status.status, "running");
    }
    finish(turn);
    void followUp(turn, step, id).catch(fatal);
    return;
  }
  if (step.answer) await run(["say", step.answer]);
  if (step.opening) await gate("finish").promise;
  finish(turn, step.failed);
}

function fatal(error: unknown): never {
  console.error(error);
  process.exit(1);
}

const upstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  error: fatal,
  async fetch(req) {
    const { pathname: path, searchParams } = new URL(req.url);
    const auth = req.headers.get("authorization")!;
    const execution = cli.issued.get(auth);
    assert.ok(execution || auth === "Bearer fixture-alice");
    if (execution) execution.push(path);
    if (path === "/api/me") {
      assert.ok(execution);
      return json({ uuid: userUuid });
    }
    if (path === "/api/spaces") return json({ space });
    if (path === root) return json(space);
    if (path === `${root}/sessions`) {
      const id = crypto.randomUUID();
      sessions.add(id);
      return json({ session: session(id) });
    }
    if (path === `${root}/mods`)
      return json({
        items: [
          {
            spaceId,
            modSpaceId: "platform",
            mountPath: "/mods/cobo",
            mountSlug: "cobo",
            enabled: true,
          },
        ],
      });
    if (path === `${root}/commands`) {
      cli.probe((await req.json()).command);
      return json({ taskRunId: "probe" });
    }
    if (path === "/api/tasks/probe")
      return json({ run: { id: "probe", spaceId, status: "completed", result: { exitCode: 0 } } });
    if (path === `${root}/fs/stat` || path === `${root}/fs/download`) {
      const target = searchParams.get("path")!;
      if (!files.some((file) => file.path === target))
        return json({ code: "path_not_found" }, { status: 404 });
      const disk = join(workspace, target);
      if (path.endsWith("/stat"))
        return json({ path: target, type: "file", size: statSync(disk).size });
      return new Response(readFileSync(disk));
    }
    const id = path.split("/")[3];
    const base = `/api/sessions/${id}`;
    if (sessions.has(id)) {
      if (path === base) return json({ session: session(id) });
      const history = sessionTurns(id);
      if (history.length && path === `${base}/turns/index`)
        return json({ session: session(id), turns: history });
      const turn = history.find((t) => path === `${base}/turns/${t.id}`);
      if (turn) {
        // Long-poll the foreground read. CLI verification reads the same turn while it is running.
        if (!execution && turn.status === "running") await perform(turn);
        return json({ session: session(id), turn });
      }
    }
    if (path === `${root}/fs/file`) {
      const data = req.method === "PUT" ? await req.clone().json() : undefined;
      const target = data?.path ?? searchParams.get("path");
      if (target?.startsWith(".cohub/hooks/")) {
        assert.match(target, /^\.cohub\/hooks\/(?:cobo-loop-settled|trigger-[\w-]+)\.yml$/);
        const disk = join(workspace, target);
        if (data) {
          assert.ok(!data.expected);
          assert.equal(data.encoding, "utf-8");
          mkdirSync(join(workspace, ".cohub/hooks"), { recursive: true });
          writeFileSync(disk, data.content, { flag: "wx" });
          return json({ ok: true });
        }
        const stat = statSync(disk, { throwIfNoEntry: false });
        if (!stat) return json({ code: "path_not_found" }, { status: 404 });
        return json({
          path: target,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          content: readFileSync(disk, "utf8"),
          encoding: "utf-8",
        });
      }
    }
    const handled = await memory.handle(req);
    if (handled) return handled;
    if (path === `${root}/prompt`) {
      const {
        sessionId,
        content,
        mode,
        harness,
        accessMode,
        model,
        provider,
        thinkingLevel,
        contextWindow,
      } = await req.json();
      assert.deepEqual([mode, harness, accessMode], ["agent", "cohub", "full_access"]);
      assert.ok(sessions.has(sessionId));
      const userText = content[0].text;
      if (userText.startsWith("[cobo-worker]")) {
        assert.ok(execution);
        assert.deepEqual(
          [model, provider, thinkingLevel, contextWindow],
          ["deepseek-flash", "cohub", "medium", 120000],
        );
      } else {
        assert.equal(JSON.parse(userText).delivery, "cli");
        assert.deepEqual([model, thinkingLevel, contextWindow], ["gpt-6.3-astra", "high", 400000]);
      }
      if (!execution && turns.length) assert.equal(sessionId, turns[0].sessionId);
      const turn = {
        id: crypto.randomUUID(),
        sessionId,
        userUuid,
        userText,
        userContent: content,
        meta: { harness, accessMode, model, provider, thinkingLevel, contextWindow },
        sequence: sessionTurns(sessionId).length + 1,
        status: "running",
        executionKind: "agent",
        assistantText: "PRIVATE_DRAFT",
      };
      turns.push(turn);
      return json({ mode: "immediate", session: session(sessionId), turn });
    }
    throw new Error(`Unexpected upstream request: ${req.method} ${path}`);
  },
});

process.env.COHUB_WS_URL = upstream.url.origin;
const env = {
  NODE_ENV: "test",
  COBO_DB_PATH: process.argv[4] ?? ":memory:",
  COBO_INTEGRATION: "agent",
  COBO_ORIGIN: api.url.origin,
  COHUB_SPACE_ID: "host",
  COBO_PLATFORM_MOD_SPACE_ID: "platform",
  COHUB_BASE_URL: upstream.url.origin,
  LOGTO_APP_ID: "fixture",
  LOGTO_APP_SECRET: randomBytes(32).toString("hex"),
  LOGTO_COOKIE_SECRET: randomBytes(32).toString("hex"),
};
const {
  app,
  service: { auth, db },
} = createApiRuntime(env);
const profile = {
  logtoSub: userUuid,
  cohubUserId: userUuid,
  displayName: "Alice",
  avatarUrl: null,
  email: null,
};
registerUser(db, profile);
memory.seed(db, findUser(db, profile)!.userId);
auth.readPrincipal = async () => ({ ...findUser(db, profile)!, accessToken: "fixture-alice" });
auth.hasSession = () => true;
api.reload({ fetch: (await serverOptions(env, () => app)).fetch });
console.log(api.url.origin);
