import { expect, test } from "bun:test";
import { createCoboClient, type WriteKey } from "@cobo/sdk";
import { cardAction } from "./card-action";

const origin = { messageId: "reply", blockId: "card" };
const selection = { ...origin, type: "multi.submit" as const, optionIds: ["a"] };

function writer() {
  let key: WriteKey | undefined;
  return {
    keyFor: () => (key ??= { clientRequestId: crypto.randomUUID(), viewerId: "alice" }),
    clearKey: () => {
      key = undefined;
    },
  };
}

test("chat and inbox share one pending decision, its draft and its failed write key", async () => {
  const owner = {};
  const chat = cardAction(owner, "alice", origin);
  const inbox = cardAction(owner, "alice", origin);
  const other = cardAction(owner, "bob", origin);
  const leave = chat.subscribe(() => {});
  const close = inbox.subscribe(() => {});
  const logout = other.subscribe(() => {});
  chat.edit("a", "a");
  const gate = Promise.withResolvers<void>();
  const requests: WriteKey[] = [];
  const send = (key: WriteKey) => {
    requests.push(key);
    return gate.promise;
  };
  const started = chat.submit(selection, writer(), send);
  expect(inbox.read()?.pending?.action).toEqual(selection);
  expect(inbox.read()?.fields?.has("a")).toBe(true);
  expect(other.read()?.fields).toBeUndefined();
  expect(other.read()?.pending).toBeUndefined();
  inbox.edit("a");
  await inbox.submit({ ...selection, optionIds: ["b"] }, writer(), send);
  expect(requests).toHaveLength(1);
  leave();
  gate.reject(new Error("offline"));
  await started;
  expect(inbox.read()?.pending).toBeUndefined();
  expect(inbox.read()?.failure?.cause).toEqual(new Error("offline"));
  expect(inbox.read()?.fields?.has("a")).toBe(true);
  await inbox.submit(selection, writer(), async (key) => {
    requests.push(key);
  });
  expect(requests).toEqual([requests[0], requests[0]]);
  expect(inbox.read()?.failure).toBeUndefined();
  close();
  logout();
  expect(chat.read()).toBeUndefined();
});

test("the last editor can detach during a write or after failure without losing the retry", async () => {
  const owner = {};
  const card = { ...origin };
  const gate = Promise.withResolvers<void>();
  const chat = cardAction(owner, "alice", origin);
  const leave = chat.subscribe(() => {});
  chat.edit("a", "a");
  const attempts: WriteKey[] = [];
  const send = (key: WriteKey) => {
    attempts.push(key);
    return gate.promise;
  };
  const first = chat.submit(selection, writer(), send);
  chat.track(card);
  leave();
  const inbox = cardAction(owner, "alice", card);
  const close = inbox.subscribe(() => {});
  expect(inbox.read()?.pending?.action).toEqual(selection);
  await inbox.submit(selection, writer(), send);
  expect(attempts).toHaveLength(1);
  close();
  gate.reject(new Error("lost receipt"));
  await first;
  const other = cardAction(owner, "bob", card);
  const logout = other.subscribe(() => {});
  expect(other.read()).toEqual({});
  logout();
  const again = cardAction(owner, "alice", card);
  const unmount = again.subscribe(() => {});
  expect(again.read()?.failure?.cause).toEqual(new Error("lost receipt"));
  expect(again.read()?.fields?.get("a")).toBe("a");
  unmount();
  const retry = cardAction(owner, "alice", card);
  const finish = retry.subscribe(() => {});
  const reply = Promise.withResolvers<void>();
  const result = retry.submit(selection, writer(), (key) => {
    attempts.push(key);
    return reply.promise;
  });
  expect(attempts).toEqual([attempts[0], attempts[0]]);
  finish();
  reply.resolve();
  await result;
  const settled = cardAction(owner, "alice", card);
  const release = settled.subscribe(() => {});
  expect(settled.read()).toEqual({});
  release();
});

test("a timeout or conflict unlocks the same option for an original-key retry", async () => {
  const attempts: (string | null)[] = [];
  const api = createCoboClient({
    timeoutMs: 10,
    async fetch(_, init) {
      attempts.push(new Headers(init.headers).get("Idempotency-Key"));
      if (attempts.length === 1) return new Promise<Response>(() => {});
      return Response.json({ error: "conflict" }, { status: 409 });
    },
  });
  const option = { ...origin, type: "option.send" as const, optionId: "yes" };
  const store = cardAction(api, "alice", origin, option.optionId);
  const leave = store.subscribe(() => {});
  for (const code of ["network", "conflict"]) {
    const request = store.submit(option, writer(), async (key) => {
      await api.interact(option, "alice", key);
    });
    expect(store.read()?.pending?.action).toEqual(option);
    expect(store.read()?.failure).toBeUndefined();
    await request;
    expect(store.read()?.pending).toBeUndefined();
    expect(store.read()?.failure?.cause).toMatchObject({ code });
  }
  expect(attempts).toEqual([expect.any(String), attempts[0]]);
  leave();
});

test("a cancellation cannot mask a later synchronous error", async () => {
  const action = cardAction({}, "alice", origin);
  const leave = action.subscribe(() => {});
  for (const reason of ["cancelled", "failed"]) {
    const cause = new Error(reason);
    await action.submit(selection, writer(), () => {
      throw cause;
    });
    expect(action.read()?.pending).toBeUndefined();
    expect(action.read()?.failure?.cause).toBe(cause);
  }
  leave();
});

test("independent options can overlap; a receipt supersedes a late failure and ends key reuse", async () => {
  const owner = {};
  const first = cardAction(owner, "alice", origin, "a");
  const second = cardAction(owner, "alice", origin, "b");
  const leave = first.subscribe(() => {});
  second.subscribe(() => {});
  const a = { ...origin, type: "option.send", optionId: "a" } as const;
  const b = { ...a, optionId: "b" };
  const gate = Promise.withResolvers<void>();
  const keys = writer();
  const original = first.submit(a, keys, () => gate.promise);
  const concurrent = second.submit(b, writer(), () => gate.promise);
  expect(second.read()?.pending?.action).toEqual(b);
  leave();
  const back = cardAction(owner, "alice", origin, "a");
  back.subscribe(() => {});
  const receipt = back.read()!.pending!.key;
  back.confirm(receipt);
  expect(back.read()?.pending).toBeUndefined();
  const next = Promise.withResolvers<void>();
  const repeat = back.submit(a, keys, () => next.promise);
  expect(back.read()?.pending?.key).not.toEqual(receipt);
  gate.reject(new Error("lost reply"));
  await Promise.all([original, concurrent]);
  expect(second.read()?.failure?.cause).toEqual(new Error("lost reply"));
  expect(back.read()?.pending?.action).toEqual(a);
  expect(back.read()?.failure).toBeUndefined();
  next.resolve();
  await repeat;
  expect(back.read()?.pending).toBeUndefined();
});
