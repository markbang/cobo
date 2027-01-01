import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { Feed } from "../feed";
import { artifacts, openDatabase } from "./index";
import { migrateLegacy } from "./migration-fixture";

test("artifact sizes survive rollback without changing legacy attachments", () => {
  const dir = mkdtempSync(join(tmpdir(), "cobo-size-"));
  const path = join(dir, "current.sqlite");
  const insertLegacy = `INSERT INTO artifacts(artifact_id,user_id,cohub_space_id,path,mime)
    VALUES (?, 'a', 'space', 'private/note.md', 'text/markdown')`;
  const legacy = { botId: "cos", name: "note.md", mime: "text/markdown" };
  const max = 128 * 1024 * 1024;
  try {
    const old = new Database(path);
    try {
      old.exec("PRAGMA journal_mode = WAL");
      migrateLegacy(old, dir, "agent-v3");
      old.exec(`INSERT INTO users(id,logto_sub,cohub_user_id,display_name) VALUES ('a','a','a','Alice');
        INSERT INTO user_preferences(user_id) VALUES ('a');`);
      old.query(insertLegacy).run("old");
    } finally {
      old.close();
    }
    const current = openDatabase(path);
    try {
      expect(new Feed(current, "a").snapshot().artifacts).toStrictEqual([{ ...legacy, id: "old" }]);
      const put = (id: string, size: number) =>
        current
          .insert(artifacts)
          .values({
            id,
            userId: "a",
            cohubSpaceId: "space",
            path: `private/${id}.zip`,
            mime: "application/zip",
            size,
          })
          .run();
      put("empty", 0);
      put("max", max);
      for (const invalid of [-1, 0.5, max + 1]) expect(() => put("bad", invalid)).toThrow();
    } finally {
      current.$client.close();
    }
    const rollback = new Database(path);
    try {
      rollback.exec("PRAGMA foreign_keys = ON");
      migrate(drizzle(rollback), { migrationsFolder: dir });
      rollback.query(insertLegacy).run("rollback");
    } finally {
      rollback.close();
    }
    const reopened = openDatabase(path);
    try {
      const refs = new Feed(reopened, "a").snapshot().artifacts;
      expect(refs.sort((a, b) => a.id.localeCompare(b.id))).toStrictEqual([
        { id: "empty", botId: "cos", name: "empty.zip", mime: "application/zip", size: 0 },
        { id: "max", botId: "cos", name: "max.zip", mime: "application/zip", size: max },
        { ...legacy, id: "old" },
        { ...legacy, id: "rollback" },
      ]);
      expect(reopened.$client.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      reopened.$client.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});
