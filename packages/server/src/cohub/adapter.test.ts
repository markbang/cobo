import { expect, test } from "bun:test";
import { createCohubClient } from "@neta-art/cohub";
import { createVerifiedCron, provisionAssistant } from "../provision";
import { updateGoal } from "../space-fs";
import {
  FakeCohubAdapter,
  SdkCohubAdapter,
  type CohubAdapter,
  type CronJob,
  type SpaceText,
} from "./index";

const origin = "https://cobo.example";
const modSpaceId = "mod";
const spaceId = "space";
const sessionId = "main";
const turn = { id: "turn", sessionId };

function offlineSdk() {
  let receive: (event: MessageEvent) => void;
  class Socket {
    readyState = 0;
    onopen = null;
    onerror = null;
    onclose = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    constructor() {
      receive = (event) => this.onmessage?.(event);
    }
    close() {}
    send() {}
  }
  const files = new Map<string, SpaceText>();
  const jobs: CronJob[] = [];
  let conflict = true;
  let version = 0;
  function set(path: string, content: string) {
    const file = { content, size: Buffer.byteLength(content), mtimeMs: ++version };
    files.set(path, file);
    return file;
  }
  const respond = async (input: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer offline");
    const { pathname, searchParams } = new URL(input);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const space = { id: spaceId, userUuid: "u" };
    switch (`${init.method ?? "GET"} ${pathname}`) {
      case "POST /api/spaces":
        expect(body.extraEnv).toEqual([{ name: "COBO_ORIGIN", value: origin }]);
        expect(body.mods).toEqual([{ modSpaceId, mountSlug: "cobo" }]);
        return Response.json({ space });
      case "GET /api/spaces/space":
        return Response.json(space);
      case "POST /api/spaces/space/sessions":
        return Response.json({
          session: { id: body.title === "Cobo" ? sessionId : "memory", spaceId },
        });
      case "GET /api/sessions/main":
        return Response.json({ session: { id: sessionId, spaceId } });
      case "GET /api/spaces/space/mods":
        return Response.json({
          items: [{ id: "mount", enabled: true, modSpaceId, mountSlug: "cobo" }],
        });
      case "GET /api/spaces/space/fs/file": {
        const path = searchParams.get("path")!;
        const file = files.get(path);
        if (!file) return Response.json({ code: "path_not_found" }, { status: 404 });
        return Response.json({ ...file, path, encoding: "utf-8" });
      }
      case "PUT /api/spaces/space/fs/file": {
        expect(body.encoding).toBe("utf-8");
        if (body.path === "goals/a.md" && conflict) {
          conflict = false;
          set(body.path, "新");
          return Response.json({ code: "version_conflict" }, { status: 409 });
        }
        const current = files.get(body.path);
        expect(body.expected).toEqual(current && { size: current.size, mtimeMs: current.mtimeMs });
        return Response.json(set(body.path, body.content));
      }
      case "POST /api/spaces/space/commands":
        expect(body.command).toContain("/mods/cobo/bin/cobo probe");
        expect(body.command).toContain("00-turn-settled.yml");
        expect(body.command).not.toContain("offline");
        set(
          ".cohub/cobo/probe.json",
          JSON.stringify({ ok: true, version: 1, origin, checkedAt: 1 }),
        );
        return Response.json({ taskRunId: "task" });
      case "GET /api/tasks/task":
        return Response.json({ run: { status: "completed", spaceId } });
      case "POST /api/spaces/space/prompt": {
        expect(body.sessionId).toBe(sessionId);
        expect(body.content).toEqual([{ type: "text", text: "Hi" }]);
        if (body.schedule) {
          expect(body.schedule.mode).toBe("repeat");
          jobs.push({ ...body.schedule, sessionId, id: "job", enabled: true });
          return Response.json({ mode: "repeat", cronJobId: "job" });
        }
        expect(body.clientMessageId).toBe("product-id");
        return Response.json({ mode: "immediate", turn: { ...turn, status: "running" } });
      }
      case "GET /api/cron-jobs":
        expect(searchParams.get("spaceId")).toBe(spaceId);
        return Response.json({
          jobs: [...jobs.map((job) => ({ ...job, spaceId })), { spaceId: "other", id: "other" }],
        });
      case "GET /api/sessions/main/turns/stream-snapshot":
        return Response.json({
          snapshot: {
            version: 2,
            spaceId,
            sessionId,
            turnId: turn.id,
            seq: 1,
            intermediateMessages: [],
            current: {
              content: [
                { type: "thinking", thinking: "private" },
                { type: "text", text: "你" },
              ],
            },
          },
        });
      default:
        throw new Error(`Unexpected SDK request: ${pathname}`);
    }
  };
  const client = createCohubClient({
    baseUrl: "https://offline.invalid",
    fetch: respond as typeof fetch,
    getAccessToken: () => "offline",
    websocket: { url: "wss://offline.invalid", autoReconnect: false, WebSocketImpl: Socket },
  });
  const finish = (id: string, assistantText: string) => {
    const data = JSON.stringify({
      id: "event",
      timestamp: 1,
      domain: "session",
      type: "session.turn.finalized",
      spaceId,
      sessionId,
      payload: { turn: { ...turn, id, status: "completed", assistantText } },
    });
    receive(new MessageEvent("message", { data }));
  };
  return { client, finish };
}

async function exercise(adapter: CohubAdapter, finish: () => void) {
  const { space, mainSessionId } = await provisionAssistant(adapter, { origin, modSpaceId });
  const reopened = await adapter.getSpace(space.id);
  await reopened.checkSession(mainSessionId);
  const job = await createVerifiedCron(reopened, {
    sessionId: mainSessionId,
    text: "Hi",
    timezone: "UTC",
    cronExpression: "0 9 * * *",
  });
  expect((await reopened.listCronJobs()).map((item) => item.id)).toEqual([job.id]);
  await expect(reopened.toggleCronJob("other", true)).rejects.toThrow("Unknown");
  const replies = [];
  for await (const part of reopened.stream({
    sessionId: mainSessionId,
    text: "Hi",
    clientMessageId: "product-id",
    signal: AbortSignal.timeout(2_000),
  })) {
    replies.push(part);
    if (replies.length === 1) finish();
  }
  expect(replies[0]).toMatchObject({ text: "你", done: false });
  expect(replies.at(-1)).toEqual({ text: "你好", turnId: replies[0].turnId, done: true });
  return reopened;
}

test("in-memory and SDK adapters agree on provisioning, scheduled prompts and streamed turn snapshots", async () => {
  const { client, finish } = offlineSdk();
  try {
    const fake = new FakeCohubAdapter("u", () => ["你", "好"]);
    const memory = await exercise(fake, () => {});
    const sdk = await exercise(new SdkCohubAdapter("u", client), () => {
      finish("foreign", "wrong");
      finish(turn.id, "你好");
    });
    const hook = ".cohub/hooks/10-fs-sync.yml";
    expect((await sdk.files.read(hook))?.content).toEqual((await memory.files.read(hook))?.content);
    expect(
      (
        await updateGoal(sdk.files, "goals/a.md", (file) => (file?.content ?? "") + "!")
      )._unsafeUnwrap(),
    ).toBe("新!");
    await expect(new SdkCohubAdapter("other", client).getSpace(spaceId)).rejects.toThrow("owner");
  } finally {
    await client.disconnect();
    client.dispose();
  }
});
