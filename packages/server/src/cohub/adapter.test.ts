import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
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

function offlineSdk(foreign?: "mount" | "session" | "setup") {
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
  const observed = { setups: 0, challenges: 0, cronChecks: 0 };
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
        return Response.json({
          session: { id: sessionId, spaceId: foreign === "session" ? "other" : spaceId },
        });
      case "GET /api/spaces/space/mods":
        return Response.json({
          items: [
            {
              id: "mount",
              enabled: true,
              spaceId,
              modSpaceId,
              mountSlug: "cobo",
              mountPath: foreign === "mount" ? "/mods/other" : "/mods/cobo",
            },
          ],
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
        expect(body.path).not.toStartWith(".cohub/cobo/");
        const file = set(body.path, body.content);
        if (body.path === "goals/cobo-probe.json") {
          expect(observed.setups).toBe(1);
          expect(files.has(".cohub/cobo/probe.json")).toBeTrue();
          const { nonce, version } = JSON.parse(body.content);
          expect(version).toBe(1);
          expect(nonce).toMatch(/^[a-f0-9-]{36}$/);
          const digest = (name: string) =>
            createHash("sha256")
              .update(files.get(`.cohub/hooks/${name}.yml`)!.content)
              .digest("hex");
          set(
            ".cohub/cobo/hook-probe.json",
            JSON.stringify({
              version,
              nonce,
              eventId: "event",
              hookPath: ".cohub/hooks/10-fs-sync.yml",
              origin,
              checkedAt: Date.now(),
              digests: {
                "00-turn-settled.yml": digest("00-turn-settled"),
                "10-fs-sync.yml": digest("10-fs-sync"),
              },
            }),
          );
          observed.challenges++;
        }
        return Response.json(file);
      }
      case "POST /api/spaces/space/commands":
        if (body.command.includes("/mods/cobo/.cohub/setup.sh")) {
          expect(body.command).toContain("mkdir -p goals deliverables");
          expect(body.command).toContain("test -x .cohub/cobo/bin/cobo");
          observed.setups++;
          return Response.json({ taskRunId: "setup" });
        }
        if (body.command.includes("test ! -e .agents/SYSTEM.md")) {
          expect(body.command).toContain("test ! -L .agents && test ! -L .agents/SYSTEM.md");
          return Response.json({ taskRunId: "task" });
        }
        expect(body.command).toContain("/mods/cobo/bin/cobo probe");
        expect(body.command).toContain("00-turn-settled.yml");
        expect(body.command).not.toContain("offline");
        set(
          ".cohub/cobo/probe.json",
          JSON.stringify({ ok: true, version: 1, origin, checkedAt: 1 }),
        );
        return Response.json({ taskRunId: "task" });
      case "GET /api/tasks/setup":
      case "GET /api/tasks/task":
        return Response.json({
          run: {
            id: pathname.split("/").at(-1),
            status: "completed",
            spaceId: foreign === "setup" ? "other" : spaceId,
          },
        });
      case "POST /api/spaces/space/prompt": {
        expect(body.sessionId).toBe(sessionId);
        expect(body.content).toEqual([{ type: "text", text: "Hi" }]);
        if (body.schedule) {
          expect(body.schedule.mode).toBe("repeat");
          jobs.push({ ...body.schedule, sessionId, id: "job", enabled: true });
          return Response.json({ mode: "repeat", cronJobId: "job" });
        }
        expect(body.clientMessageId).toBe("product-id");
        return Response.json({
          mode: "immediate",
          session: { id: sessionId, spaceId },
          turn: { ...turn, status: "running" },
        });
      }
      case "GET /api/cron-jobs":
        if (!jobs.length) observed.cronChecks++;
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
  return { client, finish, observed };
}

test.each(["mount", "session", "setup"] as const)(
  "SDK refuses a foreign %s before issuing the challenge",
  async (foreign) => {
    const { client, observed } = offlineSdk(foreign);
    try {
      const adapter = new SdkCohubAdapter("u", client);
      await expect(
        provisionAssistant(adapter, {
          origin,
          modSpaceId,
          binding: { spaceId, mainSessionId: sessionId },
        }),
      ).rejects.toThrow(/Unexpected Cobo mount|Session not found in this space|Cobo probe failed/);
      expect(observed.challenges).toBe(0);
    } finally {
      await client.disconnect();
      client.dispose();
    }
  },
);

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
  const { client, finish, observed } = offlineSdk();
  try {
    const fake = new FakeCohubAdapter("u", () => ["你", "好"]);
    const memory = await exercise(fake, () => {});
    const sdk = await exercise(new SdkCohubAdapter("u", client), () => {
      finish("foreign", "wrong");
      finish(turn.id, "你好");
    });
    expect(observed).toEqual({ setups: 1, challenges: 1, cronChecks: 1 });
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
