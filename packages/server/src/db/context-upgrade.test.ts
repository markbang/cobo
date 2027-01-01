import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { FakeCohubAdapter } from "../cohub";
import {
  acceptedBootstrap,
  commitEpoch,
  isRetired,
  needsBootstrap,
  ownsMain,
} from "../epoch-store";
import { Feed } from "../feed";
import type { Workspace } from "../service";
import { botForSession, forBot } from "../team";
import { contextEpochs, handoffBindings, openDatabase, workers, type CoboDatabase } from "./index";
import { migrateLegacy } from "./migration-fixture";

function seed(sqlite: Database) {
  sqlite.exec(`INSERT INTO users(id,logto_sub,cohub_user_id,display_name) VALUES ('a','a','a','Alice'), ('b','b','b','Bob');
    INSERT INTO assistants(user_id,cohub_space_id,main_session_id,memory_session_id,space_state,setup_version)
      VALUES ('a','space-a','main','memory','ready',-1), ('b','space-b','bob','bob-memory','ready',-1);
    UPDATE bots SET main_session_id='planner',memory_session_id='planner-memory' WHERE user_id='a' AND slug='pm';
    INSERT INTO handoffs(id,user_id,from_bot_id,to_bot_id,goal,delivery_key,source_turn_id,target_turn_id)
      VALUES ('task','a','cos','pm','Plan','key','source','target');
    INSERT INTO workers(id,user_id,bot_id,cohub_space_id,owner_session_id,session_id,spawn_key,turn_id,status,wake_turn_id)
      VALUES ('1','a','cos','space-a','main','worker','k1','turn','running',null),
             ('2','a','cos','space-a','main','woken','k2','turn','reported','wake'),
             ('3','a','cos','space-a','main','done','k3','turn','completed','old'),
             ('4','a','pm','space-a','planner','other','k4','turn','running',null),
             ('5','b','cos','space-b','bob','foreign','k5','turn','running',null);`);
}

async function workspace(db: CoboDatabase, userId = "a") {
  const origin = "https://fixture.invalid";
  const space = await new FakeCohubAdapter(userId).createSpace({ origin, modSpaceId: "local" });
  return forBot(
    {
      db,
      userId,
      origin,
      botId: "cos",
      space: { ...space, id: `space-${userId}` },
      mainSessionId: "",
      memorySessionId: null,
      feed: new Feed(db, userId, "agent"),
      offline: false,
      memoryIdleMs: 0,
      signal: new AbortController().signal,
      background() {
        throw new Error("unexpected job");
      },
      webhookKeys() {
        throw new Error("unexpected callback");
      },
    },
    "cos",
  );
}

const rotate = (ctx: Workspace, id: string) => ctx.db.transaction(() => commitEpoch(ctx, id));
const owners = (db: CoboDatabase) =>
  db
    .select()
    .from(workers)
    .orderBy(workers.id)
    .all()
    .map((row) => row.ownerSessionId);

test("0006 WAL upgrade, primary swap, old-service writes and reopen preserve origins and pending bootstrap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cobo-context-"));
  const path = join(dir, "app.sqlite");
  const origins = (sqlite: Database) =>
    ["users", "messages", "decisions", "artifacts", "handoffs"].map((table) =>
      sqlite.query(`SELECT rowid, * FROM ${table} ORDER BY rowid`).all(),
    );
  try {
    const old = new Database(path);
    let before;
    try {
      old.exec("PRAGMA journal_mode = WAL");
      migrateLegacy(old, dir, "message-work");
      seed(old);
      old.exec(`INSERT INTO messages(id,user_id,cohub_session_id,cohub_turn_id,item_json,created_at)
        VALUES ('msg','a','main','turn','{"id":"msg","botId":"cos","role":"user","status":"complete","createdAt":1,"parts":[{"type":"markdown","text":"安卓  v0.20.0"}]}',1);
        INSERT INTO decisions(id,user_id,message_id,block_id,cohub_session_id,cohub_turn_id,kind,title,options_json)
        VALUES ('card','a','msg','block','main','turn','decision','Ship?','[{"id":"go","label":"Go"}]');
        INSERT INTO artifacts(artifact_id,user_id,cohub_space_id,path,mime,size)
        VALUES ('file','a','space-a','deliverables/spec.md','text/markdown',123);`);
      before = origins(old);
    } finally {
      old.close();
    }
    const db = openDatabase(path);
    const route = { handoffId: "task", userId: "a", fromSessionId: "main", toSessionId: "planner" };
    try {
      const ctx = await workspace(db);
      expect(origins(db.$client)).toEqual(before);
      expect(needsBootstrap(ctx)).toBe(false);
      expect(() =>
        db
          .insert(handoffBindings)
          .values({ ...route, userId: "b" })
          .run(),
      ).toThrow(/FOREIGN KEY/);
      db.transaction(() => {
        db.insert(handoffBindings).values(route).run();
        commitEpoch(ctx, "new");
      });
      expect(owners(db)).toEqual(["new", "main", "main", "planner", "bob"]);
      expect(forBot(ctx, "cos")).toMatchObject({ mainSessionId: "new", memorySessionId: "memory" });
    } finally {
      db.$client.close();
    }
    const oldAgain = new Database(path);
    try {
      oldAgain.exec("PRAGMA foreign_keys = ON");
      migrate(drizzle(oldAgain), { migrationsFolder: dir });
      expect(
        oldAgain
          .query("SELECT main_session_id,memory_session_id FROM assistants WHERE user_id='a'")
          .get(),
      ).toEqual({ main_session_id: "new", memory_session_id: "memory" });
      for (const write of [
        "UPDATE assistants SET main_session_id='main' WHERE user_id='a'",
        "UPDATE bots SET memory_session_id='main' WHERE user_id='a' AND slug='pm'",
        "INSERT INTO bots(user_id,slug,main_session_id) VALUES ('a','ops','main')",
        "UPDATE workers SET session_id='main' WHERE id='1'",
        `INSERT INTO workers(id,user_id,bot_id,cohub_space_id,owner_session_id,session_id,spawn_key,status)
         VALUES ('6','a','cos','space-a','new','main','k6','running')`,
      ])
        expect(() => oldAgain.exec(write)).toThrow(/retired/);
      oldAgain.exec("UPDATE bots SET name='Chief' WHERE user_id='a' AND slug='cos'");
    } finally {
      oldAgain.close();
    }
    const reopened = openDatabase(path);
    try {
      const ctx = await workspace(reopened);
      expect(origins(reopened.$client)).toEqual(before);
      expect(
        reopened.$client.query("SELECT name FROM bots WHERE user_id='a' AND slug='cos'").get(),
      ).toEqual({ name: "Chief" });
      expect(reopened.select().from(handoffBindings).all()).toEqual([
        { ...route, reportSessionId: null },
      ]);
      expect(isRetired(ctx, "main")).toBe(true);
      expect(needsBootstrap(ctx)).toBe(true);
      acceptedBootstrap(ctx);
      acceptedBootstrap(ctx);
      expect(needsBootstrap(ctx)).toBe(false);
      reopened.$client.exec("DELETE FROM users WHERE id='a'");
      expect(reopened.select().from(contextEpochs).all()).toEqual([]);
      expect(reopened.select().from(handoffBindings).all()).toEqual([]);
      expect(reopened.$client.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      reopened.$client.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("retired IDs validate only the original Bot's history, never authorize a new turn or consume a later bootstrap", async () => {
  const db = openDatabase(":memory:");
  try {
    seed(db.$client);
    const cos = await workspace(db);
    const pm = forBot(cos, "pm");
    rotate(pm, "second");
    const second = forBot(cos, "pm");
    expect(needsBootstrap(second)).toBe(true);
    rotate(second, "third");
    const third = forBot(cos, "pm");
    expect(owners(db)).toEqual(["main", "main", "main", "third", "bob"]);
    expect(needsBootstrap(second)).toBe(false);
    expect(needsBootstrap(cos)).toBe(false);
    acceptedBootstrap(second);
    expect(needsBootstrap(third)).toBe(true);
    expect(ownsMain(third, "third")).toBe(true);
    expect(isRetired(third, "third")).toBe(false);
    for (const id of ["planner", "second"]) {
      expect(ownsMain(third, id)).toBe(true);
      expect(isRetired(third, id)).toBe(true);
      expect(() => botForSession(third, id)).toThrow("forbidden");
    }
    for (const bad of [
      cos,
      await workspace(db, "b"),
      { ...third, space: { ...third.space, id: "space-b" } },
    ]) {
      expect(ownsMain(bad, "third")).toBe(false);
      expect(ownsMain(bad, "second")).toBe(false);
      expect(isRetired(bad, "planner")).toBe(false);
      acceptedBootstrap({ ...bad, mainSessionId: "third" });
    }
    expect(needsBootstrap(third)).toBe(true);
    expect(forBot(cos, "cos").mainSessionId).toBe("main");
    for (const id of ["planner-memory", "memory", "other", "main", "bob"])
      expect(ownsMain(third, id)).toBe(false);
  } finally {
    db.$client.close();
  }
});

test("rotation rejects stale bindings, alias reuse and wrong owners; a later transaction failure rolls back all changes", async () => {
  const db = openDatabase(":memory:");
  try {
    seed(db.$client);
    const ctx = await workspace(db);
    expect(() => commitEpoch(ctx, "next")).toThrow("conflict");
    expect(() => rotate({ ...ctx, feed: new Feed(db, "a", "direct") }, "next")).toThrow(
      "forbidden",
    );
    expect(() => rotate({ ...ctx, userId: "b" }, "next")).toThrow("forbidden");
    expect(() => rotate({ ...ctx, botId: "pm" }, "next")).toThrow("conflict");
    expect(() => rotate({ ...ctx, space: { ...ctx.space, id: "space-b" } }, "next")).toThrow(
      "conflict",
    );
    for (const id of [
      "",
      "main",
      "memory",
      "planner",
      "planner-memory",
      "worker",
      "done",
      "woken",
      "other",
      "bob",
      "foreign",
    ]) {
      expect(() => rotate(ctx, id)).toThrow("conflict");
    }
    expect(() =>
      db.transaction(() => {
        commitEpoch(ctx, "next");
        throw new Error("schedule conflict");
      }),
    ).toThrow("schedule conflict");
    expect(db.select().from(contextEpochs).all()).toEqual([]);
    expect(forBot(ctx, "cos").mainSessionId).toBe("main");
    expect(owners(db)).toEqual(["main", "main", "main", "planner", "bob"]);
    rotate(ctx, "next");
    expect(() => rotate(ctx, "stale")).toThrow("conflict");
    expect(() => rotate(forBot(ctx, "cos"), "main")).toThrow("conflict");
    expect(() => rotate(forBot(ctx, "pm"), "main")).toThrow("conflict");
    expect(forBot(ctx, "cos").mainSessionId).toBe("next");
    expect(owners(db)).toEqual(["next", "main", "main", "planner", "bob"]);
  } finally {
    db.$client.close();
  }
});
