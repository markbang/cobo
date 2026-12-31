import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { decisions, loops, openDatabase, users } from "./index";

test("the loop projection upgrades an M0 file without rewriting schedules or decision JSON", () => {
  const dir = mkdtempSync(join(tmpdir(), "cobo-m0-"));
  const path = join(dir, "app.sqlite");
  const optionsJson = [{ id: "yes", label: "Yes" }];
  const resolutionJson = { optionId: "yes" };
  const trigger = { kind: "schedule", cron: "0 8 * * *", timezone: "Asia/Shanghai" };
  try {
    const migrations = join(import.meta.dir, "migrations");
    const journal = JSON.parse(readFileSync(join(migrations, "meta/_journal.json"), "utf8"));
    mkdirSync(join(dir, "meta"));
    writeFileSync(
      join(dir, "meta/_journal.json"),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, 1) }),
    );
    copyFileSync(join(migrations, "0000_init.sql"), join(dir, "0000_init.sql"));
    const sqlite = new Database(path);
    try {
      const db = drizzle(sqlite);
      migrate(db, { migrationsFolder: dir });
      db.insert(users).values({ id: "a", cohubUserId: "a", displayName: "A", logtoSub: "a" }).run();
      sqlite.run(
        "INSERT INTO loops(id, user_id, title, trigger_json, cohub_cron_job_id, last_triggered_at) VALUES ('old','a','Brief',?,'job',1234)",
        [JSON.stringify(trigger)],
      );
      db.insert(decisions)
        .values({
          id: "card",
          userId: "a",
          messageId: "m",
          blockId: "b",
          cohubSessionId: "s",
          cohubTurnId: "t",
          kind: "decision",
          title: "Continue?",
          status: "resolved",
          optionsJson,
          resolutionJson,
        })
        .run();
    } finally {
      sqlite.close();
    }
    const db = openDatabase(path);
    try {
      expect(db.select().from(loops).get()).toMatchObject({
        id: "old",
        triggerJson: trigger,
        cohubCronJobId: "job",
        lastTriggeredAt: 1234,
        runJson: null,
      });
      expect(db.select().from(decisions).get()).toMatchObject({ optionsJson, resolutionJson });
    } finally {
      db.$client.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});
