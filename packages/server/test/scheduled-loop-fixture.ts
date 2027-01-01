import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { createApiRuntime } from "../src";
import { findUser, registerUser } from "../src/auth/users";
import { loopSettlementPath } from "../src/provision/hooks";
import { serverOptions } from "../src/server";
import { agentMemoryFixture } from "./agent-memory-fixture";
import { sandbox } from "./parity-cli";

const workspace = process.argv[2];
const hostname = "127.0.0.1";
const api = Bun.serve({ hostname, port: 0, fetch: () => new Response(null, { status: 503 }) });
const cli = sandbox(workspace, api.url.origin);
const userUuid = "alice";
const spaceId = "personal-alice";
const space = { id: spaceId, userUuid };
const root = `/api/spaces/${spaceId}`;
const sessions = new Set<string>();
const memory = agentMemoryFixture({ workspace, space, sessions, files: [], script: [] });
const turnId = randomUUID();
const jobId = randomUUID();
const json = Response.json;
let hook = "";
let completed = false;
type Registration = {
  sessionId: string;
  content: { type: string; text: string }[];
  schedule: { mode: string; cronExpression: string; timezone: string };
  mode: string;
  harness: string;
  accessMode: string;
};
let registered: Registration | undefined;

// The synthetic tick must replay the SDK's registered prompt verbatim.
const upstream = Bun.serve({
  hostname,
  port: 0,
  async fetch(req) {
    const { pathname: path, searchParams } = new URL(req.url);
    const auth = req.headers.get("authorization")!;
    const execution = cli.issued.has(auth);
    assert.ok(execution || auth === "Bearer fixture-alice");
    if (path === "/api/me" && execution) return json({ uuid: userUuid });
    if (path === "/api/spaces") return json({ space });
    if (path === root) return json(space);
    if (path === `${root}/sessions`) {
      const id = randomUUID();
      sessions.add(id);
      return json({ session: { id, spaceId, userUuid } });
    }
    const id = path.split("/")[3];
    if (sessions.has(id)) {
      const session = { id, spaceId, userUuid };
      if (path === `/api/sessions/${id}`) return json({ session });
      if (registered && path === `/api/sessions/${registered.sessionId}/turns/${turnId}`) {
        const { sessionId, content, mode, harness, accessMode } = registered;
        const turn = {
          id: turnId,
          sessionId,
          userUuid,
          executionKind: "agent",
          meta: { mode, harness, accessMode },
          userContent: content,
          status: completed ? "completed" : "running",
          assistantText: completed ? `PRIVATE_NO_CHANGE\n${content[0].text}` : null,
        };
        return json({ session, turn });
      }
    }
    if (path === `${root}/mods`) {
      const mount = {
        spaceId,
        modSpaceId: "platform",
        mountPath: "/mods/cobo",
        mountSlug: "cobo",
        enabled: true,
      };
      return json({ items: [mount] });
    }
    if (path === `${root}/commands`) {
      cli.probe((await req.json()).command);
      return json({ taskRunId: "probe" });
    }
    if (path === "/api/tasks/probe")
      return json({ run: { id: "probe", spaceId, status: "completed" } });
    if (path === `${root}/fs/file`) {
      const write = req.method === "PUT" ? await req.clone().json() : undefined;
      if ((write?.path ?? searchParams.get("path")) === loopSettlementPath) {
        if (write) {
          hook = write.content;
          return json({ ok: true });
        }
        if (!hook) return json({ code: "path_not_found" }, { status: 404 });
        const path = loopSettlementPath;
        return json({ path, content: hook, size: hook.length, mtimeMs: 1, encoding: "utf-8" });
      }
    }
    if (path === `${root}/prompt`) {
      assert.ok(!execution && !registered);
      registered = await req.json();
      assert.ok(registered && sessions.has(registered.sessionId));
      const { mode, harness, accessMode, schedule } = registered;
      assert.deepEqual(
        [mode, harness, accessMode, schedule.mode],
        ["agent", "cohub", "full_access", "repeat"],
      );
      return json({ mode: "repeat", cronJobId: jobId });
    }
    if (path === "/api/cron-jobs") {
      assert.equal(searchParams.get("spaceId"), spaceId);
      assert.ok(registered && !execution);
      const { schedule, sessionId } = registered;
      return json({ jobs: [{ ...schedule, id: jobId, spaceId, sessionId, enabled: true }] });
    }
    const result = await memory.handle(req);
    if (result) return result;
    throw new Error(`Unexpected SDK request: ${req.method} ${path}`);
  },
});

process.env.COHUB_WS_URL = upstream.url.origin;
const env = {
  NODE_ENV: "test",
  COBO_DB_PATH: join(workspace, "../cobo.sqlite"),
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
auth.hasSession = () => true;
auth.readPrincipal = async () => ({ ...findUser(db, profile)!, accessToken: "fixture-alice" });
const options = await serverOptions(env, () => app);
const actions: [string, number][] = [];
api.reload({
  async fetch(req, server) {
    const path = new URL(req.url).pathname;
    const response = await options.fetch(req, server);
    if (path.startsWith("/api/internal/cli/"))
      actions.push([path.split("/").at(-1)!, response.status]);
    return response;
  },
});
console.log(api.url.origin);
await once(process.stdin, "data");
assert.match(hook, /cobo hook settled/);
assert.ok(registered);
const { sessionId, content: userContent, schedule } = registered;
const { token } = cli.issue(userUuid, spaceId, sessionId, turnId);
assert.equal((await cli.run(token, ["bot", "list"])).botId, "cos");
assert.deepEqual((await cli.run(token, ["memory", "list", "--scope", "shared"])).entries, []);
await cli.run(token, ["loop", "list"], 403);
completed = true;

const iat = Math.floor(Date.now() / 1000);
const scopes = ["space.view", "file.view", "session.view", "session.prompt.fullaccess"];
const grant = {
  actorUserId: userUuid,
  spaceId,
  sessionId,
  turnId,
  source: "hook",
  scopes,
  iat,
  exp: iat + 60,
};
const bearer = [{ alg: "HS256", typ: "JWT" }, grant]
  .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
  .join(".");
const authorization = `Bearer ${bearer}.${randomBytes(32).toString("base64url")}`;
cli.issued.set(authorization, []);
const eventId = randomUUID();
const payload = {
  eventId,
  eventType: "session.turn.finalized",
  hookPath: loopSettlementPath,
  spaceId,
  sessionId,
  turnId,
};
const response = await fetch(`${api.url.origin}/api/internal/cli/hook-settled`, {
  method: "POST",
  headers: { authorization, "content-type": "application/json" },
  body: JSON.stringify({ deliveryKey: eventId, payload }),
});
assert.equal(response.status, 200);
console.log(JSON.stringify({ userContent, schedule, actions, jobId, turnId }));
