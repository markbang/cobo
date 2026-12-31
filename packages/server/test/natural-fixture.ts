import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { SessionFileRecord } from "@neta-art/cohub";
import { createApiRuntime } from "../src";
import { findUser, registerUser } from "../src/auth/users";
import { serverOptions } from "../src/server";
import { agentMemoryFixture } from "./agent-memory-fixture";

const workspace = process.argv[2];
const script: {
  task: string;
  answer: string;
  beforeTool?: string;
  afterTool?: string;
  lookup?: boolean;
  file?: { name: string; content: string };
}[] = JSON.parse(process.argv[3]);
const userUuid = "alice";
const spaceId = "personal-alice";
const space = { id: spaceId, userUuid };
const root = `/api/spaces/${spaceId}`;
const json = Response.json;
const sessions = new Set<string>();
const files: SessionFileRecord[] = [];
const memory = agentMemoryFixture({ workspace, space, sessions, files, script });
let turn: {
  sessionId: string;
  id: string;
  sequence: number;
  userUuid: string;
  userText: string;
  executionKind: string;
  status: string;
  assistantText?: string;
  intermediateSummary?: { toolCallCount: number };
};
let advance: (step: string) => void;
createInterface({ input: process.stdin }).on("line", (step) =>
  step === "pass" ? memory.release() : advance(step),
);

const upstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  error(error) {
    console.error(error);
    process.exit(1);
  },
  async fetch(req, server) {
    const { pathname: path, searchParams } = new URL(req.url);
    if (path === "/ws" && server.upgrade(req)) return;
    assert.equal(req.headers.get("authorization"), "Bearer fixture-alice");
    const handled = await memory.handle(req);
    if (handled) return handled;
    if (path === "/api/spaces") return json({ space });
    if (path === root) return json(space);
    if (path === `${root}/sessions`) {
      const id = crypto.randomUUID();
      sessions.add(id);
      return json({ session: { id, spaceId, userUuid } });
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
      assert.match((await req.json()).command, /cobo-delivery-v[12]/);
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
    if (path === `${root}/prompt`) {
      const { sessionId, content, mode, harness, accessMode } = await req.json();
      assert.deepEqual([mode, harness, accessMode], ["agent", "cohub", "full_access"]);
      assert.ok(sessions.has(sessionId));
      if (turn) assert.equal(sessionId, turn.sessionId);
      const sequence = (turn?.sequence ?? 0) + 1;
      const userText = content[0].text;
      const { task, bot } = JSON.parse(userText);
      assert.equal(task, script[sequence - 1].task);
      assert.equal(bot.slug, "cos");
      turn = {
        id: crypto.randomUUID(),
        sessionId,
        userUuid,
        userText,
        sequence,
        status: "running",
        executionKind: "agent",
      };
      return json({ mode: "immediate", session: { id: sessionId, spaceId, userUuid }, turn });
    }
    const id = path.split("/")[3];
    const base = `/api/sessions/${id}`;
    const session = { id, spaceId, userUuid };
    if (sessions.has(id) && path === base) return json({ session });
    if (id === turn?.sessionId) {
      if (path === `${base}/turns/stream-snapshot`) return json({ snapshot: null });
      if (path === `${base}/turns/${turn.id}`) return json({ session, turn });
      if (path === `${base}/files`) return json({ sessionId: id, files });
    }
    throw new Error(`Unexpected upstream request: ${req.method} ${path}`);
  },
  websocket: {
    message(ws, raw) {
      const { type, payload } = JSON.parse(raw.toString());
      function emit(type: string, payload: object) {
        ws.send(
          JSON.stringify({
            id: crypto.randomUUID(),
            timestamp: Date.now(),
            domain: type.split(".")[0],
            type,
            spaceId,
            sessionId: turn?.sessionId,
            payload,
          }),
        );
      }
      if (type === "auth") {
        assert.equal(payload.token, "fixture-alice");
        emit("system.auth.ok", { connectionId: crypto.randomUUID() });
      }
      if (type !== "subscribe") return;
      emit("system.subscribe.ok", { rooms: payload.rooms });
      const { beforeTool, afterTool, lookup, answer, file } = script[turn.sequence - 1];
      function patch(messageOrdinal: number, seq: number, ops: object[]) {
        emit("session.turn.patch", {
          turnId: turn.id,
          messageId: `message-${messageOrdinal}`,
          messageOrdinal,
          baseSeq: seq - 1,
          seq,
          ops,
        });
      }
      function text(message: number, value: string) {
        patch(message, 1, [{ o: "append", p: "/message/content/blocks/0/text", v: value }]);
      }
      function finish() {
        if (file) {
          const { outputDir } = JSON.parse(turn.userText);
          assert.match(outputDir, /^bots\/cos\/deliverables\/[a-f0-9-]{36}$/);
          assert.match(file.name, /^清单\.(csv|md)$/);
          const path = `${outputDir}/${file.name}`;
          mkdirSync(join(workspace, outputDir), { recursive: true });
          writeFileSync(join(workspace, path), file.content, { flag: "wx" });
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
        }
        turn.status = "completed";
        turn.assistantText = answer;
        memory.main(turn);
        turn.intermediateSummary ??= { toolCallCount: file || beforeTool || lookup ? 1 : 0 };
        emit("session.turn.finalized", { turn });
      }
      if (!beforeTool) return finish();
      // The browser advances the model only after seeing each unfinished message via SSE.
      text(0, beforeTool);
      advance = (step) => {
        if (step === "finish") return finish();
        assert.equal(step, "tool");
        patch(0, 2, [
          {
            o: "add",
            p: "/message/content/blocks/1",
            v: {
              type: "tool_use",
              id: "lookup",
              name: "read",
              input: { path: "PRIVATE_TOOL_INPUT" },
            },
          },
          {
            o: "add",
            p: "/message/content/blocks/2",
            v: { type: "tool_result", tool_use_id: "lookup", content: "PRIVATE_TOOL_RESULT" },
          },
        ]);
        text(1, afterTool!);
      };
    },
  },
});

process.env.COHUB_WS_URL = upstream.url.origin;
const api = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response(null, { status: 503 }),
});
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
