import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { logtoSessions, openDatabase, type CoboDatabase } from "../db";
import { createSessionStore } from "./session-store";

let db: CoboDatabase;
const secret = randomBytes(32).toString("hex");
const data = { refreshToken: "offline-test-token" };

beforeEach(() => {
  db = openDatabase(":memory:");
});
afterEach(() => db.$client.close());

test("v2 encryption is randomized, authenticated and bound to the application and individual row", () => {
  const store = createSessionStore(db, secret, "app");
  const first = store.create(data);
  const second = store.create(data);
  const [a, b] = db.select().from(logtoSessions).all();
  expect(a.data).toMatch(/^v2\.[\w-]{16}\.[\w-]+\.[\w-]{22}$/);
  expect(a.data).not.toContain(data.refreshToken);
  expect(a.data).not.toBe(b.data);
  expect(createSessionStore(db, secret, "app").load(first.sessionId)).toEqual(first);
  expect(createSessionStore(db, secret, "other").load(first.sessionId)).toBeNull();
  db.update(logtoSessions)
    .set({ data: a.data })
    .where(eq(logtoSessions.sessionId, second.sessionId))
    .run();
  expect(store.load(second.sessionId)).toBeNull();
  const forged = a.data.slice(0, -22) + "A".repeat(22);
  db.update(logtoSessions).set({ data: forged }).run();
  expect(store.load(first.sessionId)).toBeNull();
});

test("only the current version can update or rotate; logout and expiry prevent resurrection", () => {
  let time = 1000;
  const store = createSessionStore(db, secret, "app", () => time);
  const first = store.create(data, 50);
  const concurrent = store.load(first.sessionId)!;
  expect(store.save({ ...first, data: { refreshToken: "new" } })).toBe(true);
  expect(store.save(concurrent)).toBe(false);
  expect(store.rotate(concurrent)).toBeNull();
  const current = store.load(first.sessionId)!;
  expect(current).toMatchObject({ data: { refreshToken: "new" }, version: 2 });
  const rotated = store.rotate(current)!;
  expect(rotated.sessionId).not.toBe(first.sessionId);
  expect(store.load(first.sessionId)).toBeNull();
  store.remove(rotated.sessionId);
  expect(store.save(rotated)).toBe(false);
  expect(store.rotate(rotated)).toBeNull();
  const expiring = store.create(data, 50);
  time += 50;
  expect(store.load(expiring.sessionId)).toBeNull();
  expect(store.save(expiring)).toBe(false);
  expect(store.rotate(expiring)).toBeNull();
  store.prune();
  expect(db.select().from(logtoSessions).all()).toEqual([]);
});
