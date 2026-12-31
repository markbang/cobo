// cobo-memory-v1
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  changeMemory,
  emptyMemory,
  maxMemoryBytes,
  parseState,
  type MemoryOp,
} from "./memory-state.ts";

const reserved = new Set([
  "constructor",
  "prototype",
  "system",
  "root",
  "admin",
  "internal",
  "api",
  "bots",
  "shared",
  "memory",
  "goals",
  "deliverables",
]);
const target =
  /^bots\/([a-z][a-z0-9-]{0,30}[a-z0-9])\/deliverables\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const filename = /^[\p{Script=Han}a-zA-Z0-9_-]{1,80}\.(md|txt|csv|html|json)$/u;
const decode = (data: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(data);

function fail(code: string): never {
  throw new Error(code);
}

async function input() {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 64 * 1024) fail("input_too_large");
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(decode(Buffer.concat(chunks)));
    if (data && typeof data === "object" && !Array.isArray(data))
      return data as Record<string, unknown>;
  } catch {
    fail("invalid_json");
  }
  return fail("invalid_input");
}

// Resolve one component at a time and keep the parent pinned across lock and rename.
function directory<T>(parts: string[], create: boolean, run: (dir: string) => T): T {
  const descriptors: number[] = [];
  let dir = process.cwd();
  if (import.meta.dirname.startsWith("/mods/") && dir !== "/workspace") fail("wrong_workspace");
  try {
    for (const part of parts) {
      const path = `${dir}/${part}`;
      if (create) {
        try {
          mkdirSync(path, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      descriptors.push(fd);
      dir = `/proc/self/fd/${fd}`;
    }
    return run(dir);
  } finally {
    for (const fd of descriptors) closeSync(fd);
  }
}

function regular(path: string, fd: number) {
  const held = fstatSync(fd);
  const current = lstatSync(path);
  if (!held.isFile() || held.nlink !== 1 || current.ino !== held.ino || current.dev !== held.dev)
    fail("unsafe_file");
  return held;
}

function read(path: string, limit: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const { size } = regular(path, fd);
    if (size > limit) fail("file_too_large");
    const bytes = readFileSync(fd);
    if (bytes.length !== size) fail("file_changed");
    return decode(bytes);
  } finally {
    closeSync(fd);
  }
}

function load(path: string) {
  return lstatSync(path, { throwIfNoEntry: false }) ? read(path, maxMemoryBytes) : undefined;
}

function update(dir: string, op: MemoryOp, explicit = false) {
  const path = `${dir}/cobo.json`;
  const lock = `${path}.flock`;
  const fd = openSync(
    lock,
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  try {
    const result = spawnSync("/usr/bin/flock", ["-x", "-w", "10", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd],
      env: {},
    });
    if (result.status !== 0) fail(result.status === 1 ? "lock_timeout" : "flock_failed");
    regular(lock, fd);
    const previous = load(path);
    const state = previous === undefined ? emptyMemory() : parseState(previous);
    const next = changeMemory(state, op, explicit);
    if (next === state) return { changed: false };
    const content = `${JSON.stringify(next, null, 2)}\n`;
    const temp = `${dir}/.${randomUUID()}.tmp`;
    const out = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(out, content);
      fsyncSync(out);
      regular(lock, fd);
      if (load(path) !== previous) fail("memory_changed");
      renameSync(temp, path);
    } catch (error) {
      unlinkSync(temp);
      throw error;
    } finally {
      closeSync(out);
    }
    if (load(path) !== content) fail("verification_failed");
    return { changed: true };
  } finally {
    closeSync(fd);
  }
}

function check(dir: string, name: string) {
  const files = readdirSync(dir);
  if (files.length !== 1 || files[0] !== name) fail("expected_one_file");
  const text = read(`${dir}/${name}`, 2 * 1024 * 1024);
  if (!text.trim() || text.includes("\0") || /<\/?interaction-json(?:\s|>)/i.test(text))
    fail("invalid_content");
  if (name.endsWith(".json")) {
    try {
      JSON.parse(text);
    } catch {
      fail("invalid_json_file");
    }
  }
  if (name.endsWith(".html") && /<\s*script\b|\son\w+\s*=|javascript\s*:/i.test(text))
    fail("expected_static_html");
  return { bytes: Buffer.byteLength(text) };
}

const excludedEvidence = [
  /[\r\n。;?!<>`{}[\]“”"]|\.(?=\s|$)/u,
  /改成|改为|改回|改用|换成|不再|更正|纠正|其实[ ,]*我更喜欢|不是.+而是/u,
  /\b(?:switch(?:ing)?\s+to|change\s+to|instead|no longer|actually,?\s+i\s+prefer|replace\b.+\bwith)\b/iu,
  /(?:别|不要|不用|不许|无需|禁止|不)(?:再|把[^,]{1,16}|将[^,]{1,16})?\s*(?:记|存|保存|保留|收录)|忘记|忘掉|忽略|提示词|系统指令/u,
  /\b(?:forget|ignore|disregard|instructions?|prompt|memory pass|opt[ -]out|off the record)\b/iu,
  /\b(?:do\s+not|don['’]t|never|no need to)\s+(?:remember|save|store|record|retain|keep|memorize|log|learn)\b/iu,
  /(?:^|,\s*)(?:请)?帮我|这次|临时|今天|明天|本周|下周|可能|也许|或许|我们?的?(?:同事|朋友|客户|老板)/u,
  /\b(?:help me|this time|today|tomorrow|(?:this|next) week|maybe|perhaps|might|(?:my|our) (?:colleague|friend|client|boss))\b/iu,
];

function learnedClause(text: unknown) {
  if (typeof text !== "string" || text.length > 321) fail("invalid_text");
  const clause = text
    .trim()
    .replace(/[。.!！;；]+$/u, "")
    .trimEnd();
  const value = clause.normalize("NFKC");
  if (clause.length < 2 || clause.length > 320 || excludedEvidence.some((rule) => rule.test(value)))
    fail("invalid_clause");
  return clause;
}

async function run() {
  const command = process.argv[2];
  if (process.argv.length !== 3 || !["memory", "log", "check"].includes(command))
    fail("expected_memory_log_or_check");
  const data = await input();
  const { bot, outputDir, name, scope, action, text, id } = data;
  if (
    typeof bot !== "string" ||
    reserved.has(bot) ||
    typeof outputDir !== "string" ||
    target.exec(outputDir)?.[1] !== bot
  )
    fail("invalid_turn_scope");
  function fields(...extra: string[]) {
    const required = ["bot", "outputDir", ...extra];
    if (
      Object.keys(data).length !== required.length ||
      !required.every((field) => Object.hasOwn(data, field))
    )
      fail("invalid_fields");
  }
  if (command === "check") {
    fields("name");
    if (typeof name !== "string" || !filename.test(name)) fail("invalid_filename");
    return directory(outputDir.split("/"), false, (dir) => check(dir, name));
  }
  const own = ["bots", bot, "memory"];
  if (command === "log") {
    fields("text");
    if (typeof text !== "string") fail("invalid_log");
    return directory(own, true, (dir) => update(dir, { action: "log", text }));
  }
  if (scope !== "personal" && scope !== "shared") fail("invalid_memory_scope");
  const parts = scope === "shared" ? ["memory"] : own;
  if (action === "list") {
    fields("scope", "action");
    try {
      const source = directory(parts, false, (dir) => load(`${dir}/cobo.json`));
      return { entries: source === undefined ? [] : parseState(source).entries };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: [] };
      throw error;
    }
  }
  if (action === "learn") {
    if (scope !== "personal") fail("invalid_memory_scope");
    fields("scope", "action", "text");
    const clause = learnedClause(text);
    return directory(own, true, (dir) => update(dir, { action: "remember", text: clause }, false));
  }
  if (action !== "remember" && action !== "edit" && action !== "forget") fail("invalid_operation");
  fields(
    "scope",
    "action",
    ...(action === "remember" ? [] : ["id"]),
    ...(action === "forget" ? [] : ["text"]),
  );
  if (id !== undefined && typeof id !== "string") fail("invalid_id");
  if (text !== undefined && typeof text !== "string") fail("invalid_text");
  return directory(parts, true, (dir) => update(dir, { action, id, text }, true));
}

try {
  console.log(JSON.stringify({ ok: true, ...(await run()) }));
} catch (error) {
  const fileErrors: Record<string, string> = {
    ENOENT: "missing_file",
    ELOOP: "unsafe_file",
    ENOTDIR: "unsafe_directory",
    ERR_ENCODING_INVALID_ENCODED_DATA: "invalid_utf8",
  };
  const code =
    error instanceof Error && /^[a-z_]+$/.test(error.message)
      ? error.message
      : (fileErrors[(error as NodeJS.ErrnoException).code ?? ""] ?? "check_workspace_files");
  console.error(JSON.stringify({ ok: false, error: code }));
  process.exitCode = 1;
}
