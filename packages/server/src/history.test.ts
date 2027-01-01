import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadItem } from "@cobo/protocol";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { openDatabase } from "./db";
import { migrateLegacy } from "./db/migration-fixture";
import { historySearch } from "./history";

const userId = "person-a";
const other = "person-b";
const botId = "cos";

function seed(sqlite: Database) {
  for (const id of [userId, other]) {
    sqlite.run(
      "INSERT INTO users(id, logto_sub, cohub_user_id, display_name) VALUES (?1,?1,?1,?1)",
      [id],
    );
  }
}

function put(sqlite: Database, text: string, patch: Partial<ThreadItem> = {}, owner = userId) {
  const item: ThreadItem = {
    id: crypto.randomUUID(),
    botId,
    role: "user",
    status: "complete",
    parts: [{ type: "markdown", text }],
    createdAt: 100,
    ...patch,
  };
  sqlite.run(
    `INSERT INTO messages(id, user_id, bot_id, created_at, item_json, cohub_session_id, cohub_turn_id, agent_prompt_hash)
     VALUES (?, ?, ?, ?, ?, 'internal-session', 'internal-turn', 'internal-hash')`,
    [item.id, owner, item.botId!, item.createdAt, JSON.stringify(item)],
  );
  return item;
}

function history(db: ReturnType<typeof openDatabase>) {
  return (payload: unknown) => historySearch({ db, userId, botId }, payload).matches;
}

test("literal recall handles unsegmented Chinese, punctuation, short terms and ASCII case without changing text", () => {
  const db = openDatabase(":memory:");
  const sql = db.$client;
  const search = history(db);
  try {
    seed(sql);
    const text = `  请核对刚才安卓登录方案的所有决定\nBangent v0.20.0 🛠️\n"OR" * -_ % ()!\n[private] sessionId = 'x' `;
    put(sql, text);
    put(sql, "请核对刚才安卓以外的方案 v0X20Y0");
    put(sql, "z", { role: "assistant" });
    sql.exec("PRAGMA query_only = ON");
    for (const query of [
      "登录",
      "登",
      "安卓登录方案",
      "bANGENT",
      "v0.20.0",
      "ba",
      "🛠",
      '"OR" * -_ % ()!',
      "[private]",
      "  请",
      "!",
      "N",
    ]) {
      expect(search({ query }).map((m) => m.text)).toEqual([text]);
    }
    expect(search({ query: "安卓" })).toHaveLength(2);
    expect(search({ query: "Z" }).map((m) => m.text)).toEqual(["z"]);
    expect(search({ query: "v0.2_" })).toEqual([]);
    expect(search({ query: `" OR 1=1 --` })).toEqual([]);
  } finally {
    sql.close();
  }
});

test("matches and both context windows follow feed order within one member and owner, even on tied timestamps", () => {
  const db = openDatabase(":memory:");
  const sql = db.$client;
  const search = history(db);
  try {
    seed(sql);
    put(sql, "first");
    put(sql, "earlier", { createdAt: 90 });
    put(sql, "target");
    put(sql, "target from another account", {}, other);
    put(sql, "target from another account", { botId: "pm" }, other);
    put(sql, "target from pm", { botId: "pm", role: "assistant" });
    put(sql, "target incomplete", { role: "assistant", status: "streaming" });
    put(sql, "target failed", { role: "assistant", status: "failed" });
    put(sql, "", { role: "assistant", parts: [] });
    put(sql, "next", { role: "assistant" });
    put(sql, "last");
    const quote = (text: string, role: ThreadItem["role"] = "user", createdAt = 100) => ({
      botId,
      role,
      text,
      createdAt,
    });
    const hit = { ...quote("target"), before: [], after: [] };
    expect(search({ query: "target" })).toEqual([hit]);
    expect(search({ query: "target", context: 2 })).toEqual([
      {
        ...hit,
        before: [quote("earlier", "user", 90), quote("first")],
        after: [quote("next", "assistant"), quote("last")],
      },
    ]);
    const pm = { ...hit, botId: "pm", role: "assistant" as const, text: "target from pm" };
    expect(search({ query: "target", bot: "pm", context: 3 })).toEqual([pm]);
    expect(search({ query: "target", bot: "all", context: 3, limit: 1 })).toEqual([pm]);
    expect(search({ query: "target", bot: "all" })).toEqual([pm, hit]);
    expect(search({ query: "internal", bot: "all" })).toEqual([]);
  } finally {
    sql.close();
  }
});

test("exact filtering precedes limits and input validation does not coerce values", () => {
  const db = openDatabase(":memory:");
  const sql = db.$client;
  const search = history(db);
  try {
    seed(sql);
    const prefix = "a".repeat(15) + "🛠";
    const query = prefix + "中".repeat(5000);
    put(sql, query);
    for (let i = 0; i < 22; i++) put(sql, `${prefix}${i}`);
    expect(search({ query, limit: 1 }).map((m) => m.text)).toEqual([query]);
    expect(search({ query: prefix })).toHaveLength(10);
    expect(search({ query: prefix, limit: 20 })).toHaveLength(20);
    for (const invalid of [
      { query: " " },
      { query: "\0" },
      { query: "\ud800" },
      { query: "a".repeat(32001) },
      { bot: "../pm" },
      { userId: other },
      { limit: 0 },
      { limit: 21 },
      { limit: "2" },
      { context: -1 },
      { context: 4 },
      { context: 2.5 },
    ])
      expect(() => search({ query, ...invalid })).toThrow("invalid_request");
  } finally {
    sql.close();
  }
});

test("upgrade backfills only visible parts; rollback writers keep the index current without application functions", () => {
  const dir = mkdtempSync(join(tmpdir(), "cobo-history-"));
  const path = join(dir, "history.sqlite");
  try {
    const old = new Database(path);
    let card: ThreadItem;
    try {
      old.exec("PRAGMA journal_mode = WAL");
      migrateLegacy(old, dir, "message-work");
      seed(old);
      card = put(old, "", {
        role: "assistant",
        parts: [
          { type: "markdown", text: "intro" },
          {
            type: "interaction",
            blockId: "internal-block",
            spec: {
              version: 1,
              fallback: "确认安卓发布？",
              component: { kind: "artifact", artifactId: "internal-file", title: "preview" },
            },
          },
          { type: "markdown", text: "end" },
        ],
      });
    } finally {
      old.close();
    }
    const current = openDatabase(path);
    try {
      const search = history(current);
      expect(search({ query: "安卓" }).map((m) => m.text)).toEqual(["intro\n确认安卓发布？\nend"]);
      expect(search({ query: "internal" })).toEqual([]);
      expect(current.$client.query("SELECT item_json FROM messages").get()).toEqual({
        item_json: JSON.stringify(card),
      });
    } finally {
      current.$client.close();
    }
    const rollback = new Database(path);
    try {
      rollback.exec("PRAGMA foreign_keys = ON");
      migrate(drizzle(rollback), { migrationsFolder: dir });
      const pending = put(rollback, "安卓", { role: "assistant", status: "streaming" });
      rollback.run("UPDATE messages SET item_json = ? WHERE id = ?", [
        JSON.stringify({ ...pending, status: "complete" }),
        pending.id,
      ]);
      rollback.run("DELETE FROM messages WHERE id = ?", [card.id]);
      put(rollback, "rollback");
    } finally {
      rollback.close();
    }
    const reopened = openDatabase(path);
    try {
      const search = history(reopened);
      expect(search({ query: "安卓" }).map((m) => m.text)).toEqual(["安卓"]);
      expect(search({ query: "rollback" })).toHaveLength(1);
      reopened.$client.run("UPDATE messages SET user_id = ?", [other]);
      expect(search({ query: "安卓", bot: "all" })).toEqual([]);
      expect(
        historySearch({ db: reopened, userId: other, botId }, { query: "安卓" }).matches,
      ).toHaveLength(1);
      reopened.$client.run("DELETE FROM users WHERE id = ?", [other]);
      expect(reopened.$client.query("SELECT count(*) AS n FROM history_text").get()).toEqual({
        n: 0,
      });
      expect(reopened.$client.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      reopened.$client.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});
