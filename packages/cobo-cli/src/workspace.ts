import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { callbackOrigin, CliError } from "./config.ts";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const text = z.string().trim().min(1);
const key = z.strictObject({ id });
const memory = key.extend({ text: text.max(8192) });
const entries = z
  .array(memory.extend({ updatedAt: z.int().nonnegative() }))
  .refine((items) => new Set(items.map((item) => item.id)).size === items.length);

export function validPath(path: string, roots: string[]) {
  const [root, ...parts] = path.split("/");
  return (
    roots.includes(root) &&
    parts.length > 0 &&
    parts.every(
      (part) =>
        part.trim() === part &&
        part.length > 0 &&
        !part.startsWith(".") &&
        !/[\\%\p{Cc}]/u.test(part),
    )
  );
}

function filePath(relative: string, createParents = true) {
  let dir = realpathSync(process.env.WORKSPACE_DIR || "/workspace");
  for (const segment of dirname(relative).split("/")) {
    dir = join(dir, segment);
    if (createParents) mkdirSync(dir, { recursive: true });
    if (!lstatSync(dir).isDirectory()) throw new CliError("unsafe_path");
  }
  return join(dir, basename(relative));
}

function regularFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new CliError("unsafe_path");
  return stat;
}

export function readWorkspace(relative: string) {
  const path = filePath(relative, false);
  if (!regularFile(path)) throw new CliError("missing_workspace_file");
  return readFileSync(path);
}

function writeAtomic(path: string, content: string | Buffer, mode = 0o600) {
  const temp = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, content, { flag: "wx", mode });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function sha256(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function stageAsset(name: string, bytes: Buffer, previousHash: string | undefined) {
  const path = filePath(`.cohub/cobo/${name}`);
  const executable = name === "bin/cobo";
  const stat = regularFile(path);
  if (stat) {
    const current = readFileSync(path);
    if (current.equals(bytes)) {
      if (!executable || (stat.mode & 0o100) !== 0) return;
    } else if (sha256(current) !== previousHash) {
      throw new CliError(`managed_file_conflict:${name}`);
    }
  }
  return () => writeAtomic(path, bytes, executable ? 0o700 : 0o600);
}

export function update(relative: string, edit: (previous: string | undefined) => string | undefined) {
  const path = filePath(relative);
  const fd = openSync(
    `${path}.flock`,
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    // Keep the shared file description open across read/rename. Never unlink the lock inode.
    const lock = spawnSync("flock", ["-x", "-w", "10", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd],
      env: { PATH: process.env.PATH },
    });
    if (lock.status !== 0) throw new CliError(lock.status === 1 ? "lock_timeout" : "flock_failed");
    const previous = regularFile(path) ? readFileSync(path, "utf8") : undefined;
    const next = edit(previous);
    if (next === undefined || previous === next) return { path: relative, changed: false };
    writeAtomic(path, next);
    return { path: relative, changed: true };
  } finally {
    closeSync(fd);
  }
}

export function updateMemory(command: "memory upsert" | "memory forget", input: unknown) {
  const entry =
    command === "memory upsert" ? memory.parse(input) : { ...key.parse(input), text: undefined };
  return update("memory/entries.json", (previous) => {
    const list = previous === undefined ? [] : entries.parse(JSON.parse(previous));
    const index = list.findIndex((item) => item.id === entry.id);
    if (entry.text !== undefined) {
      if (list[index]?.text === entry.text) return;
      list[index < 0 ? list.length : index] = { ...entry, updatedAt: Date.now() };
    } else {
      if (index < 0) return;
      list.splice(index, 1);
    }
    return `${JSON.stringify(list, null, 2)}\n`;
  });
}

export function appendMarkdown(input: unknown) {
  const { path, text: body } = z
    .strictObject({
      path: z.string(),
      text: z.string().refine((value) => value.trim().length > 0),
    })
    .parse(input);
  if (!validPath(path, ["memory", "goals", "deliverables"]) || !path.endsWith(".md")) {
    throw new CliError("unsafe_path");
  }
  return update(path, (previous = "") => {
    const separator = previous && !previous.endsWith("\n") ? "\n" : "";
    return `${previous}${separator}${body}${body.endsWith("\n") ? "" : "\n"}`;
  });
}

export function probe() {
  const record = { ok: true, version: 1, origin: callbackOrigin(), checkedAt: Date.now() };
  return update(".cohub/cobo/probe.json", () => `${JSON.stringify(record)}\n`);
}
