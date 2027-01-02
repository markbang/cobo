import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AVATAR_MAX_BYTES } from "@cobo/protocol";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { clearAvatar, putAvatar, readAvatar } from "../avatar-store";
import { FakeCohubAdapter } from "../cohub";
import { Feed } from "../feed";
import { provisionAssistantSpace } from "../provision";
import type { Workspace } from "../service";
import { agentTask, chatSystem, forBot } from "../team";
import { openDatabase, users, type CoboDatabase } from "./index";
import { migrateLegacy } from "./migration-fixture";

function seed(sqlite: Database) {
  sqlite.exec(`INSERT INTO users(id,logto_sub,cohub_user_id,display_name)
    VALUES ('a','a','a','Alice'),('b','b','b','Bob');
    INSERT INTO user_preferences(user_id) VALUES ('a'),('b');
    UPDATE bots SET avatar='plum' WHERE user_id='a' AND slug='cos';`);
}

async function workspace(db: CoboDatabase, userId: string): Promise<Workspace> {
  const origin = "https://cobo.invalid";
  const binding = await provisionAssistantSpace(db, userId, new FakeCohubAdapter(userId), {
    origin,
    execution: false,
  });
  return {
    ...binding,
    db,
    userId,
    botId: "cos",
    origin,
    feed: new Feed(db, userId, "agent"),
    offline: true,
    memoryIdleMs: 0,
    signal: new AbortController().signal,
    background() {
      throw new Error("Unexpected background job");
    },
    webhookKeys() {
      throw new Error("Unexpected webhook");
    },
  };
}

test("avatar writes rotate one slot, isolate owners and do not publish or alter agent context", async () => {
  const db = openDatabase(":memory:");
  try {
    seed(db.$client);
    const alice = await workspace(db, "a");
    const bob = await workspace(db, "b");
    const pm = forBot(alice, "pm");
    const before = alice.feed.snapshot();
    expect(before.bots![0]).not.toHaveProperty("appearance");
    const prompts = () => [agentTask(alice, "Check", undefined, "task").text, chatSystem(alice)];
    const original = prompts();
    const bytes = Uint8Array.of(0, 128, 255, 0).subarray(1, 3);
    const first = putAvatar(alice, "still", "image/png", bytes);
    const working = putAvatar(alice, "working", "video/mp4", bytes);
    const otherBot = putAvatar(pm, "still", "image/png", bytes);
    const otherUser = putAvatar(bob, "still", "image/png", bytes);
    expect(readAvatar(db, "b", first.id)).toBeUndefined();
    expect(readAvatar(db, "a", otherUser.id)).toBeUndefined();
    expect(() => putAvatar(alice, "still", "image/png", new Uint8Array(0))).toThrow();
    const oversized = new Uint8Array(AVATAR_MAX_BYTES + 1);
    expect(() => putAvatar(alice, "still", "image/png", oversized)).toThrow();
    expect(readAvatar(db, "a", first.id)).toEqual({ mime: "image/png", bytes });

    const max = oversized.subarray(0, AVATAR_MAX_BYTES);
    max[max.length - 1] = 255;
    const still = putAvatar(alice, "still", "image/jpeg", max);
    expect(still.id).not.toBe(first.id);
    expect(readAvatar(db, "a", first.id)).toBeUndefined();
    const saved = readAvatar(db, "a", still.id)!;
    expect(saved.mime).toBe("image/jpeg");
    expect(Buffer.compare(saved.bytes, max)).toBe(0);
    expect(prompts()).toEqual(original);
    db.$client.exec(`CREATE TEMP VIEW bot_avatars AS
      SELECT user_id,bot_id,slot,id,mime,json_extract('invalid','$') AS bytes FROM main.bot_avatars`);
    expect(() => readAvatar(db, "a", still.id)).toThrow();
    expect(alice.feed.snapshot()).toEqual({
      ...before,
      bots: [
        { ...before.bots![0], appearance: { still, working } },
        { ...before.bots![1], appearance: { still: otherBot } },
      ],
    });
    db.$client.exec("DROP VIEW temp.bot_avatars");
    clearAvatar(alice, "still");
    expect(readAvatar(db, "a", still.id)).toBeUndefined();
    expect(alice.feed.snapshot().bots![0].appearance).toEqual({ working });
    clearAvatar(alice);
    expect(readAvatar(db, "a", working.id)).toBeUndefined();
    expect(alice.feed.snapshot().bots![0]).toStrictEqual(before.bots![0]);
    expect(readAvatar(db, "a", otherBot.id)).toEqual({ mime: "image/png", bytes });
    expect(bob.feed.snapshot().bots![0].appearance).toEqual({ still: otherUser });
    db.delete(users).where(eq(users.id, "a")).run();
    expect(readAvatar(db, "a", otherBot.id)).toBeUndefined();
    expect(readAvatar(db, "b", otherUser.id)).toEqual({ mime: "image/png", bytes });
  } finally {
    db.$client.close();
  }
});

test("0010 preserves legacy rows, receipts and preset edits across a same-file rollback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cobo-avatars-"));
  const path = join(dir, "app.sqlite");
  const legacy = (sqlite: Database) =>
    ["users", "user_preferences", "bots", "messages", "history_text", "write_receipts"].map(
      (table) => sqlite.query(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all(),
    );
  const bytes = Uint8Array.of(0, 123, 255);
  try {
    const old = new Database(path);
    let before;
    try {
      old.exec("PRAGMA journal_mode = WAL");
      migrateLegacy(old, dir, "write-receipts");
      seed(old);
      const message = {
        id: "m",
        role: "user",
        status: "complete",
        parts: [{ type: "markdown", text: "  原文\n" }],
        createdAt: 1,
      };
      old
        .query("INSERT INTO messages(id,user_id,item_json,created_at) VALUES ('m','a',?,1)")
        .run(JSON.stringify(message));
      old.exec(`INSERT INTO write_receipts(user_id, client_request_id, fingerprint, message_id)
        VALUES ('a','request','hash','m')`);
      before = legacy(old);
    } finally {
      old.close();
    }
    const db = openDatabase(path);
    let still;
    try {
      expect(legacy(db.$client)).toEqual(before);
      const ctx = await workspace(db, "a");
      before = legacy(db.$client);
      still = putAvatar(ctx, "still", "image/png", bytes);
      expect(legacy(db.$client)).toEqual(before);
    } finally {
      db.$client.close();
    }
    const rollback = new Database(path);
    try {
      rollback.exec("PRAGMA foreign_keys = ON");
      migrate(drizzle(rollback), { migrationsFolder: dir });
      expect(legacy(rollback)).toEqual(before);
      rollback.exec("UPDATE bots SET avatar='mint' WHERE user_id='a' AND slug='cos'");
      before = legacy(rollback);
    } finally {
      rollback.close();
    }
    const reopened = openDatabase(path);
    try {
      expect(legacy(reopened.$client)).toEqual(before);
      expect(readAvatar(reopened, "a", still.id)).toEqual({ mime: "image/png", bytes });
      const snapshot = new Feed(reopened, "a", "agent").snapshot();
      expect(snapshot.bots![0]).toMatchObject({ avatar: "mint", appearance: { still } });
      expect(snapshot.thread[0].clientRequestId).toBe("request");
      expect(reopened.$client.query("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(reopened.$client.query("PRAGMA integrity_check").get()).toEqual({
        integrity_check: "ok",
      });
    } finally {
      reopened.$client.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});
