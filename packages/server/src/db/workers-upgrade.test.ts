import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { assistants, bots, logtoSessions, openDatabase, workers } from "./index";
import { migrateLegacy } from "./migration-fixture";

test("agent v2 and v3 can take turns writing the same database without detaching sessions", () => {
  const dir = mkdtempSync(join(tmpdir(), "cobo-workers-"));
  const path = join(dir, "current.sqlite");
  try {
    const old = new Database(path);
    try {
      migrateLegacy(old, dir, "agent-v2");
      old.exec(`INSERT INTO users(id,logto_sub,cohub_user_id,display_name) VALUES ('a','a','a','Alice');
        INSERT INTO assistants(user_id,cohub_space_id,main_session_id,memory_session_id,space_state,setup_version)
          VALUES ('a','space','main','memory','ready',-1);
        INSERT INTO logto_sessions VALUES ('old','opaque',2,123456);`);
    } finally {
      old.close();
    }
    const binding = {
      id: "one",
      userId: "a",
      botId: "cos",
      cohubSpaceId: "space",
      ownerSessionId: "main",
      sessionId: "worker",
      spawnKey: "key",
      turnId: "task",
      status: "failed",
    } as const;
    const current = openDatabase(path);
    try {
      current.insert(workers).values(binding).run();
      for (const patch of [
        { sessionId: "main" },
        { sessionId: "worker" },
        { botId: "unknown", sessionId: "other" },
        { spawnKey: "key", sessionId: "other" },
      ])
        expect(() =>
          current
            .insert(workers)
            .values({ ...binding, id: "two", spawnKey: "new", ...patch })
            .run(),
        ).toThrow();
    } finally {
      current.$client.close();
    }
    const rollback = new Database(path);
    try {
      rollback.exec("PRAGMA foreign_keys = ON");
      migrate(drizzle(rollback), { migrationsFolder: dir });
      rollback.exec(
        "UPDATE bots SET name='Chief' WHERE slug='cos'; INSERT INTO logto_sessions VALUES ('new','opaque',1,123456)",
      );
    } finally {
      rollback.close();
    }
    const upgraded = openDatabase(path);
    try {
      expect(upgraded.select().from(workers).all()).toMatchObject([binding]);
      expect(upgraded.select().from(logtoSessions).all()).toHaveLength(2);
      expect(upgraded.select().from(assistants).get()).toMatchObject({
        setupVersion: -1,
        mainSessionId: "main",
        memorySessionId: "memory",
      });
      expect(upgraded.select().from(bots).orderBy(bots.slug).all()).toMatchObject([
        { slug: "cos", name: "Chief", mainSessionId: "main", memorySessionId: "memory" },
        { slug: "pm" },
      ]);
      expect(upgraded.$client.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      upgraded.$client.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});
