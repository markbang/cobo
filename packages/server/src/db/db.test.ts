import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import {
  assistants,
  bots,
  decisions,
  handoffs,
  hookDeliveries,
  notifications,
  openDatabase,
  users,
} from "./index";

const alice = { id: "a", displayName: "Alice", logtoSub: "sub-a", cohubUserId: "actor-a" };
const bob = { id: "b", displayName: "Bob", logtoSub: "sub-b", cohubUserId: "actor-b" };

test("new accounts get independent defaults and CoS follows the assistant binding without resetting overrides", () => {
  const db = openDatabase(":memory:");
  try {
    db.insert(users).values([alice, bob]).run();
    const roster = (userId: string) =>
      db.select().from(bots).where(eq(bots.userId, userId)).orderBy(bots.slug).all();
    for (const userId of ["a", "b"]) {
      expect(roster(userId)).toMatchObject([
        { slug: "cos", isPrimary: true, name: null, mainSessionId: null, memorySessionId: null },
        { slug: "pm", isPrimary: false, name: null, mainSessionId: null, memorySessionId: null },
      ]);
    }
    db.insert(assistants).values({ userId: "a", mainSessionId: "main" }).run();
    expect(roster("a")[0].mainSessionId).toBe("main");
    db.update(bots)
      .set({ role: "Lead" })
      .where(and(eq(bots.userId, "a"), eq(bots.slug, "cos")))
      .run();
    db.update(assistants)
      .set({ mainSessionId: "new", memorySessionId: "memory" })
      .where(eq(assistants.userId, "a"))
      .run();
    expect(roster("a")).toMatchObject([
      { role: "Lead", mainSessionId: "new", memorySessionId: "memory" },
      { role: null, mainSessionId: null, memorySessionId: null },
    ]);
    expect(roster("b")[0]).toMatchObject({
      role: null,
      mainSessionId: null,
      memorySessionId: null,
    });
    const addOps = (fields: Partial<typeof bots.$inferInsert>) =>
      db
        .insert(bots)
        .values({ userId: "a", slug: "ops", ...fields })
        .run();
    expect(() => addOps({ isPrimary: true })).toThrow();
    expect(() => addOps({ mainSessionId: "new" })).toThrow();
    expect(() => addOps({ memorySessionId: "memory" })).toThrow();
    addOps({});
    addOps({ userId: "b" });
    expect(() => addOps({})).toThrow();
  } finally {
    db.$client.close();
  }
});

test("handoffs bind both participants to one account and deduplicate deliveries and re-keyed tasks", () => {
  const db = openDatabase(":memory:");
  try {
    db.insert(users).values([alice, bob]).run();
    db.insert(bots).values({ userId: "b", slug: "ops" }).run();
    const task = {
      userId: "a",
      fromBotId: "cos",
      toBotId: "pm",
      goal: "Plan",
      deliveryKey: "key",
      sourceTurnId: "turn",
    };
    const tell = (id: string, overrides: Partial<typeof handoffs.$inferInsert>) =>
      db
        .insert(handoffs)
        .values({ id, ...task, ...overrides })
        .returning()
        .get();
    expect(() => tell("x", { toBotId: "cos" })).toThrow();
    expect(() => tell("x", { toBotId: "ops" })).toThrow();
    expect(() => tell("x", { fromBotId: "ops" })).toThrow();
    expect(tell("one", {})).toMatchObject({
      status: "running",
      depth: 1,
      artifactIds: [],
      report: null,
      targetTurnId: null,
      reportTurnId: null,
    });
    expect(() => tell("two", { goal: "Different" })).toThrow();
    expect(() => tell("two", { deliveryKey: "other" })).toThrow();
    const binding = { targetTurnId: "target", reportTurnId: "report" };
    tell("two", { sourceTurnId: "other", ...binding });
    expect(() => tell("x", { sourceTurnId: "third", targetTurnId: "target" })).toThrow();
    expect(() => tell("x", { sourceTurnId: "third", reportTurnId: "report" })).toThrow();
    tell("three", { userId: "b", ...binding });
    db.delete(users).where(eq(users.id, "a")).run();
    expect(db.select().from(handoffs).all()).toMatchObject([{ id: "three", userId: "b" }]);
  } finally {
    db.$client.close();
  }
});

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
    const insertEvent = (id: string, userId: string, botId?: string) =>
      db
        .insert(notifications)
        .values({ id, userId, botId, eventId: "shared", title: "A", delivery: "silent" })
        .run();
    insertEvent("1", "a");
    expect(() => insertEvent("2", "a")).toThrow();
    insertEvent("2", "b");
    insertEvent("3", "a", "pm");
    expect(() => insertEvent("4", "a", "pm")).toThrow();
    expect(() => insertEvent("4", "a", "missing")).toThrow();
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
