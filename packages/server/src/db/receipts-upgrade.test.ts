import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { Feed } from "../feed";
import { openDatabase, writeReceipts } from "./index";
import { migrateLegacy } from "./migration-fixture";

test("0008 WAL upgrade preserves history and old writers need no knowledge of receipts", () => {
  const dir = mkdtempSync(join(tmpdir(), "cobo-receipts-"));
  const path = join(dir, "app.sqlite");
  const insert = (sqlite: Database, id: string) => {
    const item = {
      id,
      role: "user",
      status: "complete",
      parts: [{ type: "markdown", text: `  精确\n${id}` }],
      createdAt: 1,
    };
    sqlite
      .query("INSERT INTO messages(id,user_id,item_json,created_at) VALUES (?,'a',?,1)")
      .run(id, JSON.stringify(item));
  };
  const history = (sqlite: Database) =>
    ["messages", "history_text"].map((table) =>
      sqlite.query(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all(),
    );
  try {
    const old = new Database(path);
    let before;
    try {
      old.exec("PRAGMA journal_mode = WAL");
      migrateLegacy(old, dir, "history-index");
      old.exec(`INSERT INTO users(id,logto_sub,cohub_user_id,display_name) VALUES ('a','a','a','Alice');
        INSERT INTO user_preferences(user_id) VALUES ('a');`);
      insert(old, "legacy");
      before = history(old);
    } finally {
      old.close();
    }
    const db = openDatabase(path);
    try {
      expect(history(db.$client)).toEqual(before);
      const receipt = {
        userId: "a",
        clientRequestId: "key",
        fingerprint: "hash",
        messageId: "new",
      };
      db.transaction(() => {
        insert(db.$client, "new");
        db.insert(writeReceipts).values(receipt).run();
      });
      expect(() =>
        db
          .insert(writeReceipts)
          .values({ ...receipt, messageId: null })
          .run(),
      ).toThrow();
      expect(() =>
        db
          .insert(writeReceipts)
          .values({ ...receipt, clientRequestId: "other" })
          .run(),
      ).toThrow();
    } finally {
      db.$client.close();
    }
    const rollback = new Database(path);
    try {
      rollback.exec("PRAGMA foreign_keys = ON");
      migrate(drizzle(rollback), { migrationsFolder: dir });
      expect(
        rollback
          .query("SELECT item_json FROM messages WHERE item_json LIKE '%clientRequestId%'")
          .all(),
      ).toBeEmpty();
      insert(rollback, "rollback");
      before = history(rollback);
    } finally {
      rollback.close();
    }
    const reopened = openDatabase(path);
    try {
      expect(history(reopened.$client)).toEqual(before);
      const thread = new Feed(reopened, "a").snapshot().thread;
      expect(thread.map(({ id, clientRequestId }) => [id, clientRequestId])).toEqual([
        ["legacy", undefined],
        ["new", "key"],
        ["rollback", undefined],
      ]);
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
