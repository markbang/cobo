import type { BotProfile, WorkbenchSnapshot } from "@cobo/protocol";
import { createCoboClient } from "@cobo/sdk";
import { expect, test } from "bun:test";
import { conversationRows } from "./conversation-model";
import { newer } from "./model";
import { Outbox, restoreQueue, type Outgoing } from "./outbox";
import { isResetBlocked, presentTeam, teamMembers } from "./team-model";

const cos: BotProfile = {
  slug: "cos",
  name: "CoS",
  avatar: "cos",
  isPrimary: true,
  role: "Advisor",
  instructions: "Advise",
  antiJobs: "Never publish",
  status: "done",
  pendingCount: 0,
  starters: [],
};
const initial: WorkbenchSnapshot = {
  agent: true,
  cursor: 1,
  viewer: {
    id: "alice",
    displayName: "Alice",
    preferences: { locale: "en", theme: "dark", notifications: true },
  },
  bots: [cos, { ...cos, slug: "pm", name: "PM", isPrimary: false }],
  thread: [],
  decisions: [],
  notifications: [],
  memory: [],
  loops: [],
  artifacts: [],
};
const other = { ...initial, viewer: { ...initial.viewer, id: "bob" } };
const snippet = "    if ready:\n        print('你好')  \n\n";
function accepted(state: WorkbenchSnapshot, ...messages: Outgoing[]): WorkbenchSnapshot {
  return {
    ...state,
    cursor: state.cursor + 1,
    thread: [
      ...state.thread,
      ...messages.map(({ clientRequestId, botId, text }) => ({
        id: crypto.randomUUID(),
        clientRequestId,
        botId,
        role: "user" as const,
        status: "streaming" as const,
        createdAt: Date.now(),
        parts: [{ type: "markdown" as const, text }],
      })),
    ],
  };
}

function storage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, text: string) => values.set(key, text),
    removeItem: (key: string) => values.delete(key),
  };
}

function open(store = storage(), state = initial, granted = true) {
  const outbox = new Outbox(state, () => store);
  const requests: {
    viewer: string | null;
    allow: string | null;
    id: string | null;
    body: unknown;
    disk: string[];
    respond: (body: unknown, status?: number) => void;
    disconnect: () => void;
  }[] = [];
  const api = createCoboClient({
    fetch(_url, init) {
      const headers = new Headers(init.headers);
      const { promise, resolve, reject } = Promise.withResolvers<Response>();
      requests.push({
        viewer: headers.get("X-Cobo-Viewer"),
        allow: headers.get("X-Cobo-Allow-Agent"),
        id: headers.get("Idempotency-Key"),
        body: JSON.parse(String(init.body)),
        disk: [...store.values.values()],
        respond: (body, status = 200) => resolve(Response.json(body, { status })),
        disconnect: () => reject(new Error("offline")),
      });
      return promise;
    },
  });
  const applied: WorkbenchSnapshot[] = [];
  let pending = outbox.items;
  let detach: (() => void) | undefined;
  function render(snapshot = state) {
    detach?.();
    state = snapshot;
    detach = outbox.sync(
      {
        snapshot,
        team: teamMembers(snapshot),
        approved: () => granted,
        sendMessage: api.sendMessage,
        async apply(request) {
          const next = await request;
          applied.push(next);
          state = newer(state, next);
        },
      },
      (items) => {
        pending = items;
      },
    );
  }
  render();
  return {
    outbox,
    requests,
    applied,
    render,
    rows: (botId = "cos", snapshot = state) => conversationRows(snapshot, botId, pending),
    revoke() {
      granted = false;
      render();
    },
    close() {
      detach?.();
    },
    async commit() {
      await new Promise<void>((resolve) => setImmediate(resolve));
      render();
    },
  };
}

test("persist first, then serialize identical submissions per teammate until SSE or HTTP receipts", async () => {
  const store = storage();
  const { outbox, requests, rows, render, commit } = open(store);
  const first = outbox.enqueue("cos", snippet);
  render();
  const second = outbox.enqueue("cos", snippet);
  const pm = outbox.enqueue("pm", "Independent");
  const [a, b, c] = outbox.items;
  expect(first).not.toBe(second);
  expect(rows().map(({ item }) => item.id)).toEqual([first, second]);
  expect(rows("pm").map(({ item }) => item.id)).toEqual([pm]);
  render();
  render();
  expect(requests.map(({ id }) => id)).toEqual([first, pm]);
  expect(requests[0]).toMatchObject({
    viewer: "alice",
    allow: "alice",
    body: { botId: "cos", text: snippet },
  });
  expect(JSON.parse(requests[0].disk[0])).toEqual([
    { botId: "cos", text: snippet, createdAt: a.createdAt, clientRequestId: first },
  ]);
  const sse = accepted(initial, a);
  expect(rows("cos", sse).map(({ item }) => item.id)).toEqual([sse.thread[0].id, second]);
  render(sse);
  expect(requests.map(({ id }) => id)).toEqual([first, pm, second]);
  requests[0].disconnect();
  requests[2].respond(accepted(sse, b, c));
  await commit();
  expect(rows()).toHaveLength(2);
  expect(outbox.items).toEqual([]);
  expect(store.values.size).toBe(0);
  requests[1].respond(sse);
  await commit();
  expect(outbox.items).toEqual([]);
});

test("a valid HTTP receipt releases the lane even if a newer cursor wins before render", async () => {
  const store = storage();
  const { outbox, render, requests, rows, commit } = open(store);
  const first = outbox.enqueue("cos", snippet);
  const second = outbox.enqueue("cos", "next");
  const [a, b] = outbox.items;
  render();
  const ahead = { ...initial, cursor: 10 };
  render(ahead);
  requests[0].respond(accepted(initial, a));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(rows().map(({ item }) => item.id)).toEqual([first, second]);
  render();
  expect(requests.map(({ id }) => id)).toEqual([first, second]);
  expect(JSON.parse(requests[1].disk[0])).toEqual([b]);
  requests[1].respond(accepted(ahead, b));
  await commit();
  expect(rows().map(({ item }) => "role" in item && item.clientRequestId)).toEqual([first, second]);
  expect(store.values.size).toBe(0);
  render(accepted({ ...ahead, cursor: 11 }, a, b));
  expect(rows()).toHaveLength(2);
  expect(outbox.items).toEqual([]);
  expect(requests).toHaveLength(2);
});

test("unrelated or missing receipts never reach snapshot state and leave a keyed retry", async () => {
  const { outbox, render, requests, applied, commit } = open();
  const key = outbox.enqueue("cos", snippet);
  const [a] = outbox.items;
  render();
  for (const response of [
    accepted(other, a),
    { ...initial, cursor: 50 },
    accepted(initial, { ...a, botId: "pm" }),
    accepted(initial, { ...a, text: "unrelated" }),
  ]) {
    requests.at(-1)!.respond(response);
    await commit();
    expect(applied).toEqual([]);
    expect(outbox.items[0].failure).toBe("uncertain");
    outbox.retry(outbox.items[0]);
    render();
    expect(requests.at(-1)!.id).toBe(key);
  }
  requests.at(-1)!.respond(accepted(initial, a));
  await commit();
  expect(outbox.items).toEqual([]);
});

test("reload reconciles before replay, preserves the next key and ignores detached requests", async () => {
  const store = storage();
  const old = open(store);
  old.outbox.enqueue("cos", "one");
  old.outbox.enqueue("cos", "two");
  old.render();
  const [a, b] = old.outbox.items;
  old.close();
  const fresh = open(store);
  fresh.render();
  expect(fresh.requests.map(({ id }) => id)).toEqual([a.clientRequestId]);
  const snapshot = accepted(initial, a);
  fresh.close();
  const after = open(store, snapshot);
  expect(after.requests.map(({ id }) => id)).toEqual([b.clientRequestId]);
  expect(after.rows()).toHaveLength(2);
  old.requests[0].respond({ error: "conflict" }, 409);
  fresh.requests[0].respond(snapshot);
  after.requests[0].respond(accepted(snapshot, b));
  await after.commit();
  expect(store.values.size).toBe(0);
  expect(old.requests).toHaveLength(1);
  expect(fresh.requests).toHaveLength(1);
  expect(after.rows()).toHaveLength(2);
});

test("revoked replay never presents a busy frame, without changing the queued key", () => {
  const store = storage();
  const old = open(store);
  const key = old.outbox.enqueue("cos", snippet);
  old.close();
  const denied = restoreQueue(initial, false, () => store);
  const view = presentTeam(initial, teamMembers(initial), denied.pending, []);
  expect(view[0].status).toBe("done");
  expect(isResetBlocked(initial, "cos", view)).toBeFalse();
  expect(denied.pending[0]).toMatchObject({ clientRequestId: key, failure: "rejected" });
  expect(denied.outbox.items[0].failure).toBeUndefined();
  for (const snapshot of [initial, { ...initial, agent: undefined }]) {
    const { pending } = restoreQueue(snapshot, !!snapshot.agent, () => store);
    expect(pending[0].clientRequestId).toBe(key);
    expect(presentTeam(snapshot, teamMembers(snapshot), pending, [])[0].status).toBe("thinking");
  }
});

test("a restored message releases the busy state on timeout and retries with the same key", async () => {
  const store = storage();
  const old = open(store);
  const id = old.outbox.enqueue("pm", snippet);
  old.close();
  const outbox = new Outbox(initial, () => store);
  const team = teamMembers(initial);
  const pm = () => presentTeam(initial, team, outbox.items, [])[1];
  const attempts: (string | null)[] = [];
  const api = createCoboClient({
    timeoutMs: 10,
    fetch(_, init) {
      attempts.push(new Headers(init.headers).get("Idempotency-Key"));
      return new Promise<Response>(() => {});
    },
  });
  const connection = {
    snapshot: initial,
    approved: () => true,
    team,
    sendMessage: api.sendMessage,
    async apply(request: Promise<WorkbenchSnapshot>) {
      await request;
    },
  };
  for (let i = 0; i < 2; i++) {
    expect(pm()).toMatchObject({ status: "thinking", active: true, submitting: true });
    const timeout = Promise.withResolvers<void>();
    const close = outbox.sync(connection, ([item]) => {
      if (item.failure) timeout.resolve();
    });
    await timeout.promise;
    expect(outbox.items[0].failure).toBe("uncertain");
    expect(pm().submitting).toBeFalsy();
    expect(pm().status).toBe("done");
    close?.();
    if (!i) outbox.retry(outbox.items[0]);
  }
  expect(attempts).toEqual([id, id]);
});

test("lost delivery blocks only its lane, retry uses the exact key and complete text", async () => {
  const store = storage();
  const { outbox, render, requests, commit } = open(store);
  const id = outbox.enqueue("cos", snippet);
  const next = outbox.enqueue("cos", "two");
  const [a] = outbox.items;
  render();
  requests[0].disconnect();
  await commit();
  render();
  expect(outbox.items[0].failure).toBe("uncertain");
  expect(requests).toHaveLength(1);
  expect(JSON.parse([...store.values.values()][0])).toEqual([a, outbox.items[1]]);
  const failed = outbox.items[0];
  const view = (snapshot = initial) =>
    presentTeam(snapshot, teamMembers(snapshot), outbox.items, []);
  expect(view()[0].status).toBe("done");
  expect(isResetBlocked(initial, "cos", view())).toBeFalse();
  const busy = { ...initial, resetBlocked: ["cos"] };
  expect(isResetBlocked(busy, "cos", view(busy))).toBeTrue();
  const receipt = accepted(initial, a);
  receipt.thread[0].status = "complete";
  expect(view(receipt)[0]).toMatchObject({ status: "thinking", submitting: true });
  expect(outbox.takeDraft(failed)).toBeUndefined();
  outbox.retry(failed);
  outbox.retry(failed);
  expect(isResetBlocked(initial, "cos", view())).toBeTrue();
  render();
  expect(requests[1]).toMatchObject({ id, body: { text: snippet, botId: "cos" } });
  requests[1].respond(accepted(initial, a));
  await commit();
  expect(requests.map(({ id }) => id)).toEqual([id, id, next]);
  requests[2].disconnect();
});

test("definitive rejection releases the lane without reordering the recoverable draft", async () => {
  const store = storage();
  const { outbox, render, requests, commit, rows } = open(store);
  const id = outbox.enqueue("cos", snippet);
  const next = outbox.enqueue("cos", "two");
  const b = outbox.items[1];
  render();
  requests[0].respond({ error: "invalid_request" }, 400);
  await commit();
  expect(requests.map(({ id }) => id)).toEqual([id, next]);
  const view = presentTeam(initial, teamMembers(initial), outbox.items, []);
  expect(view[0].status).toBe("thinking");
  expect(isResetBlocked(initial, "cos", view)).toBeTrue();
  expect(JSON.parse([...store.values.values()][0])).toEqual([b]);
  requests[1].respond(accepted(initial, b));
  await commit();
  expect(store.values.size).toBe(0);
  expect(rows().map(({ item }) => "role" in item && item.clientRequestId)).toEqual([id, next]);
  expect(outbox.takeDraft(outbox.items[0])).toBe(snippet);
  expect(rows()).toHaveLength(1);
});

test("another viewer, old consent, revocation and sign-out cannot authorize pending sends", async () => {
  const store = storage();
  const first = open(store);
  first.outbox.enqueue("cos", snippet);
  first.outbox.enqueue("cos", "second");
  first.render();
  first.close();
  const bob = open(store, other);
  expect(bob.rows()).toEqual([]);
  expect(bob.requests).toEqual([]);
  const denied = open(store, initial, false);
  expect(denied.requests).toEqual([]);
  expect(denied.outbox.items.every((item) => item.failure === "rejected")).toBeTrue();
  expect(store.values.size).toBe(0);
  first.requests[0].disconnect();
  const live = open(store);
  live.outbox.enqueue("cos", "first");
  live.outbox.enqueue("cos", "second");
  live.render();
  live.revoke();
  const inFlight = presentTeam(initial, teamMembers(initial), live.outbox.items, []);
  expect(isResetBlocked(initial, "cos", inFlight)).toBeTrue();
  live.requests[0].respond(accepted(initial, live.outbox.items[0]));
  await live.commit();
  expect(live.requests).toHaveLength(1);
  expect(live.outbox.items).toMatchObject([{ text: "second", failure: "rejected" }]);
  expect(store.values.size).toBe(0);
  const signedOut = open(store);
  signedOut.outbox.enqueue("cos", "first");
  signedOut.outbox.enqueue("cos", "second");
  signedOut.render();
  signedOut.requests[0].respond({ error: "unauthorized" }, 401);
  await signedOut.commit();
  expect(signedOut.requests).toHaveLength(1);
  expect(store.values.size).toBe(0);
});

test("storage rejects stale, malformed, unknown and duplicate records and never passes extra fields", () => {
  const store = storage();
  const first = open(store);
  first.outbox.enqueue("cos", snippet);
  const [key] = store.values.keys();
  const [valid] = first.outbox.items;
  first.close();
  store.setItem(
    key,
    JSON.stringify([
      null,
      1,
      {},
      { ...valid, createdAt: 0 },
      { ...valid, createdAt: Date.now() + 60_000 },
      { ...valid, botId: "missing" },
      { ...valid, text: " " },
      { ...valid, clientRequestId: "?" },
      { ...valid, extra: true },
      valid,
      valid,
    ]),
  );
  const { requests, outbox } = open(store);
  expect(outbox.items).toEqual([valid]);
  expect(requests).toHaveLength(1);
  expect(JSON.parse(requests[0].disk[0])).toEqual([valid]);
  requests[0].disconnect();
  store.setItem(key, "{");
  expect(open(store).outbox.items).toEqual([]);
});

test("a busy non-agent queues without locking the composer, even with unavailable storage", async () => {
  const store = storage();
  store.getItem =
    store.setItem =
    store.removeItem =
      () => {
        throw new Error("disabled");
      };
  const idle = { ...initial, agent: undefined };
  const { outbox, render, requests, commit } = open(store, {
    ...idle,
    bots: [{ ...cos, status: "working" }],
  });
  const id = outbox.enqueue("cos", "first");
  const next = outbox.enqueue("cos", "next");
  render();
  expect(requests).toHaveLength(0);
  render(idle);
  expect(requests[0]).toMatchObject({ id, allow: null, viewer: "alice" });
  requests[0].respond(accepted(idle, outbox.items[0]));
  await commit();
  expect(requests).toHaveLength(1);
  render(idle);
  expect(requests[1].id).toBe(next);
  requests[1].disconnect();
});
