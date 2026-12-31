import { randomBytes } from "node:crypto";
import { createCoboClient } from "../../sdk/src";
import { findUser, registerUser } from "../src/auth/users";
import { createApiRuntime } from "../src";
import { serverOptions } from "../src/server";

export const proposal = {
  model: "fixture-image",
  prompt: "蓝色铅笔，白纸，柔和日光。\nA blue pencil on white paper.",
};
export const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const command = `node /mods/cobo/tools/cobo image propose <<'COBO'\n${JSON.stringify(proposal)}\nCOBO`;
const json = Response.json;

export function imageFixture(dbPath = ":memory:") {
  const state = {
    amount: 0.033602 as number | null,
    fault: "",
    command,
    proposal: { ...proposal },
    estimates: [] as unknown[],
    creates: [] as unknown[],
    imports: 0,
    writes: 0,
    output: [
      {
        type: "image",
        source: { type: "base64", mediaType: "image/png", data: png.toString("base64") },
      },
    ] as unknown[],
    task: {} as Record<string, unknown>,
  };
  const files = new Map<string, Buffer<ArrayBuffer>>();
  let serial = 0;
  let userText = "";
  let target = "";
  let selected = "";
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname: path, searchParams } = new URL(req.url);
      const { fault } = state;
      const userUuid = path.startsWith("/archive/")
        ? "alice"
        : /^Bearer fixture-(alice|bob)$/.exec(req.headers.get("authorization") ?? "")?.[1];
      if (!userUuid) return new Response(null, { status: 401 });
      const body = req.method === "GET" ? null : await req.json();
      const spaceId = `personal-${userUuid}`;
      const space = { id: spaceId, userUuid };
      const root = `/api/spaces/${spaceId}`;
      if (path === "/api/spaces") return json({ space });
      if (path === root) return json(space);
      if (path === `${root}/sessions`)
        return json({ session: { id: crypto.randomUUID(), spaceId, userUuid } });
      if (path === `${root}/mods`)
        return json({
          items: [
            {
              spaceId,
              enabled: true,
              modSpaceId: "platform",
              mountPath: "/mods/cobo",
              mountSlug: "cobo",
            },
          ],
        });
      if (path === `${root}/commands`) return json({ taskRunId: "probe" });
      if (path === "/api/tasks/probe")
        return json({
          run: { id: "probe", status: "completed", spaceId, result: { exitCode: 0 } },
        });
      if (path === `${root}/fs/stat`) return json({ code: "path_not_found" }, { status: 404 });
      if (path === `${root}/fs/file` && body.exclusive === true && body.encoding === "base64") {
        state.writes++;
        const data = Buffer.from(body.content, "base64");
        files.set(body.path, fault === "changed" ? Buffer.from("changed") : data);
        return json({ path: body.path, created: true, size: data.length });
      }
      if (path === `${root}/fs/uploads`) {
        state.imports++;
        if (fault === "denied") return new Response(null, { status: 403 });
        const [{ id, relativePath, downloadUrl }] = body.entries;
        target = `${body.destination.targetDir}/${relativePath}`;
        return json({ uploadId: "upload", entries: [{ id, downloadUrl }] });
      }
      if (path === `${root}/fs/uploads/upload/complete`) {
        files.set(target, png);
        return json({ ok: true, uploaded: [{ path: target, created: true, size: png.length }] });
      }
      if (path === `${root}/fs/download`) return new Response(files.get(searchParams.get("path")!));
      const sending = path === `${root}/prompt`;
      if (sending) {
        serial++;
        userText = body.content[0].text;
        selected = body.sessionId;
      }
      const sessionId = path.startsWith("/api/sessions/") ? path.split("/")[3] : selected;
      const base = `/api/sessions/${sessionId}`;
      const session = { id: sessionId, spaceId, userUuid };
      if (path === base) return json({ session });
      const turnId = `private-turn-${serial}`;
      const turn = {
        id: turnId,
        sessionId,
        userUuid,
        userText,
        status: "completed",
        executionKind: "agent",
        assistantText: "[image]",
        intermediateSummary: { toolCallCount: 1 },
        intermediateIndex: { messagesObjectKey: "messages" },
      };
      if (sending) return json({ mode: "immediate", session, turn });
      if (path === `${base}/turns/${turnId}`)
        return json({
          session,
          turn: {
            ...turn,
            ...(fault === "mismatch" && { userText: "wrong" }),
            ...(fault === "marker" && { intermediateSummary: null }),
          },
        });
      if (path.endsWith("/signed-urls"))
        return json({
          urls: Object.fromEntries(
            body.objectKeys.map((key: string) => [key, new URL(`/archive/${key}`, req.url).href]),
          ),
        });
      const archive = { version: 1, spaceId, sessionId, turnId };
      if (path === "/archive/messages")
        return json({
          ...archive,
          messages: [{ id: "call", role: "assistant", sessionId, toolCallsObjectKey: "tools" }],
        });
      if (path === "/archive/tools")
        return json({
          ...archive,
          messageId: "call",
          turnId: fault === "stale" ? "old" : turnId,
          toolCalls: [
            {
              name: "bash",
              input: { command: state.command },
              result: {
                isError: fault === "tool",
                content: JSON.stringify({
                  ok: true,
                  version: 1,
                  kind: "image",
                  ...state.proposal,
                  amountUsd: 999,
                }),
              },
            },
          ],
        });
      if (path === "/api/models" && searchParams.get("modelType") === "multimodal")
        return json({
          models: [
            {
              model: proposal.model,
              schema: "neta.generation.model.v1",
              category: fault === "video" ? "video" : "image",
              content: { input: [{ type: "text" }] },
            },
          ],
        });
      if (path === "/api/generations/estimate") {
        state.estimates.push(body);
        return json({ amountUsd: state.amount });
      }
      if (path === "/api/generations") {
        const taskRunId = `private-run-${state.creates.push(body)}`;
        if (fault === "lost") return new Response(null, { status: 401 });
        if (fault === "redirect") return Response.redirect(req.url, 307);
        return json({
          taskRunId,
          taskType: "generation",
          status: "pending",
          effectiveCount: fault === "multiple" ? 2 : 1,
        });
      }
      if (path.startsWith("/api/tasks/private-run-"))
        return json({
          run: {
            id: path.split("/").at(-1),
            taskType: "generation",
            spaceId,
            userUuid,
            sessionId: null,
            turnId: null,
            status: "completed",
            payload: { data: state.creates.at(-1) },
            result: {
              model: proposal.model,
              output: state.output,
              cost: 5000,
              billing: { amountUsd: 0.01, status: "recorded", reason: "private-reason" },
            },
            ...state.task,
          },
        });
      return new Response(null, { status: 404 });
    },
  });
  async function start(browser = false) {
    const api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(null, { status: 503 }),
    });
    const origin = api.url.origin;
    const env = {
      NODE_ENV: "test",
      COBO_DB_PATH: dbPath,
      COBO_INTEGRATION: "agent",
      COBO_ORIGIN: origin,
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
      close,
    } = createApiRuntime(env);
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
    auth.readPrincipal = async (req) =>
      principals.get(req.headers.get("cookie") ?? "alice") ?? null;
    auth.hasSession = () => true;
    api.reload({ fetch: browser ? (await serverOptions(env, () => app)).fetch : app.fetch });
    const client = (name = "alice", from = origin) =>
      createCoboClient({
        origin,
        fetch: (url, init) => {
          const headers = new Headers(init.headers);
          headers.set("cookie", name);
          if (from) headers.set("origin", from);
          return fetch(url, { ...init, headers });
        },
      });
    return {
      db,
      origin,
      client,
      app,
      close: async () => {
        await api.stop(true);
        await close();
      },
    };
  }
  return { state, start, close: () => upstream.stop(true) };
}

if (import.meta.main) console.log((await imageFixture().start(true)).origin);
