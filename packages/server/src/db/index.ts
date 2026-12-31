import { Database } from "bun:sqlite";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import * as schema from "./schema";

export * from "./schema";

export function openDatabase(path = process.env.COBO_DB_PATH ?? "cobo.sqlite") {
  if (!path.trim()) throw new Error("COBO_DB_PATH cannot be empty");
  const sqlite = new Database(path, { create: true, strict: true });
  try {
    sqlite.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: join(import.meta.dir, "migrations") });
    return db;
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

export type CoboDatabase = ReturnType<typeof openDatabase>;
