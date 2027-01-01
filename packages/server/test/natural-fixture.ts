import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { SessionFileRecord } from "@neta-art/cohub";
import { eq } from "drizzle-orm";
import { createApiRuntime } from "../src";
import { findUser, registerUser } from "../src/auth/users";
import { messages } from "../src/db";
import { serverOptions } from "../src/server";
import { agentMemoryFixture, type MemoryStep } from "./agent-memory-fixture";
import { sandbox, type Denial } from "./parity-cli";
import { workFixture, type WorkStep } from "./work-fixture";

export type Step = MemoryStep & {
  opening?: string;
  answer?: string;
  failed?: boolean;
  file?: { name: string; content: string } | { name: string; zip: true };
  work?: WorkStep;
  quoteBindings?: boolean;
  invalidCommands?: string[][];
  commands?: string[][];
  hold?: boolean;
  queuedStart?: boolean;
  live?: "steer" | "race";
  pauseAcceptance?: boolean;
  delegate?: { to: string; goal: string; report: string };
  worker?: { task: string; report: string };
};

const workspace = process.argv[2];
const api = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response(null, { status: 503 }),
});
const script: Step[] = JSON.parse(process.argv[3].replaceAll("{{origin}}", api.url.origin));
const userUuid = "alice";
const exercisesWorks = script.some((step) => step.work);
const spaceId =
  exercisesWorks || script.some((step) => step.quoteBindings)
    ? crypto.randomUUID()
    : "personal-alice";
const space = { id: spaceId, userUuid, ...(exercisesWorks && { slug: "desk" }) };
const root = `/api/spaces/${spaceId}`;
const json = Response.json;
const sessions = new Set<string>();
const files: SessionFileRecord[] = [];
const memory = agentMemoryFixture({ workspace, space, sessions, files, script });
const cli = sandbox(workspace, api.url.origin);
const works = exercisesWorks ? workFixture(workspace, space, files, api.url.origin) : null;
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
  intent: "followup" | "steer";
  summary?:
    | { finishReason: "merged"; reason: "merge"; mergedIntoTurnId: string }
    | { finishReason: "interrupted"; reason: "steer"; continuedByTurnId: string };
  assistantText: string;
  completedAt?: string;
};
const turns: Turn[] = [];
const performing = new Map<Turn, Promise<void>>();
const sessionTurns = (id: string) => turns.filter((turn) => turn.sessionId === id);
const running = (id: string) => sessionTurns(id).find((turn) => turn.status === "running");
function session(id: string) {
  return { id, spaceId, userUuid, activeTurn: script[0].queuedStart ? undefined : running(id) };
}
const rejections: unknown[] = [];
function commands(turn: Turn) {
  const { token, requests } = cli.issue(userUuid, spaceId, turn.sessionId, turn.id);
  const checks = ["/api/me", root, `/api/sessions/${turn.sessionId}/turns/${turn.id}`];
  return async (args: string[], denied?: Denial) => {
    const start = requests.length;
    const result = await cli.run(token, args, denied);
    if (denied === 400) assert.deepEqual(rejections.shift(), { error: "invalid_request" });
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
    await run(["say", "PRIVATE_WORKER_OUTPUT"], 403);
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
  for (const args of step.invalidCommands ?? []) await run(args, 400);
  if (step.quoteBindings) {
    const title = [spaceId, turn.sessionId, turn.id].join(" ");
    const fallback = `https://example.org/releases/${spaceId}/${turn.sessionId}/${turn.id}`;
    const spec = {
      version: 1,
      fallback,
      component: { kind: "options", title, options: [{ id: "more", label: "更多" }] },
    };
    const { messageId } = await run(["say", fallback]);
    const { blockId } = await run(["card", JSON.stringify(spec)]);
    const items = db.select().from(messages).where(eq(messages.cohubTurnId, turn.id)).all();
    assert.deepEqual(items.find(({ id }) => id === messageId)?.itemJson.parts, [
      { type: "markdown", text: fallback },
    ]);
    const parts = items.flatMap(({ itemJson }) => itemJson.parts);
    assert.deepEqual(
      parts.find((part) => part.type === "interaction" && part.blockId === blockId),
      {
        type: "interaction",
        blockId,
        spec,
      },
    );
  }
  for (const args of step.commands ?? []) await run(args);
  if (step.mergedTasks) return;
  if (step.hold) await gate("continue").promise;
  if (step.work) await works!.deliver(step.work, turn, run);
  if (step.file) {
    const { name } = step.file;
    assert.match(outputDir, /^bots\/cos\/deliverables\/[a-f0-9-]{36}$/);
    const path = `${outputDir}/${name}`;
    const target = join(workspace, path);
    mkdirSync(join(workspace, outputDir), { recursive: true });
    if ("zip" in step.file) {
      // Both fixtures are data-only ZIP containers, not installable applications.
      assert.match(name, /^试用版 1\.2\.3\.(zip|apk)$/);
      const sample = join(workspace, "..", "sample.bin");
      writeFileSync(sample, "sample", { flag: "wx" });
      truncateSync(sample, 31 * 1024 * 1024);
      utimesSync(sample, 1e9, 1e9);
      await Bun.Archive.write(
        target,
        { "sample.bin": Bun.file(sample) },
        { format: "zip", compress: "store" },
      );
    } else {
      assert.match(name, /^清单\.(csv|md)$/);
      writeFileSync(target, step.file.content, { flag: "wx" });
    }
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

async function continueTask(active: Turn, updates: Turn[]) {
  const current = updates.at(-1)!;
  const step = script[active.sequence - 1];
  const ended = new Date().toISOString();
  active.status = "interrupted";
  active.completedAt = ended;
  active.summary = {
    finishReason: "interrupted",
    reason: "steer",
    continuedByTurnId: updates[0].id,
  };
  for (const merged of updates.slice(0, -1)) {
    merged.status = "merged";
    merged.completedAt = ended;
    merged.summary = { finishReason: "merged", reason: "merge", mergedIntoTurnId: current.id };
  }
  current.status = "running";
  const run = commands(current);
  for (const update of updates) await run(["say", script[update.sequence - 1].answer!]);
  await gate("continue").promise;
  await run(["say", step.answer!]);
  finish(current);
}

async function steer(sessionId: string, turnId: string) {
  const active = running(sessionId);
  const history = sessionTurns(sessionId);
  const queued = history.find((turn) => turn.id === turnId);
  assert.ok(active && queued);
  assert.notEqual(active.id, queued.id);
  assert.equal(queued.status, "queued");
  assert.equal(queued.intent, "followup");
  const step = script[queued.sequence - 1];
  if (step.live === "race") {
    gate("continue").resolve();
    await performing.get(active);
    assert.equal(active.status, "completed");
    queued.status = "running";
    return json({ code: "conflict", message: "Already running" }, { status: 409 });
  }
  assert.equal(step.live, "steer");
  queued.intent = "steer";
  const response = json({ ok: true, turn: queued, affectedTurns: [queued] });
  const updates = history.filter((turn) => turn.intent === "steer" && turn.status === "queued");
  if (updates.length === script[active.sequence - 1].mergedTasks?.length)
    void continueTask(active, updates).catch(fatal);
  return response;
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
    if (works && path.startsWith("/api/apps")) return works.handle(req, !!execution);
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
    if (path === `${root}/mods`) {
      if (script[turns.length]?.pauseAcceptance) await gate("accept").promise;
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
    }
    if (path === `${root}/commands`) {
      assert.ok(!turns.some((turn) => turn.status === "running"), "setup during activity");
      cli.probe((await req.json()).command);
      return json({ taskRunId: "probe" });
    }
    if (path === "/api/tasks/probe")
      return json({ run: { id: "probe", spaceId, status: "completed", result: { exitCode: 0 } } });
    if (path === `${root}/fs/stat` || path === `${root}/fs/download`) {
      const target = searchParams.get("path")!;
      if (
        works &&
        path.endsWith("/stat") &&
        files.some((file) => file.path.startsWith(`${target}/`))
      ) {
        assert.ok(statSync(join(workspace, target)).isDirectory());
        return json({ path: target, type: "dir" });
      }
      if (!files.some((file) => file.path === target))
        return json({ code: "path_not_found" }, { status: 404 });
      const disk = join(workspace, target);
      if (path.endsWith("/stat"))
        return json({ path: target, type: "file", size: statSync(disk).size });
      return new Response(Bun.file(disk));
    }
    const steerPath =
      /^\/api\/spaces\/personal-alice\/sessions\/([^/]+)\/turns\/([^/]+)\/steer$/.exec(path);
    if (steerPath) {
      assert.equal(req.method, "POST");
      assert.ok(!execution);
      return steer(steerPath[1], steerPath[2]);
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
        if (
          !execution &&
          turn.status === "running" &&
          turn.intent === "followup" &&
          !performing.has(turn)
        ) {
          const task = perform(turn);
          performing.set(turn, task);
          await task;
        }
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
    if (handled && path === `${root}/prompt` && script[0].mergedTasks) {
      const final = turns.at(-1)!;
      assert.equal(final.status, "completed");
      assert.equal(final.intent, "steer");
      const items = db.select().from(messages).all();
      const users = items.filter(({ itemJson }) => itemJson.role === "user");
      assert.equal(users.length, 1 + script[0].mergedTasks.length);
      for (const row of users) {
        assert.equal(row.itemJson.status, "complete");
        assert.equal(row.cohubSessionId, final.sessionId);
        assert.equal(row.cohubTurnId, final.id);
      }
    }
    if (handled) return handled;
    if (path === `${root}/prompt`) {
      const {
        sessionId,
        content,
        clientMessageId,
        intent = "followup",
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
      const history = sessionTurns(sessionId);
      const active = running(sessionId);
      if (!execution) {
        if (turns.length) assert.equal(sessionId, turns[0].sessionId);
        const step = script[history.length];
        assert.equal(Boolean(active), Boolean(step.live));
        assert.equal(intent, "followup");
        const { task, bot, outputDir } = JSON.parse(userText);
        assert.equal(task, step.task);
        assert.equal(bot.slug, "cos");
        assert.match(outputDir, /^bots\/cos\/deliverables\/[a-f0-9-]{36}$/);
        const user = db.select().from(messages).where(eq(messages.id, clientMessageId)).get();
        assert.equal(user?.itemJson.role, "user");
        assert.deepEqual(user?.itemJson.parts, [{ type: "markdown", text: task }]);
      }
      const id = crypto.randomUUID();
      const turn = {
        id,
        sourceTurnId: id,
        sourceSessionId: sessionId,
        sessionId,
        userUuid,
        userText,
        userContent: content,
        meta: { harness, accessMode, model, provider, thinkingLevel, contextWindow },
        sequence: history.length + 1,
        intent,
        status: active ? "queued" : "running",
        executionKind: "agent",
        assistantText: "PRIVATE_DRAFT",
      };
      turns.push(turn);
      const receipt = script[history.length]?.queuedStart ? { ...turn, status: "queued" } : turn;
      return json({ mode: "immediate", session: session(sessionId), turn: receipt });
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
const cookie = process.env.FIXTURE_SESSION;
auth.hasSession = (req) => !cookie || req.headers.get("cookie") === cookie;
auth.readPrincipal = async (req) =>
  auth.hasSession(req) ? { ...findUser(db, profile)!, accessToken: "fixture-alice" } : null;
const options = await serverOptions(env, () => app);
api.reload({
  async fetch(req, server) {
    const response = await options.fetch(req, server);
    if (
      works &&
      /^(application\/json|text\/html)/.test(response.headers.get("content-type") ?? "")
    ) {
      const text = await response.clone().text();
      const privateIds = [spaceId, ...sessions, ...turns.map((turn) => turn.id)];
      assert.ok(!privateIds.some((id) => text.includes(id)), "Leaked a private binding");
    }
    if (response.status === 400 && new URL(req.url).pathname.startsWith("/api/internal/cli/"))
      rejections.push(await response.clone().json());
    return response;
  },
});
console.log(api.url.origin);
