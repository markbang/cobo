import { afterEach, expect, test } from "bun:test";
import { createCohubClient } from "@neta-art/cohub";
import { privateStream, submitNative } from "./native";
import { MainSessionFault } from "./session-fault";

const session = { id: "main", spaceId: "mine", userUuid: "owner" };
const prompt = { sessionId: session.id, text: "continue" };
const base = { sessionId: session.id, userUuid: session.userUuid, executionKind: "agent" };
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function fixture(count: number) {
  const history = Array.from({ length: count }, (_, i) => ({
    ...base,
    id: `t${i + 1}`,
    sequence: i + 1,
    status: "completed",
    completedAt: ago(90),
    model: "custom",
    harness: "cohub",
    cacheTtl: undefined as string | undefined,
  }));
  const queued = { ...history[count - 1], id: "new", status: "queued", sequence: count + 1 };
  const reads: string[] = [];
  const controller = new AbortController();
  const onRead = new Map<number, (signal?: AbortSignal | null) => void>();
  const compact: boolean[] = [];
  const sent: string[] = [];
  const steered: string[] = [];
  const sessions = new Map<
    number,
    Partial<typeof session> & { activeTurn?: { id: string }; archivedAt?: string }
  >();
  const turns = "/api/sessions/main/turns";
  const client = createCohubClient({
    baseUrl: "https://offline.invalid",
    getAccessToken: () => "offline",
    fetch: (async (url: string, init: RequestInit) => {
      const { pathname, search, searchParams } = new URL(url);
      if (pathname === `${turns}/index` || pathname === turns) {
        reads.push(pathname.slice(turns.length) + search);
        onRead.get(reads.length)?.(init.signal);
        const current = { ...session, ...sessions.get(reads.length) };
        const limit = Number(searchParams.get("limit"));
        const cursor = Number(searchParams.get("cursor"));
        const rows = history.filter((turn) => turn.sequence > cursor);
        const page =
          searchParams.get("direction") === "older"
            ? rows.slice(-limit).map(({ harness, cacheTtl, ...turn }) => ({
                ...turn,
                userText: "private",
                meta: { harness, cacheControl: { type: "ephemeral", ttl: cacheTtl } },
              }))
            : rows.slice(0, limit);
        return Response.json({ session: current, turns: page, hasMore: rows.length > limit });
      }
      if (pathname === "/api/models")
        return Response.json({
          cohub: [
            { id: "custom", provider: "cohub", model: { promptCache: { short: 300, long: 3600 } } },
          ],
        });
      if (pathname === "/api/spaces/mine/fs/stat")
        return Response.json({ code: "path_not_found" }, { status: 404 });
      if (pathname === "/api/spaces/mine/prompt") {
        const body = JSON.parse(String(init.body));
        sent.push(body.content[0].text);
        compact.push(body.compactFirst);
        history.push(queued);
        return Response.json({ mode: "immediate", session, turn: queued });
      }
      if (pathname === "/api/spaces/mine/sessions/main/turns/new/steer") {
        steered.push(queued.id);
        return Response.json({ ok: true, turn: queued });
      }
      if (pathname === `${turns}/new`)
        return Response.json({
          session,
          turn: { ...queued, userText: sent.at(-1), status: "completed" },
        });
      throw new Error(`Unexpected request: ${pathname}`);
    }) as typeof fetch,
  });
  cleanups.push(() => client.dispose());
  const space = client.space(session.spaceId);
  const submit = () => submitNative(client, space, session.userUuid, prompt);
  const outputDir = `bots/cos/deliverables/${crypto.randomUUID()}`;
  const follow = (onAccepted?: () => void, overlap = true) =>
    privateStream(client, space, session.userUuid, {
      ...prompt,
      text: JSON.stringify({ delivery: "cli", task: prompt.text, outputDir }),
      task: prompt.text,
      outputDir,
      liveFollowup: true,
      isUserTurn: overlap ? (id) => id === `t${count}` || id === "next-user" : undefined,
      onAccepted,
      signal: controller.signal,
    }).next();
  return { history, reads, sessions, compact, sent, steered, submit, follow, controller, onRead };
}

test("a complete cache index needs no extra reads", async () => {
  const { submit, reads, compact } = fixture(10);
  await submit();
  expect(reads).toEqual(["/index?limit=10"]);
  expect(compact).toEqual([true]);
});

test.each([11, 1010])(
  "the latest cache metadata controls compaction after %i turns",
  async (count) => {
    const { submit, history, reads, compact } = fixture(count);
    Object.assign(history.at(-1)!, { completedAt: ago(10), cacheTtl: "1h" });
    await submit();
    expect(compact).toEqual([false]);
    expect(reads).toEqual([
      "/index?limit=10",
      "?limit=1&direction=older",
      `/index?cursor=${count - 10}&limit=10`,
    ]);
  },
);

test("the recent index skips a merged turn but still compacts an expired cache", async () => {
  const { submit, history, compact } = fixture(25);
  for (const turn of history.slice(0, 10)) turn.completedAt = ago(1);
  Object.assign(history.at(-1)!, { status: "merged", completedAt: ago(1) });
  await submit();
  expect(compact).toEqual([true]);
});

test.each([1, 2, 3])("reject a foreign owner on cache history read %i", async (read) => {
  const { submit, sessions, compact } = fixture(11);
  sessions.set(read, { userUuid: "other" });
  await expect(submit()).rejects.toThrow("owner");
  expect(compact).toBeEmpty();
});

test.each([1, 2, 3])(
  "never rotate for a foreign archive on cache history read %i",
  async (read) => {
    for (const mismatch of [{ id: "elsewhere" }, { spaceId: "other" }]) {
      const { submit, sessions, compact } = fixture(11);
      sessions.set(read, { ...mismatch, archivedAt: ago(1) });
      await expect(submit()).rejects.not.toBeInstanceOf(MainSessionFault);
      expect(compact).toBeEmpty();
    }
  },
);

test("a non-overlapping live user prompt still uses only the bounded cache reads", async () => {
  const { follow, reads, sent, steered } = fixture(1010);
  await follow(undefined, false);
  expect(reads).toEqual([
    "/index?limit=10",
    "?limit=1&direction=older",
    "/index?cursor=1000&limit=10",
  ]);
  expect(JSON.parse(sent[0]).task).toBe(prompt.text);
  expect(steered).toBeEmpty();
});

test("a live follow-up after 200 turns steers only the verified queued ID", async () => {
  const { follow, history, reads, steered, compact } = fixture(200);
  history.at(-1)!.status = "running";
  await follow();
  expect(compact).toEqual([false]);
  expect(steered).toEqual(["new"]);
  expect(reads.slice(3)).toEqual([
    "/index?limit=100",
    "?limit=1&direction=older",
    "/index?cursor=100&limit=1",
    "/index?cursor=101&limit=100",
  ]);
});

test.each([1010, 1200])(
  "reuse the settled prefix but read the live tail twice at %i turns",
  async (count) => {
    const { follow, history, reads, steered, sent } = fixture(count);
    history.at(-1)!.status = "running";
    await follow();
    expect(JSON.parse(sent[0]).task).toStartWith("<system-reminder>");
    expect(steered).toEqual(["new"]);
    expect(reads.filter((path) => path === "/index?cursor=100&limit=100")).toHaveLength(1);
    expect(reads.at(-1)).toBe(`/index?cursor=${count - 99}&limit=100`);
    expect(reads.length).toBeLessThanOrEqual(18);
  },
);

test.each([1201, 5000])(
  "an over-budget %i-turn history only needs the head and tip",
  async (count) => {
    const { follow, history, reads, sent, steered } = fixture(count);
    history.at(-1)!.status = "running";
    await follow();
    expect(reads).toEqual(["/index?limit=100", "?limit=1&direction=older"]);
    expect(JSON.parse(sent[0]).task).toBe(prompt.text);
    expect(steered).toBeEmpty();
  },
);

test.each(["first gap", "middle duplicate", "tail gap", "anchor changed"])(
  "a malformed steering window cannot authorize an interrupt: %s",
  async (kind) => {
    const { follow, history, sent, steered } = fixture(410);
    history.at(-1)!.status = "running";
    if (kind === "first gap") history.splice(10, 1);
    if (kind === "middle duplicate") history[135].sequence--;
    if (kind === "tail gap") history.splice(350, 1);
    await follow(() => {
      if (kind === "anchor changed") history[299].id = "changed";
    });
    expect(JSON.parse(sent[0]).task.startsWith("<system-reminder>")).toBe(
      kind === "anchor changed",
    );
    expect(steered).toBeEmpty();
  },
);

test.each([2, 3])("abort stops history lookups on read %i before submission", async (n) => {
  const { follow, history, reads, sent, controller, onRead } = fixture(410);
  history.at(-1)!.status = "running";
  let observed: AbortSignal | null | undefined;
  onRead.set(n, (signal) => {
    observed = signal;
    controller.abort();
  });
  await expect(follow()).rejects.toThrow();
  if (n === 2) expect(observed?.aborted).toBeTrue();
  expect(reads).toHaveLength(n);
  expect(sent).toBeEmpty();
});

test.each([21, 56, 100, 301])("frame and steer a verified user after %i turns", async (count) => {
  const { follow, history, sent, steered, reads } = fixture(count);
  history.at(-1)!.status = "running";
  await follow();
  expect(JSON.parse(sent[0]).task).toStartWith("<system-reminder>");
  expect(steered).toEqual(["new"]);
  if (count < 100) expect(reads).toHaveLength(2);
});

test("a running user in the middle of the index can take another verified queued follow-up", async () => {
  const { follow, history, sent, steered } = fixture(21);
  Object.assign(history[10], { id: "next-user", status: "running" });
  history.at(-1)!.status = "queued";
  await follow();
  expect(JSON.parse(sent[0]).task).toStartWith("<system-reminder>");
  expect(steered).toEqual(["new"]);
});

test.each(["queued", "suspended", "abort_requested", "running"])(
  "an unresolved %s outside the old cache tail blocks framing and steering",
  async (status) => {
    for (const [count, position] of [
      [21, 11],
      [100, 40],
      [200, 1],
      [410, 201],
    ]) {
      const { follow, history, sent, steered } = fixture(count);
      history[position - 1].status = status;
      history.at(-1)!.status = "running";
      await follow(() => {
        history[position - 1].status = "completed";
      });
      expect(JSON.parse(sent[0]).task).toBe(prompt.text);
      expect(steered).toBeEmpty();
    }
  },
);

test.each(["idle", "changed user", "new blocker", "not queued"])(
  "never promote a stale steering decision when acceptance races: %s",
  async (kind) => {
    const { follow, history, sent, steered } = fixture(410);
    const active = history.at(-1)!;
    if (kind !== "idle") active.status = "running";
    await follow(() => {
      if (kind === "idle") active.status = "running";
      if (kind === "changed user") active.id = "next-user";
      if (kind === "new blocker") history[200].status = "suspended";
      if (kind === "not queued") history.at(-1)!.status = "cancelled";
    });
    expect(JSON.parse(sent[0]).task.startsWith("<system-reminder>")).toBe(kind !== "idle");
    expect(steered).toBeEmpty();
  },
);

test.each(["foreign", "internal", "chat", "earlier queue", "changed active"])(
  "never steer on unsafe long-session history: %s",
  async (kind) => {
    const { follow, history, sessions, steered } = fixture(200);
    history.at(-1)!.status = "running";
    if (kind === "foreign") history.at(-1)!.userUuid = "other";
    if (kind === "internal") history.at(-2)!.status = "queued";
    if (kind === "chat") Object.assign(history.at(-1)!, { mode: "chat" });
    if (kind === "earlier queue") history[0].status = "queued";
    if (kind === "changed active") sessions.set(4, { activeTurn: { id: "other" } });
    await follow();
    expect(steered).toBeEmpty();
  },
);
