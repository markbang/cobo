import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";

// Persistent across the old binary's lifetime; never part of app migrations or cascades.
const mapping = `CREATE TABLE cobo_v2_rollback (
  user_id TEXT NOT NULL, slug TEXT NOT NULL, cohub_space_id TEXT NOT NULL,
  main_session_id TEXT NOT NULL, memory_session_id TEXT NOT NULL UNIQUE,
  batch_size INTEGER NOT NULL, PRIMARY KEY (user_id, slug)
) STRICT`;

class Refusal extends Error {}

function change(db: Database, action: "detach" | "restore") {
  function rejectIf(sql: string, reason: string) {
    if (db.query(sql).get()) throw new Refusal(reason);
  }
  function checkBindings() {
    rejectIf(
      `SELECT 1 FROM assistants a LEFT JOIN bots b ON b.user_id=a.user_id AND b.slug='cos'
       WHERE a.setup_version IS NOT -1 OR a.space_state IS NOT 'ready'
          OR coalesce(trim(a.cohub_space_id),'')='' OR b.is_primary IS NOT 1
          OR a.main_session_id IS NOT b.main_session_id OR a.memory_session_id IS NOT b.memory_session_id`,
      "Expected ready direct/agent bindings with matching cos sessions.",
    );
    rejectIf(
      `SELECT 1 FROM bots b LEFT JOIN assistants a USING(user_id)
       WHERE (a.user_id IS NULL AND (b.main_session_id IS NOT NULL OR b.memory_session_id IS NOT NULL))
          OR (a.user_id IS NOT NULL AND coalesce(trim(b.main_session_id),'')='')`,
      "Incomplete bot bindings.",
    );
    rejectIf(
      `SELECT 1 FROM (SELECT main_session_id AS id FROM bots UNION ALL SELECT memory_session_id FROM bots)
       WHERE id IS NOT NULL GROUP BY id HAVING count(*) > 1 OR trim(id)=''`,
      "Empty or conflicting sessions.",
    );
  }

  rejectIf("SELECT 1 FROM pragma_quick_check WHERE quick_check!='ok'", "SQLite check failed.");
  rejectIf("PRAGMA foreign_key_check", "Broken references.");
  rejectIf(
    `SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM pragma_table_info('messages') WHERE name='agent_prompt_hash')
        OR NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='assistants_rebind_cos')`,
    "Expected the v2 messages schema and cos trigger.",
  );
  rejectIf(
    `SELECT 1 FROM messages
     WHERE coalesce(json_extract(item_json,'$.status'),'') NOT IN ('complete','failed')`,
    "Drain streaming turns and check message status first.",
  );
  checkBindings();
  const existing = db
    .query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE name='cobo_v2_rollback'")
    .get();
  if (action === "detach") {
    if (existing) throw new Refusal("Rollback mapping already present. Do not detach twice.");
    db.run(mapping);
    const { changes } = db.run(`INSERT INTO cobo_v2_rollback
      SELECT b.user_id, b.slug, a.cohub_space_id, b.main_session_id, b.memory_session_id, count(*) OVER ()
      FROM bots b JOIN assistants a USING(user_id) WHERE b.memory_session_id IS NOT NULL`);
    if (!changes) throw new Refusal("No memory bindings to detach.");
    // assistants_rebind_cos mirrors both operations to cos. Never patch cos independently.
    db.run("UPDATE assistants SET memory_session_id=NULL WHERE memory_session_id IS NOT NULL");
    db.run(
      "UPDATE bots SET memory_session_id=NULL WHERE slug!='cos' AND memory_session_id IS NOT NULL",
    );
    checkBindings();
    rejectIf("SELECT 1 FROM bots WHERE memory_session_id IS NOT NULL", "Detach incomplete.");
    return changes;
  }

  if (existing?.sql !== mapping) throw new Refusal("Expected an intact rollback mapping.");
  rejectIf("SELECT 1 FROM bots WHERE memory_session_id IS NOT NULL", "New memory bindings found.");
  const size = db.query<{ n: number }, []>("SELECT count(*) AS n FROM cobo_v2_rollback").get()!.n;
  if (!size) throw new Refusal("Empty rollback mapping.");
  rejectIf(
    `SELECT 1 FROM cobo_v2_rollback r LEFT JOIN bots b USING(user_id,slug)
     LEFT JOIN assistants a USING(user_id)
     WHERE a.cohub_space_id IS NOT r.cohub_space_id OR b.main_session_id IS NOT r.main_session_id
        OR r.batch_size != (SELECT count(*) FROM cobo_v2_rollback)`,
    "Incomplete mapping or changed owner, space, bot or main session.",
  );
  db.run(`UPDATE assistants SET memory_session_id=r.memory_session_id FROM cobo_v2_rollback r
          WHERE assistants.user_id=r.user_id AND r.slug='cos'`);
  db.run(`UPDATE bots SET memory_session_id=r.memory_session_id FROM cobo_v2_rollback r
          WHERE bots.user_id=r.user_id AND bots.slug=r.slug AND r.slug!='cos'`);
  checkBindings();
  rejectIf(
    `SELECT 1 FROM cobo_v2_rollback r LEFT JOIN bots b USING(user_id,slug)
     WHERE b.memory_session_id IS NOT r.memory_session_id`,
    "Restore incomplete.",
  );
  db.run("DROP TABLE cobo_v2_rollback");
  return size;
}

try {
  const [action, offline, path, ...extra] = Bun.argv.slice(2);
  if (
    (action !== "detach" && action !== "restore") ||
    offline !== "--offline" ||
    !path ||
    !isAbsolute(path) ||
    extra.length ||
    !statSync(path, { throwIfNoEntry: false })?.isFile()
  )
    throw new Refusal(
      "Usage: bun memory-rollback.ts <detach|restore> --offline /absolute/existing.sqlite",
    );
  const db = new Database(path, { readwrite: true, create: false });
  try {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA locking_mode=EXCLUSIVE");
    const count = db.transaction(() => change(db, action)).exclusive();
    console.log(`${action}: ${count} bindings`);
  } finally {
    db.close();
  }
} catch (error) {
  console.error(
    error instanceof Refusal
      ? error.message
      : "Rollback failed. Check offline lock, file and schema.",
  );
  process.exitCode = 1;
}
