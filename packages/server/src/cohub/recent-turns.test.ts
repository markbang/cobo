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
  const compact: boolean[] = [];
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
      if (pathname === "/api/spaces/mine/prompt") {
        compact.push(JSON.parse(String(init.body)).compactFirst);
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
          turn: { ...queued, userText: prompt.text, status: "completed" },
        });
      throw new Error(`Unexpected request: ${pathname}`);
    }) as typeof fetch,
  });
  cleanups.push(() => client.dispose());
  const space = client.space(session.spaceId);
  const submit = () => submitNative(client, space, session.userUuid, prompt);
  const follow = () =>
    privateStream(client, space, session.userUuid, {
      ...prompt,
      liveFollowup: true,
      isUserTurn: (id) => id === `t${count}`,
    }).next();
  return { history, reads, sessions, compact, steered, submit, follow };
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

test("a live follow-up after 200 turns steers only the verified queued ID", async () => {
  const { follow, history, reads, steered, compact } = fixture(200);
  history.at(-1)!.status = "running";
  await follow();
  expect(compact).toEqual([false]);
  expect(steered).toEqual(["new"]);
  expect(reads.slice(3)).toEqual([
    "/index?limit=100",
    "?limit=1&direction=older",
    "/index?cursor=101&limit=100",
  ]);
});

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
