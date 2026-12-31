import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { assistants, decisions, hookDeliveries, notifications, openDatabase, users } from "./index";

const alice = { id: "a", displayName: "Alice", logtoSub: "sub-a", cohubUserId: "actor-a" };
const bob = { id: "b", displayName: "Bob", logtoSub: "sub-b", cohubUserId: "actor-b" };

test("opening a file migrates it once, preserves state and enables SQLite safeguards on every connection", () => {
  const dir = mkdtempSync(join(tmpdir(), "cobo-db-"));
  const path = join(dir, "app.sqlite");
  try {
    const initial = openDatabase(path);
    initial.insert(users).values(alice).run();
    const migrations = "SELECT hash FROM __drizzle_migrations ORDER BY created_at";
    const applied = initial.$client.query(migrations).all();
    initial.$client.close();
    const reopened = openDatabase(path);
    try {
      const sqlite = reopened.$client;
      expect(sqlite.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
      expect(sqlite.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
      expect(sqlite.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
      expect(sqlite.query(migrations).all()).toEqual(applied);
      expect(reopened.select().from(users).get()).toMatchObject(alice);
    } finally {
      reopened.$client.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("unique assistant, caller, event and origin bindings, scoped delivery deduplication and foreign keys", () => {
  const db = openDatabase(":memory:");
  try {
    const bind = (userId: string, cohubSpaceId: string) =>
      db.insert(assistants).values({ userId, cohubSpaceId }).run();
    expect(() => bind("a", "one")).toThrow();
    db.insert(users).values([alice, bob]).run();
    expect(() =>
      db
        .insert(users)
        .values({ ...alice, id: "c", logtoSub: "sub-c" })
        .run(),
    ).toThrow();
    bind("a", "one");
    expect(() => bind("a", "two")).toThrow();
    expect(() => bind("b", "one")).toThrow();
    bind("b", "two");
    const insertEvent = (id: string, userId: string) =>
      db
        .insert(notifications)
        .values({ id, userId, eventId: "shared", title: "A", delivery: "silent" })
        .run();
    insertEvent("1", "a");
    expect(() => insertEvent("2", "a")).toThrow();
    insertEvent("2", "b");
    const delivery = (userId: string, cohubSpaceId: string) =>
      db.insert(hookDeliveries).values({ userId, cohubSpaceId, deliveryKey: "same" }).run();
    delivery("a", "one");
    expect(() => delivery("a", "one")).toThrow();
    delivery("b", "two");
    const decide = (id: string, messageId: string, cohubTurnId: string) =>
      db
        .insert(decisions)
        .values({
          id,
          messageId,
          cohubTurnId,
          userId: "a",
          blockId: "block",
          cohubSessionId: "origin",
          kind: "decision",
          title: "Choose",
          optionsJson: [{ id: "ok", label: "OK" }],
        })
        .run();
    decide("1", "m", "t");
    expect(() => decide("2", "m", "other")).toThrow();
    expect(() => decide("2", "other", "t")).toThrow();
    db.delete(users).where(eq(users.id, "a")).run();
    expect(db.select().from(decisions).all()).toEqual([]);
    expect(
      db
        .select()
        .from(assistants)
        .all()
        .map((row) => row.userId),
    ).toEqual(["b"]);
  } finally {
    db.$client.close();
  }
});
