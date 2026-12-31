import { afterEach, expect, test } from "bun:test";
import { createCohubClient } from "@neta-art/cohub";
import { ownerReportTask } from "../cli/native";
import { loopPrompt } from "../loops";
import { SdkCohubAdapter } from "./sdk";

const userUuid = "owner";
const spaceId = "mine";
const sessionId = "main";
const session = { id: sessionId, spaceId, userUuid };
const turn = { id: "new", sessionId, userUuid, executionKind: "agent", status: "queued" };
const prompt = { sessionId, text: "check\nprogress", clientMessageId: "delivery", native: true };
const defaults = {
  mode: "agent",
  accessMode: "full_access",
  harness: "cohub",
  model: "gpt-6.3-astra",
  thinkingLevel: "high",
  contextWindow: 400_000,
};
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const previous = {
  ...turn,
  status: "completed",
  sequence: 1,
  provider: "other",
  model: "custom",
  completedAt: ago(10),
};
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

async function fixture() {
  const observed = {
    requests: [] as string[],
    prompts: [] as Record<string, unknown>[],
    commands: [] as string[],
  };
  const state = {
    session: { ...session, activeTurn: null as { id: string } | null },
    worker: { ...session, id: "worker" },
    accepted: { ...turn } as Record<string, unknown>,
    readback: {
      ...turn,
      status: "completed",
      userText: "check progress",
      userContent: [{ type: "text", text: prompt.text }],
      assistantText: "[file] secret",
      assistantContent: [
        { type: "text", text: "[file] private" },
        { type: "tool_result", text: "raw" },
      ],
      intermediateSummary: { toolCallCount: 3 },
    } as Record<string, unknown>,
    history: [previous] as Record<string, unknown>[],
    ttl: { short: 300, long: 3600 } as Record<string, number>,
    steered: { ...turn, intent: "steer" },
    replacement: "",
    mounted: true,
    webhookLists: [] as unknown[][],
    exitCode: 0,
    legacyFile: null as { path: string; lastTurnId: string } | null,
  };
  const client = createCohubClient({
    baseUrl: "https://offline.invalid",
    getAccessToken: () => "offline",
    fetch: (async (url: string, init: RequestInit) => {
      const { pathname } = new URL(url);
      const request = `${init.method ?? "GET"} ${pathname}`;
      observed.requests.push(request);
      const body = init.body && JSON.parse(String(init.body));
      switch (request) {
        case "GET /api/spaces/mine":
          return Response.json({ id: spaceId, userUuid });
        case "GET /api/spaces/mine/webhooks": {
          expect(new Headers(init.headers).get("authorization")).toBe("Bearer offline");
          const items = state.webhookLists.shift();
          return items ? Response.json({ items }) : new Promise<Response>(() => {});
        }
        case "GET /api/sessions/main":
          return Response.json({ session: state.session });
        case "GET /api/sessions/main/turns/index":
          return Response.json({ session: state.session, turns: state.history });
        case "GET /api/models":
          return Response.json({
            cohub: [{ id: "custom", provider: "cohub", model: { promptCache: { short: 7200 } } }],
            other: [{ id: "custom", provider: "other", model: { promptCache: state.ttl } }],
          });
        case "POST /api/spaces/mine/sessions":
          return Response.json({ session: state.worker });
        case "POST /api/spaces/mine/prompt":
          observed.prompts.push(body);
          if (body.schedule) return Response.json({ mode: "repeat", cronJobId: "job", sessionId });
          if (state.replacement) state.session.activeTurn = { id: state.replacement };
          return Response.json({ mode: "immediate", session: state.session, turn: state.accepted });
        case "GET /api/sessions/main/turns/new":
          return Response.json({ session: state.session, turn: state.readback });
        case "GET /api/sessions/main/turns/active":
          return Response.json({
            session: state.session,
            turn: { ...turn, id: "active", status: "running" },
          });
        case "POST /api/spaces/mine/sessions/main/turns/new/steer":
          return Response.json({ ok: true, turn: state.steered, affectedTurns: [] });
        case "POST /api/spaces/mine/sessions/main/turns/new/cancel":
          return Response.json({ ok: true, turn: { ...turn, status: "cancelled" } });
        case "GET /api/sessions/main/files":
          return Response.json({
            sessionId,
            files: [{ ...state.legacyFile, lastTurnSequence: 4, kinds: ["write"] }],
          });
        case "GET /api/spaces/mine/fs/stat":
          if (state.legacyFile)
            return Response.json({ path: state.legacyFile.path, type: "file", size: 15 });
          return Response.json({ code: "path_not_found" }, { status: 404 });
        case "GET /api/spaces/mod/checkpoints/latest/fs/file":
          return Response.json({
            path: "AGENTS.md",
            encoding: "utf-8",
            content: "cobo-delivery-v2",
          });
        case "GET /api/spaces/mine/mods":
          if (!state.mounted) return Response.json({ items: [] });
          return Response.json({
            items: [
              {
                spaceId,
                enabled: true,
                mountSlug: "cobo",
                modSpaceId: "mod",
                mountPath: "/mods/cobo",
              },
            ],
          });
        case "POST /api/spaces/mine/commands":
          observed.commands.push(body.command);
          return Response.json({ taskRunId: "probe" });
        case "GET /api/tasks/probe":
          return Response.json({
            run: {
              id: "probe",
              spaceId,
              status: "completed",
              result: { exitCode: state.exitCode },
            },
          });
        default:
          throw new Error(`Unexpected SDK request: ${request}`);
      }
    }) as typeof fetch,
  });
  cleanups.push(() => client.dispose());
  const space = await new SdkCohubAdapter(userUuid, client).getSpace(spaceId);
  return { space, state, ...observed };
}

test("native wake accepts a queued ID without waiting or steering; use the prior model's TTL", async () => {
  const { space, state, prompts, requests } = await fixture();
  expect(await space.submit(prompt)).toBe("new");
  expect(prompts[0]).toEqual({
    ...defaults,
    sessionId,
    clientMessageId: "delivery",
    compactFirst: true,
    content: [{ type: "text", text: prompt.text }],
  });
  state.history[0] = { ...previous, cacheTtl: "1h" };
  await space.submit(prompt);
  state.ttl = { short: 300 };
  await space.submit(prompt);
  state.ttl = {};
  await space.submit(prompt);
  state.history[0] = { ...previous, completedAt: ago(46) };
  await space.submit(prompt);
  state.session.activeTurn = { id: "active" };
  await space.submit(prompt);
  expect(prompts.map((p) => p.compactFirst)).toEqual([true, false, true, false, true, false]);
  expect(requests.join(" ")).not.toMatch(/steer|turns\/new/);
});

test("worker creation checks the owner; native prompts carry explicit worker settings", async () => {
  const { space, state, prompts } = await fixture();
  expect(await space.createWorker!()).toBe("worker");
  state.worker.userUuid = "someone-else";
  await expect(space.createWorker!()).rejects.toThrow("worker session");
  state.history = [];
  const custom = {
    model: "custom",
    provider: "other",
    thinkingLevel: "low",
    contextWindow: 128_000,
  } as const;
  await space.submit({ ...prompt, ...custom });
  expect(prompts[0]).toMatchObject({ ...custom, mode: "agent", compactFirst: false });
  state.session.userUuid = "someone-else";
  await expect(space.submit(prompt)).rejects.toThrow("owner");
  expect(prompts).toHaveLength(1);
});

test("private web turn never subscribes to drafts, reads tool logs, or infers a file", async () => {
  const { space, state, prompts, requests } = await fixture();
  state.accepted = { ...turn, status: "running", assistantText: "draft" };
  const events: unknown[] = [];
  for await (const reply of space.stream({
    sessionId,
    text: prompt.text,
    outputDir: "bots/cos/deliverables/fresh",
    privateNotes: true,
    onAccepted: (id) => events.push(id),
    onFile: () => events.push("file"),
  }))
    events.push(reply);
  expect(prompts[0]).toMatchObject({ ...defaults, compactFirst: true });
  expect(events).toEqual(["new", { turnId: "new", done: true, text: "" }]);
  expect(requests.at(-1)).toBe("GET /api/sessions/main/turns/new");
  expect(requests.join(" ")).not.toMatch(/stream-snapshot|intermediate|\/files/);
});

test("even a synchronous private completion requires a verified canonical source and terminal status", async () => {
  const { space, state } = await fixture();
  state.accepted.status = "completed";
  const consume = async () => {
    const replies = [];
    for await (const reply of space.stream({ ...prompt, privateNotes: true })) replies.push(reply);
    return replies;
  };
  const canonical = state.readback;
  for (const patch of [
    { id: "stale" },
    { userUuid: "other" },
    { meta: { mode: "chat" } },
    { executionKind: "note" },
    { userText: "wrong" },
    { status: "failed" },
    { status: "running" },
  ]) {
    state.readback = { ...canonical, ...patch };
    await expect(consume()).rejects.toThrow();
  }
  for (const patch of [
    { sessionId: "foreign" },
    { intent: "compact" },
    { meta: { harness: "custom" } },
    { userText: "wrong" },
    { status: "cancelled" },
  ]) {
    state.accepted = { ...turn, ...patch };
    await expect(space.submit(prompt)).rejects.toThrow();
  }
});

test.each(["handoff", "report", "worker-report"] as const)(
  "native %s accepts a collapsed display only with the exact long multiline task",
  async (kind) => {
    const { space, state } = await fixture();
    const report = "Check  progress.\nVerify results.\n".repeat(50);
    const text =
      kind === "handoff"
        ? `[cobo-handoff] Review the launch plan.\n${JSON.stringify({ context: report })}`
        : ownerReportTask(kind, { report });
    const userText = text.replace(/\s+/g, " ").trim();
    const userContent = [{ type: "text", text }];
    state.accepted = { ...turn, userText, userContent };
    state.readback = { ...state.readback, userText, userContent };
    const submit = () => space.submit({ ...prompt, text });
    const id = await submit();
    expect(await space.waitNative!(sessionId, id, AbortSignal.timeout(1000))).toBe("completed");
    state.accepted.userText = `${userText} changed`;
    await expect(submit()).rejects.toThrow("Conflicting source text");
    state.accepted = { ...turn, userText, userContent: [{ type: "text", text: userText }] };
    await expect(submit()).rejects.toThrow("Native prompt rejected");
  },
);

test("agent loop settlement preserves the original multiline prompt and excludes private output", async () => {
  const { space, state } = await fixture();
  const original = loopPrompt({ id: "weekly", botId: "cos", title: "Review  changes" }, true);
  state.readback.userContent = [{ type: "text", text: original }];
  state.readback.userText = original.replace(/\s+/g, " ");
  expect(await space.settled(sessionId, "new", { native: true })).toEqual({
    prompt: original,
    text: "",
  });
  state.readback.userText = original;
  expect(await space.settled(sessionId, "new")).toEqual({
    prompt: original,
    text: "[file] private",
  });
});

test("agent loop settlement rejects display-only, contradictory and foreign evidence", async () => {
  const { space, state } = await fixture();
  const original = loopPrompt({ id: "weekly", botId: "cos", title: "Status" }, true);
  const canonical = {
    ...state.readback,
    userContent: [{ type: "text", text: original }],
    userText: original,
    status: "failed",
  };
  const settle = () => space.settled(sessionId, "new", { native: true });
  state.readback = canonical;
  expect(await settle()).toEqual({ prompt: original, text: "", failed: true });
  for (const patch of [
    { userContent: undefined },
    { userText: "other task" },
    { userContent: [...canonical.userContent, { type: "thinking", thinking: "notes" }] },
    { userUuid: "other" },
    { sessionId: "other" },
    { id: "other" },
    { meta: { mode: "chat" } },
  ]) {
    state.readback = { ...canonical, ...patch };
    await expect(settle()).rejects.toThrow();
  }
  state.readback = canonical;
  state.session.userUuid = "other";
  await expect(settle()).rejects.toThrow();
});

test("legacy recheck still binds an actual write to the source task and turn", async () => {
  const { space, state } = await fixture();
  state.readback.sequence = 4;
  const outputDir = "bots/cos/deliverables/legacy";
  const path = `${outputDir}/report.md`;
  const recheck = () =>
    space.recheckFile!("new", {
      sessionId,
      signal: AbortSignal.timeout(1000),
      targetFor: (source) => {
        expect(source).toBe(prompt.text);
        return { outputDir, legacyPath: path };
      },
    });
  state.legacyFile = { path, lastTurnId: "new" };
  expect(await recheck()).toBe(path);
  state.legacyFile.lastTurnId = "other";
  await expect(recheck()).rejects.toThrow("write evidence");
});

test("worker wait returns only verified outcomes and honours abort while queued", async () => {
  const { space, state } = await fixture();
  const wait = (signal = AbortSignal.timeout(1000)) => space.waitNative!(sessionId, "new", signal);
  expect(await wait()).toBe("completed");
  for (const status of ["failed", "interrupted", "cancelled", "merged"]) {
    state.readback.status = status;
    expect(await wait()).toBe("failed");
  }
  state.readback.status = "queued";
  await expect(wait(AbortSignal.timeout(20))).rejects.toThrow();
  state.readback.userUuid = "another";
  await expect(wait()).rejects.toThrow("Unverified");
});

test("steering verifies the active task then steers the newly queued prompt, not the running turn", async () => {
  const { space, state, requests, prompts } = await fixture();
  const steer = () =>
    space.steer!({ sessionId, turnId: "active", text: "stop", clientMessageId: "key" });
  state.session.activeTurn = { id: "other" };
  await expect(steer()).rejects.toThrow("no longer active");
  expect(prompts).toBeEmpty();
  state.session.activeTurn = { id: "active" };
  await steer();
  expect(prompts[0]).toMatchObject({
    intent: "followup",
    content: [{ type: "text", text: "stop" }],
    clientMessageId: "key",
  });
  expect(requests.at(-1)).toBe("POST /api/spaces/mine/sessions/main/turns/new/steer");
  state.steered.userUuid = "other";
  await expect(steer()).rejects.toThrow("Unverified");
  state.accepted.status = "running";
  await expect(steer()).rejects.toThrow("not queued");
  state.accepted.status = "queued";
  state.replacement = "different-task";
  await expect(steer()).rejects.toThrow("changed");
  expect(requests.at(-1)).toBe("POST /api/spaces/mine/sessions/main/turns/new/cancel");
});

test("only native schedules opt into agent defaults; legacy submit and direct chat are unchanged", async () => {
  const { space, state, prompts, requests } = await fixture();
  const cron = { sessionId, text: "task", cronExpression: "0 9 * * *", timezone: "UTC" };
  await space.createCronJob(cron);
  await space.createCronJob({ ...cron, native: true });
  expect(prompts[0]).not.toHaveProperty("mode");
  expect(prompts[1]).toEqual({ ...prompts[0], ...defaults });
  await space.submit({ sessionId, text: "full", compactFirst: true });
  expect(prompts[2]).toEqual({
    sessionId,
    compactFirst: true,
    content: [{ type: "text", text: "full" }],
  });
  state.accepted = { ...turn, status: "completed", assistantText: "hello" };
  const replies = [];
  for await (const reply of space.stream({ sessionId, text: "hi", chatSystem: "legacy" }))
    replies.push(reply);
  expect(replies).toEqual([{ turnId: "new", done: true, text: "hello" }]);
  expect(prompts[3]).toMatchObject({
    mode: "chat",
    accessMode: "read_only",
    systemPrompt: { text: "legacy" },
  });
  expect(requests.join(" ")).not.toContain("turns/index");
});

test("webhook readiness waits for the authorized registry, not a successful file write", async () => {
  const { space, state, requests } = await fixture();
  const name = "trigger-example";
  const entry = { name, path: `.cohub/hooks/${name}.yml`, action: "run", hasSecret: true };
  state.webhookLists.push([{ ...entry, name: "other" }], [entry]);
  await space.waitWebhooks!([name], AbortSignal.timeout(3_000));
  expect(requests.filter((request) => request.endsWith("/webhooks"))).toHaveLength(2);
  for (const items of [
    [entry, entry],
    [{ ...entry, path: ".cohub/hooks/other.yml" }],
    [{ ...entry, action: "prompt" }],
    [{ ...entry, hasSecret: false }],
  ]) {
    state.webhookLists.push(items);
    await expect(space.waitWebhooks!([name], AbortSignal.timeout(500))).rejects.toThrow(
      "Unexpected webhook registration",
    );
  }
  state.webhookLists.push([]);
  await expect(space.waitWebhooks!([name], AbortSignal.timeout(25))).rejects.toThrow();
  // No remaining response: a stalled registry read is also bounded.
  await expect(space.waitWebhooks!([name], AbortSignal.timeout(25))).rejects.toThrow();
  expect(requests.every((request) => request.startsWith("GET "))).toBeTrue();
});

test("an old v2-only checkpoint is refused before mounting or running setup", async () => {
  const { space, state, requests } = await fixture();
  state.mounted = false;
  await expect(space.prepareAgent!(sessionId, "mod", false)).rejects.toThrow("forbidden");
  expect(requests.some((request) => request.startsWith("POST"))).toBeFalse();
});

test("an already-mounted agent still installs and checks PATH, v3, and rollback support", async () => {
  const { space, state, commands } = await fixture();
  await space.prepareAgent!(sessionId, "mod", false);
  for (const path of [
    "AGENTS.md",
    ".cohub/APPEND_SYSTEM.md",
    ".agents/skills/cobo-delivery/SKILL.md",
  ]) {
    for (const version of ["v2", "v3"])
      expect(commands[0]).toContain(`cobo-delivery-${version} /mods/cobo/${path}`);
  }
  expect(commands[0]).toContain("test ! -e /mods/cobo/bin/cobo");
  expect(commands[0]).toMatch(
    /\/bin\/bash \/mods\/cobo\/\.cohub\/setup\.sh .*command -v cobo.*\/home\/node\/\.local\/bin\/cobo.*cobo --help/,
  );
  state.exitCode = 1;
  await expect(space.prepareAgent!(sessionId, "mod", false)).rejects.toThrow();
});
