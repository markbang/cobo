import type { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";

export function migrateLegacy(
  sqlite: Database,
  dir: string,
  version:
    | "M0"
    | "M2"
    | "agent-v1"
    | "agent-v2"
    | "agent-v3"
    | "artifact-size"
    | "message-work"
    | "history-index"
    | "write-receipts",
) {
  const migrations = join(import.meta.dir, "migrations");
  const journal = JSON.parse(readFileSync(join(migrations, "meta/_journal.json"), "utf8"));
  const entries = journal.entries.slice(
    0,
    {
      M0: 1,
      M2: 2,
      "agent-v1": 3,
      "agent-v2": 4,
      "agent-v3": 5,
      "artifact-size": 6,
      "message-work": 7,
      "history-index": 9,
      "write-receipts": 10,
    }[version],
  );
  mkdirSync(join(dir, "meta"));
  writeFileSync(join(dir, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  for (const { tag } of entries) {
    copyFileSync(join(migrations, `${tag}.sql`), join(dir, `${tag}.sql`));
  }
  sqlite.exec("PRAGMA foreign_keys = ON");
  migrate(drizzle(sqlite), { migrationsFolder: dir });
}
