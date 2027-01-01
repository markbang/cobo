import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { bots, openDatabase } from "./index";
import { migrateLegacy } from "./migration-fixture";

function populate(sqlite: Database, owner: string, rowid: number) {
  const space = `space-${owner}`;
  const main = `main-${owner}`;
  const message = `msg-${owner}`;
  const artifactId = `file-${owner}`;
  const options = [{ id: "yes", label: "确认" }];
  const item = {
    id: message,
    role: "assistant",
    status: "complete",
    createdAt: 123,
    parts: [
      {
        type: "interaction",
        blockId: "choice",
        spec: {
          version: 1,
          fallback: "继续？",
          component: { kind: "decision", title: "继续？", options },
        },
      },
      {
        type: "interaction",
        blockId: "file",
        spec: {
          version: 1,
          fallback: "PRD",
          component: { kind: "artifact", title: "PRD", artifactId },
        },
      },
    ],
  };
  sqlite.run("INSERT INTO users(id, logto_sub, cohub_user_id, display_name) VALUES (?1,?1,?1,?1)", [
    owner,
  ]);
  sqlite.run("INSERT INTO user_preferences(user_id, locale, theme) VALUES (?, 'en', 'dark')", [
    owner,
  ]);
  sqlite.run(
    `INSERT INTO assistants(user_id, cohub_space_id, main_session_id, memory_session_id, space_state, setup_version)
     VALUES (?, ?, ?, ?, 'ready', 2)`,
    [owner, space, main, `memory-${owner}`],
  );
  sqlite.run(
    `INSERT INTO messages(rowid, id, user_id, cohub_session_id, cohub_turn_id, item_json, created_at)
     VALUES (?, ?, ?, ?, 'turn', ?, 123)`,
    [rowid, message, owner, main, JSON.stringify(item)],
  );
  sqlite.run(
    `INSERT INTO decisions(id, user_id, message_id, block_id, cohub_session_id, cohub_turn_id, kind,
        title, options_json, status, resolution_json, resolved_at)
     VALUES (?, ?, ?, 'choice', ?, 'turn', 'decision', '继续？', ?, 'resolved', '{"optionId":"yes"}', 124)`,
    [`decision-${owner}`, owner, message, main, JSON.stringify(options)],
  );
  sqlite.run(
    `INSERT INTO notifications(id, user_id, event_id, collapse_key, title, delivery, read_at)
     VALUES (?, ?, 'event', 'daily', 'Check', 'banner', 125)`,
    [`note-${owner}`, owner],
  );
  sqlite.run(
    `INSERT INTO loops(id, user_id, title, trigger_json, schedule_cron, timezone, cohub_cron_job_id,
        hook_name, goal_path, enabled, last_digest_hash, last_triggered_at, run_json)
     VALUES (?, ?, 'Review', '{"kind":"schedule","cron":"0 9 * * *","timezone":"UTC"}', '0 9 * * *',
        'UTC', 'job', 'check', 'goals/check.md', 0, 'digest', 123,
        '{"turnId":"turn","status":"completed","summary":"Done","eventKey":"event"}')`,
    [`loop-${owner}`, owner],
  );
  sqlite.run(
    `INSERT INTO artifacts(artifact_id, user_id, cohub_space_id, path, mime, hash)
     VALUES (?, ?, ?, 'deliverables/spec.md', 'text/markdown', 'hash')`,
    [artifactId, owner, space],
  );
  sqlite.run(
    "INSERT INTO hook_deliveries(user_id, cohub_space_id, delivery_key) VALUES (?, ?, 'same')",
    [owner, space],
  );
}

const attributed = ["messages", "decisions", "notifications", "loops", "artifacts"];
const unchanged = ["users", "user_preferences", "assistants", "hook_deliveries", "logto_sessions"];
const rows = (sqlite: Database, table: string) =>
  sqlite.query<Record<string, unknown>, []>(`SELECT rowid, * FROM ${table} ORDER BY rowid`).all();

function legacyState(path: string, dir: string) {
  const sqlite = new Database(path);
  try {
    migrateLegacy(sqlite, dir, "M2");
    populate(sqlite, "a", 10);
    populate(sqlite, "b", 20);
    sqlite.run(
      "INSERT INTO users(id, logto_sub, cohub_user_id, display_name) VALUES ('c','c','c','C')",
    );
    sqlite.run("INSERT INTO logto_sessions VALUES ('legacy','opaque',2,123456)");
    return [...attributed, ...unchanged].map((table) => ({
      table,
      expected: rows(sqlite, table).map((row) => ({
        ...row,
        ...(attributed.includes(table) && { bot_id: "cos" }),
        ...(table === "messages" && { agent_prompt_hash: null, work_json: null }),
        ...(table === "artifacts" && { size: null }),
      })),
    }));
  } finally {
    sqlite.close();
  }
}

test("M2 upgrades every account, preserving rows, links, session bindings and subsequent edits on reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "cobo-m2-"));
  const path = join(dir, "app.sqlite");
  try {
    const before = legacyState(path, dir);
    for (const first of [true, false]) {
      const db = openDatabase(path);
      try {
        const sqlite = db.$client;
        expect(sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
        for (const { table, expected } of before) expect(rows(sqlite, table)).toEqual(expected);
        for (const table of attributed) {
          expect(() =>
            sqlite.run(`UPDATE ${table} SET bot_id = 'missing' WHERE user_id = 'a'`),
          ).toThrow(/FOREIGN KEY/);
        }
        const team = db.select().from(bots).orderBy(bots.userId, bots.slug).all();
        expect(team).toHaveLength(6);
        for (const userId of ["a", "b", "c"]) {
          expect(team.filter((bot) => bot.userId === userId)).toMatchObject([
            {
              slug: "cos",
              isPrimary: true,
              mainSessionId: userId === "c" ? null : `main-${userId}`,
              memorySessionId: userId === "c" ? null : `memory-${userId}`,
            },
            {
              slug: "pm",
              isPrimary: false,
              mainSessionId: null,
              memorySessionId: null,
              name: !first && userId === "a" ? "Planner" : null,
            },
          ]);
        }
        if (first) {
          db.update(bots)
            .set({ name: "Planner" })
            .where(and(eq(bots.userId, "a"), eq(bots.slug, "pm")))
            .run();
        }
      } finally {
        db.$client.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});
