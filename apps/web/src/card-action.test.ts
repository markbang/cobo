import { expect, test } from "bun:test";
import type { WriteKey } from "@cobo/sdk";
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
