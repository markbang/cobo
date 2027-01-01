import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ThreadItem, workPath } from "@cobo/protocol";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { Feed } from "../feed";
import { messages, openDatabase } from "./index";
import { storeMessage } from "./message";
import { migrateLegacy } from "./migration-fixture";

test("rollback reads work as Markdown and re-upgrade restores only the verified card", () => {
  const dir = mkdtempSync(join(tmpdir(), "cobo-work-"));
  const path = join(dir, "current.sqlite");
  const workId = crypto.randomUUID();
  const component = {
    kind: "work",
    workId,
    title: "Clock",
    subtitle: "时钟",
    visibility: "space",
    workType: "web",
  };
  const fallback = `[Clock](${workPath(workId)})`;
  const markdown = (id: string, createdAt: number) =>
    ThreadItem.parse({
      id,
      botId: "pm",
      createdAt,
      role: "assistant",
      status: "complete",
      parts: [{ type: "markdown", text: fallback }],
    });
  const before = markdown("old", 1);
  const plain = markdown("delivery", 2);
  const during = markdown("rollback", 3);
  const card = ThreadItem.parse({
    ...plain,
    parts: [{ type: "interaction", blockId: "block", spec: { version: 1, fallback, component } }],
  });
  const insert = `INSERT INTO messages(id,user_id,bot_id,item_json,created_at) VALUES (?,'a','pm',?,?)`;
  try {
    const old = new Database(path);
    try {
      old.exec("PRAGMA journal_mode = WAL");
      migrateLegacy(old, dir, "artifact-size");
      old.exec(`INSERT INTO users(id,logto_sub,cohub_user_id,display_name) VALUES ('a','a','a','Alice');
        INSERT INTO user_preferences(user_id) VALUES ('a');`);
      old.query(insert).run(before.id, JSON.stringify(before), before.createdAt);
    } finally {
      old.close();
    }
    const current = openDatabase(path);
    try {
      current
        .insert(messages)
        .values({
          id: card.id,
          userId: "a",
          botId: "pm",
          createdAt: card.createdAt,
          ...storeMessage(card),
        })
        .run();
      expect(new Feed(current, "a", "agent").snapshot().thread).toEqual([before, card]);
    } finally {
      current.$client.close();
    }
    const rollback = new Database(path);
    try {
      rollback.exec("PRAGMA foreign_keys = ON");
      migrate(drizzle(rollback), { migrationsFolder: dir });
      const rows = rollback.query("SELECT item_json FROM messages ORDER BY created_at").all();
      expect(rows).toEqual([before, plain].map((item) => ({ item_json: JSON.stringify(item) })));
      rollback.query(insert).run(during.id, JSON.stringify(during), during.createdAt);
    } finally {
      rollback.close();
    }
    const reopened = openDatabase(path);
    try {
      const feed = new Feed(reopened, "a", "agent");
      expect(feed.snapshot().thread).toEqual([before, card, during]);
      expect(reopened.$client.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
      expect(reopened.$client.query("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(() => reopened.$client.exec("UPDATE messages SET work_json = '{'")).toThrow();
      reopened.$client.exec(`UPDATE messages SET work_json = '{}' WHERE id = 'delivery'`);
      expect(feed.snapshot().thread).toEqual([before, plain, during]);
    } finally {
      reopened.$client.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});
