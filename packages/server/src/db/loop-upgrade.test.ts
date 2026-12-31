import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decisions, loops, openDatabase } from "./index";
import { migrateLegacy } from "./migration-fixture";

test("the loop projection upgrades an M0 file without rewriting schedules or decision JSON", () => {
  const dir = mkdtempSync(join(tmpdir(), "cobo-m0-"));
  const path = join(dir, "app.sqlite");
  const optionsJson = [{ id: "yes", label: "Yes" }];
  const resolutionJson = { optionId: "yes" };
  const trigger = { kind: "schedule", cron: "0 8 * * *", timezone: "Asia/Shanghai" };
  try {
    const sqlite = new Database(path);
    try {
      migrateLegacy(sqlite, dir, "M0");
      sqlite.run(
        "INSERT INTO users(id, cohub_user_id, display_name, logto_sub) VALUES ('a','a','A','a')",
      );
      sqlite.run(
        "INSERT INTO loops(id, user_id, title, trigger_json, cohub_cron_job_id, last_triggered_at) VALUES ('old','a','Brief',?,'job',1234)",
        [JSON.stringify(trigger)],
      );
      sqlite.run(
        `INSERT INTO decisions(id, user_id, message_id, block_id, cohub_session_id, cohub_turn_id,
          kind, title, status, options_json, resolution_json)
         VALUES ('card','a','m','b','s','t','decision','Continue?','resolved',?,?)`,
        [JSON.stringify(optionsJson), JSON.stringify(resolutionJson)],
      );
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
