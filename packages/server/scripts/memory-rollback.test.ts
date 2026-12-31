import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db";

let dir: string, path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "memory-rollback-"));
  path = join(dir, "private.sqlite");
  using db = openDatabase(path).$client;
  db.exec(`INSERT INTO users(id,logto_sub,cohub_user_id,display_name)
             VALUES ('private-a','a','a','a'),('private-b','b','b','b');
           INSERT INTO assistants(user_id,cohub_space_id,main_session_id,memory_session_id,setup_version,space_state)
             VALUES ('private-a','space-a','main-a','memory-a',-1,'ready'),
                    ('private-b','space-b','main-b','memory-b',-1,'ready');
           UPDATE bots SET main_session_id='main-'||user_id, memory_session_id='memory-'||user_id WHERE slug='pm';
           INSERT INTO messages(id,user_id,item_json,agent_prompt_hash)
             VALUES ('before','private-a','{"status":"complete"}','private-hash');
           INSERT INTO logto_sessions(session_id,data,expires_at) VALUES ('private-id','private-data',10)`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function cli(...args: string[]) {
  const result = Bun.spawnSync([
    process.execPath,
    "--no-env-file",
    join(import.meta.dir, "memory-rollback.ts"),
    ...args,
  ]);
  const output = result.stdout.toString() + result.stderr.toString();
  expect(output).not.toMatch(/private|space-a|main-a|memory-a/);
  return { code: result.exitCode, output: output.trim() };
}
function run(action: string) {
  return cli(action, "--offline", path);
}
function exec(sql: string) {
  using db = new Database(path);
  db.exec(sql);
}
function state() {
  using db = new Database(path);
  return {
    assistants: db.query("SELECT * FROM assistants ORDER BY user_id").all(),
    bots: db
      .query(
        "SELECT user_id,slug,main_session_id,memory_session_id FROM bots ORDER BY user_id,slug",
      )
      .all(),
    messages: db.query("SELECT * FROM messages ORDER BY rowid").all(),
    logto: db.query("SELECT * FROM logto_sessions").all(),
    mapping: db.query("SELECT 1 FROM sqlite_schema WHERE name='cobo_v2_rollback'").get()
      ? db.query("SELECT * FROM cobo_v2_rollback ORDER BY user_id,slug").all()
      : null,
  };
}

test("round trip keeps old and intervening messages, accounts, main sessions and trigger bindings", () => {
  const before = state();
  expect(run("detach")).toEqual({ code: 0, output: "detach: 4 bindings" });
  const detached = state();
  expect(detached.mapping).toHaveLength(4);
  for (const row of [...detached.assistants, ...detached.bots])
    expect(row).toMatchObject({ memory_session_id: null });
  expect(run("detach").code).toBe(1);
  expect(state()).toEqual(detached);
  exec(
    `INSERT INTO messages(id,user_id,item_json) VALUES ('during','private-b','{"status":"complete"}')`,
  );
  const messages = state().messages;
  expect(messages).toHaveLength(2);
  expect(messages[0]).toEqual(before.messages[0]);
  expect(run("restore")).toEqual({ code: 0, output: "restore: 4 bindings" });
  expect(run("restore").code).toBe(1);
  expect(state()).toEqual({ ...before, messages });
});

test("restore leaves newly provisioned accounts and bots without saved memory alone", () => {
  exec("UPDATE bots SET memory_session_id=NULL WHERE slug='pm'");
  expect(run("detach")).toEqual({ code: 0, output: "detach: 2 bindings" });
  exec(`INSERT INTO users(id,logto_sub,cohub_user_id,display_name) VALUES ('c','c','c','c');
        INSERT INTO assistants(user_id,cohub_space_id,main_session_id,setup_version,space_state)
          VALUES ('c','space-c','main-c',-1,'ready');
        UPDATE bots SET main_session_id='main-pm-c' WHERE user_id='c' AND slug='pm'`);
  expect(run("restore")).toEqual({ code: 0, output: "restore: 2 bindings" });
  expect(state().bots).toMatchObject([
    { user_id: "c", slug: "cos", memory_session_id: null },
    { user_id: "c", slug: "pm", memory_session_id: null },
    { user_id: "private-a", slug: "cos", memory_session_id: "memory-a" },
    { user_id: "private-a", slug: "pm", memory_session_id: null },
    { user_id: "private-b", slug: "cos", memory_session_id: "memory-b" },
    { user_id: "private-b", slug: "pm", memory_session_id: null },
  ]);
});

test("requires explicit offline action and existing file; refuses live WAL access", () => {
  expect(cli("detach", path).code).toBe(1);
  expect(run("other").code).toBe(1);
  expect(cli("detach", "--offline", path + ".missing").code).toBe(1);
  expect(existsSync(path + ".missing")).toBeFalse();
  using db = new Database(path);
  db.exec("BEGIN IMMEDIATE");
  expect(run("detach").code).toBe(1);
  db.exec("ROLLBACK");
});

test.each([
  "UPDATE assistants SET setup_version=0 WHERE user_id='private-a'",
  "UPDATE assistants SET space_state='provisioning'",
  `UPDATE messages SET item_json='{"status":"streaming"}'`,
  "UPDATE bots SET memory_session_id='wrong' WHERE user_id='private-b' AND slug='cos'",
  "UPDATE bots SET memory_session_id='main-a' WHERE user_id='private-b' AND slug='pm'",
  "DROP TRIGGER assistants_rebind_cos",
  "CREATE TRIGGER stop_pm BEFORE UPDATE ON bots WHEN OLD.slug='pm' BEGIN SELECT RAISE(ABORT,'private'); END",
])("refuses unsafe detach without changes: %s", (sql) => {
  exec(sql);
  const before = state();
  expect(run("detach").code).toBe(1);
  expect(state()).toEqual(before);
});

test.each([
  "UPDATE assistants SET cohub_space_id='other' WHERE user_id='private-a'",
  "UPDATE assistants SET main_session_id='other' WHERE user_id='private-a'",
  "UPDATE bots SET slug='other' WHERE slug='pm'",
  "UPDATE bots SET memory_session_id='new' WHERE user_id='private-b' AND slug='pm'",
  "UPDATE bots SET main_session_id='memory-a' WHERE user_id='private-b' AND slug='pm'",
  "DELETE FROM cobo_v2_rollback WHERE slug='pm'",
  "DROP TRIGGER assistants_rebind_cos",
  `UPDATE messages SET item_json='{"status":"streaming"}'`,
])("refuses unsafe restore and retains the mapping: %s", (sql) => {
  expect(run("detach").code).toBe(0);
  exec(sql);
  const before = state();
  expect(run("restore").code).toBe(1);
  expect(state()).toEqual(before);
});
