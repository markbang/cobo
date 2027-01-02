import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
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
import type { AvatarSlot } from "@cobo/protocol";
import type { SessionFileRecord } from "@neta-art/cohub";
import { eq } from "drizzle-orm";
import { createApiRuntime } from "../src";
import { findUser, registerUser } from "../src/auth/users";
import { assistants, bots, messages } from "../src/db";
import { serverOptions } from "../src/server";
import { agentMemoryFixture, type MemoryStep } from "./agent-memory-fixture";
import { sandbox, type Denial } from "./parity-cli";
import { workFixture, type WorkStep } from "./work-fixture";

export type Step = MemoryStep & {
  legacyMod?: boolean;
  opening?: string;
  answer?: string;
  failed?: boolean;
  file?: { name: string; content: string } | { name: string; zip: true };
  work?: WorkStep;
  quoteBindings?: boolean;
  invalidCommands?: string[][];
  forbiddenCommands?: string[][];
  avatars?: { slot: AvatarSlot; ext: "png" | "gif" | "webm"; data: string; fromPm?: boolean }[];
  commands?: string[][];
  hold?: boolean;
  queuedStart?: boolean;
  live?: "steer" | "race";
  pauseAcceptance?: boolean;
  delegate?: { to: string; goal: string; report: string };
  worker?: { task: string; report: string };
  fault?: "missing" | "archived" | "overflow";
  idleMinutes?: number;
  rotated?: boolean;
  writeState?: string;
  readState?: boolean;
  lateReport?: boolean;
};

export type PromptTrace = {
  sessionId: string;
  compactFirst: boolean;
  envelope: ReturnType<typeof JSON.parse>;
  promptHash: string;
  results: ReturnType<typeof JSON.parse>[];
  artifactId?: string;
  work?: { workId: string; messageId: string; blockId: string };
  state?: string;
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
const hookPath = /^\.cohub\/hooks\/(?:cobo-loop-settled|trigger-[\w-]+)\.yml$/;
const memory = agentMemoryFixture({ workspace, space, sessions, files, script });
const cli = sandbox(workspace, api.url.origin, script[0].legacyMod);
let probe: ReturnType<typeof cli.probe> | undefined;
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
    | { finishReason: "interrupted"; reason: "steer"; continuedByTurnId: string }
    | { finishReason: "failed"; text: string };
  errorMessage?: string;
  assistantText: string | null;
  completedAt?: string;
};
const turns: Turn[] = [];
// Native turn sequences restart on rotation and include non-user work. The script does neither.
const trace: PromptTrace[] = [];
const saveTrace = () => writeFileSync(join(workspace, "../prompts.json"), JSON.stringify(trace));
const slots = new Map<Turn, number>();
const stepFor = (turn: Turn) => script[slots.get(turn)!];
const performing = new Map<Turn, Promise<void>>();
const sessionTurns = (id: string) => turns.filter((turn) => turn.sessionId === id);
const running = (id: string) => sessionTurns(id).find((turn) => turn.status === "running");
function session(id: string) {
  return {
    id,
    spaceId,
    userUuid,
    lastMessageId: null,
    lastMessageAt: new Date().toISOString(),
    activeTurn: script[0].queuedStart ? undefined : running(id),
  };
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

let callback: Request | undefined;
async function followUp(owner: Turn, step: Step, id: string) {
  const child = turns.at(-1)!;
  assert.notEqual(child.sessionId, owner.sessionId);
  assert.ok(child.userText.includes(id));
  const run = commands(child);
  await gate("report").promise;
  const current = db.select().from(assistants).get()!.mainSessionId;
  if (step.lateReport) {
    assert.notEqual(current, owner.sessionId);
    // A valid running turn on the retired main must still be refused by Cobo.
    const staleId = crypto.randomUUID();
    const stale = {
      ...owner,
      id: staleId,
      sourceTurnId: staleId,
      sequence: sessionTurns(owner.sessionId).length + 1,
      status: "running",
      completedAt: undefined,
    };
    turns.push(stale);
    await commands(stale)(["say", "PRIVATE_STALE_DELIVERY"], 403);
    finish(stale);
  } else {
    assert.equal(current, owner.sessionId);
  }
  const before = turns.length;
  if (step.delegate) {
    const { bot, task } = JSON.parse(child.userText);
    assert.equal(bot.slug, step.delegate.to);
    assert.ok(task.includes(step.delegate.goal));
    assert.ok(task.includes("PRIVATE_CONTEXT"));
    const target = db.select().from(bots).where(eq(bots.slug, bot.slug)).get()!;
    if (step.lateReport) {
      assert.notEqual(target.mainSessionId, child.sessionId);
      await run(["bot", "list"], 403);
      await run(["say", "PRIVATE_STALE_DELEGATE"], 403);
    } else {
      assert.equal(target.mainSessionId, child.sessionId);
      const team = await run(["bot", "list"]);
      assert.equal(team.botId, step.delegate.to);
      assert.ok(
        team.bots.some(
          (member: { slug: string; isPrimary: boolean }) =>
            member.slug === "cos" && member.isPrimary,
        ),
      );
    }
    await run(["report", id, step.delegate.report]);
  } else {
    assert.ok(child.userText.includes(step.worker!.task));
    await run(["say", "PRIVATE_WORKER_OUTPUT"], 403);
    await run(["wake", step.worker!.report]);
  }
  if (step.lateReport) {
    assert.ok(callback);
    const replay = await fetch(callback);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { ok: true });
    callback = undefined;
  }
  assert.equal(turns.length, before + 1);
  finish(child);
  const resumed = turns.at(-1)!;
  assert.equal(resumed.sessionId, current);
  assert.notEqual(resumed.id, owner.id);
  const { bot, task } = JSON.parse(resumed.userText);
  assert.equal(bot.slug, "cos");
  assert.ok(task.includes((step.delegate ?? step.worker)!.report));
  await commands(resumed)(["say", step.answer!]);
  finish(resumed);
}

function envelope(text: string, main?: string) {
  const value = JSON.parse(text);
  const { bot, rolePath, statePath, preferences, bootstrap, outputDir, task } = value;
  if (main) {
    assert.match(
      outputDir,
      /^bots\/cos\/deliverables\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
    );
    assert.ok(!trace.some(({ envelope }) => envelope.outputDir === outputDir));
    if (!bot) {
      assert.deepEqual(value, { delivery: "cli", task, outputDir });
      assert.deepEqual(probe, {
        ok: true,
        output: "cobo-context-delta-v1\n",
        exitCode: 0,
        termination: { reason: "exited", exitCode: 0 },
        truncated: false,
        outputTruncated: false,
      });
      assert.equal(trace.at(-1)?.sessionId, main);
      const last = trace.findLast((item) => item.sessionId === main && item.envelope.bot);
      assert.ok(last);
      const role = readFileSync(join(workspace, last.envelope.rolePath));
      assert.equal(createHash("sha256").update(role).digest("hex"), last.envelope.roleVersion);
      return value;
    }
    assert.equal(bot.slug, "cos");
  }
  assert.match(bot.slug, /^[a-z0-9-]+$/);
  assert.equal(typeof bot.name, "string");
  assert.equal(rolePath, `bots/${bot.slug}/ROLE.md`);
  assert.equal(statePath, `bots/${bot.slug}/STATE.md`);
  const role = readFileSync(join(workspace, rolePath));
  assert.deepEqual(value, {
    delivery: "cli",
    bot: { slug: bot.slug, name: bot.name },
    rolePath,
    roleVersion: createHash("sha256").update(role).digest("hex"),
    statePath,
    task,
    outputDir,
    ...(preferences && { preferences }),
    ...(bootstrap && { bootstrap }),
  });
  assert.match(outputDir, new RegExp(`^bots/${bot.slug}/deliverables/[a-f0-9-]{36}$`));
  if (preferences) assert.ok(Buffer.byteLength(JSON.stringify(preferences)) < 2048);
  if (bootstrap) assert.doesNotMatch(JSON.stringify(bootstrap), /PRIVATE_|Memory pass:/);
  return value;
}

async function perform(turn: Turn) {
  const step = stepFor(turn);
  const record = trace[slots.get(turn)!];
  if (step.fault === "overflow") {
    const text = "Context overflow recovery failed: compaction_still_over_budget";
    turn.status = "failed";
    turn.completedAt = new Date().toISOString();
    turn.errorMessage = text;
    turn.summary = { finishReason: "failed", text };
    return;
  }
  const { outputDir } = record.envelope;
  const run = commands(turn);
  await memory.main(turn, run, step);
  if (step.readState || step.writeState !== undefined) {
    const state = join(workspace, record.envelope.statePath);
    if (step.readState) record.state = readFileSync(state, "utf8");
    if (step.writeState !== undefined) writeFileSync(state, step.writeState);
  }
  if (step.opening) {
    await run(["say", step.opening]);
    await gate("continue").promise;
  }
  for (const args of step.invalidCommands ?? []) await run(args, 400);
  for (const args of step.forbiddenCommands ?? []) await run(args, 403);
  for (const { slot, ext, data, fromPm } of step.avatars ?? []) {
    const dir = fromPm ? outputDir.replace("bots/cos/", "bots/pm/") : outputDir;
    const path = `${dir}/${slot}.${ext}`;
    assert.match(path, /^bots\/(cos|pm)\/deliverables\/[a-f0-9-]{36}\/[a-z]+\.(png|gif|webm)$/);
    mkdirSync(join(workspace, dir), { recursive: true });
    writeFileSync(join(workspace, path), Buffer.from(data, "base64"), { flag: "wx" });
    const args = ["avatar", "set", slot, path];
    if (fromPm) await run(args, 403);
    else record.results.push(await run(args));
  }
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
  for (const args of step.commands ?? []) record.results.push(await run(args));
  if (step.avatars || step.commands || step.readState) saveTrace();
  if (step.mergedTasks) return;
  if (step.hold) await gate("continue").promise;
  if (step.work) {
    record.work = await works!.deliver(step.work, turn, run);
    saveTrace();
  }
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
    const { artifactId } = await run(["artifact", path]);
    assert.ok(artifactId);
    record.artifactId = artifactId;
    saveTrace();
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
  const step = stepFor(active);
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
  for (const update of updates) {
    for (const args of stepFor(update).invalidCommands ?? []) await run(args, 400);
    await run(["say", stepFor(update).answer!]);
  }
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
  const step = stepFor(queued);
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
  if (updates.length === stepFor(active).mergedTasks?.length)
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
      if (script[trace.length]?.pauseAcceptance) await gate("accept").promise;
      return json({
        items: [
          {
            id: "cobo-mount",
            updatedAt: "2026-01-01T00:00:00.000Z",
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
      probe = cli.probe((await req.json()).command);
      return json({ taskRunId: "probe" });
    }
    if (path === "/api/tasks/probe") {
      assert.ok(probe);
      return json({ run: { id: "probe", spaceId, status: "completed", result: probe } });
    }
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
      const next = trace.at(-1)?.sessionId === id ? script[trace.length] : undefined;
      if (path === base) {
        if (!execution && !running(id)) {
          if (next?.fault === "missing")
            return json({ message: "session not found" }, { status: 404 });
          if (next?.fault === "archived")
            return json({ session: { ...session(id), archivedAt: new Date().toISOString() } });
        }
        return json({ session: session(id) });
      }
      const history = sessionTurns(id);
      if (history.length && path === `${base}/turns/index`) {
        const last = history.at(-1)!;
        if (next?.idleMinutes && last.completedAt)
          history[history.length - 1] = {
            ...last,
            completedAt: new Date(Date.now() - next.idleMinutes * 60_000).toISOString(),
          };
        return json({ session: session(id), turns: history, hasMore: false });
      }
      const turn = history.find((t) => path === `${base}/turns/${t.id}`);
      if (turn) {
        // Long-poll the foreground read. CLI verification reads the same turn while it is running.
        if (
          !execution &&
          turn.status === "running" &&
          turn.intent === "followup" &&
          slots.has(turn) &&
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
        assert.match(target, hookPath);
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
    const handled = await memory.handle(req, hookPath);
    if (handled && path === `${root}/prompt` && script[0].mergedTasks && script[0].pass !== null) {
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
        compactFirst,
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
      assert.ok(typeof sessionId === "string" && sessions.has(sessionId));
      const userText = content[0].text;
      let value;
      if (userText.startsWith("[cobo-worker]")) {
        assert.ok(execution);
        assert.deepEqual(
          [model, provider, thinkingLevel, contextWindow],
          ["deepseek-flash", "cohub", "medium", 120000],
        );
      } else {
        value = envelope(userText, execution ? undefined : sessionId);
        assert.deepEqual([model, thinkingLevel, contextWindow], ["gpt-6.3-astra", "high", 400000]);
      }
      const history = sessionTurns(sessionId);
      const active = running(sessionId);
      const slot = trace.length;
      const overflow = !execution && script[slot].fault === "overflow";
      if (!execution) {
        const step = script[slot];
        const previous = trace.at(-1);
        if (previous)
          assert.equal(
            sessionId !== previous.sessionId,
            !!(step.rotated || step.fault === "archived" || step.fault === "missing"),
          );
        assert.equal(sessionId, db.select().from(assistants).get()!.mainSessionId);
        assert.equal(Boolean(active), Boolean(step.live));
        assert.equal(intent, "followup");
        assert.deepEqual(content, [{ type: "text", text: userText }]);
        if (step.live) {
          const match =
            /^<system-reminder>The user sent a new message while you were working: ("[^<>\r\n]*") Address it briefly if needed and fold it into your current work as you continue this turn\.<\/system-reminder>$/.exec(
              value.task,
            );
          assert.ok(match);
          assert.equal(JSON.parse(match[1]), step.task);
        } else assert.equal(value.task, step.task);
        assert.equal(typeof compactFirst, "boolean");
        const promptHash = createHash("sha256").update(userText).digest("hex");
        trace.push({ sessionId, compactFirst, envelope: value, promptHash, results: [] });
        saveTrace();
        const user = db.select().from(messages).where(eq(messages.id, clientMessageId)).get();
        assert.equal(user?.itemJson.role, "user");
        assert.deepEqual(user?.itemJson.parts, [{ type: "markdown", text: step.task }]);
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
        assistantText: overflow ? null : "PRIVATE_DRAFT",
      };
      turns.push(turn);
      if (!execution) slots.set(turn, slot);
      const receipt = !execution && script[slot].queuedStart ? { ...turn, status: "queued" } : turn;
      return json({ mode: "immediate", session: session(sessionId), turn: receipt });
    }
    throw new Error(`Unexpected upstream request: ${req.method} ${path}`);
  },
});

process.env.COHUB_WS_URL = upstream.url.origin;
const env = {
  NODE_ENV: "test",
  COBO_DB_PATH:
    process.argv[4] ??
    (script.some((step) => step.live) ? join(workspace, "../cobo.sqlite") : ":memory:"),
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
    if (
      script.some((step) => step.lateReport) &&
      /^\/api\/internal\/cli\/(wake|report)$/.test(new URL(req.url).pathname)
    )
      callback ??= req.clone();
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
