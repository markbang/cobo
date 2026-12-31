import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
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
import { authorizeWriter, botId, productId } from "./agent.ts";
import { callbackOrigin, CliError } from "./config.ts";

const key = z.strictObject({ id: productId, botId: botId.optional() });
const memory = z.strictObject({ id: productId, text: z.string().trim().min(1).max(8192) });
const entries = z
  .array(memory.extend({ updatedAt: z.int().nonnegative() }))
  .refine((items) => new Set(items.map((item) => item.id)).size === items.length);

function validPath(path: string, roots: string[]) {
  const [root, ...parts] = path.split("/");
  return (
    roots.includes(root) &&
    parts.length > 0 &&
    parts.every(
      (part) =>
        part.trim() === part &&
        part.length > 0 &&
        !part.startsWith(".") &&
        !part.endsWith(".flock") &&
        !/[\\%\p{Cc}]/u.test(part),
    )
  );
}

function workspaceRoot() {
  const dir = realpathSync(process.env.WORKSPACE_DIR || "/workspace");
  if (dir.startsWith("/workspace/")) throw new CliError("unsafe_path");
  return dir;
}

function offline() {
  return (
    workspaceRoot() !== "/workspace" &&
    !Object.keys(process.env).some((key) => key.startsWith("COHUB_"))
  );
}

async function authorizePath(path: string, roots: string[]) {
  if (path.startsWith("bots/")) {
    const [, owner, ...parts] = path.split("/");
    if (!botId.safeParse(owner).success || !validPath(parts.join("/"), roots))
      throw new CliError("unsafe_path");
    await authorizeWriter(owner, "main");
  } else {
    if (!validPath(path, roots)) throw new CliError("unsafe_path");
    if (!offline()) await authorizeWriter("cos", "main");
  }
}

function filePath(relative: string, createParents = true) {
  let dir = workspaceRoot();
  for (const segment of dirname(relative).split("/")) {
    dir = join(dir, segment);
    if (createParents) mkdirSync(dir, { recursive: true });
    if (!lstatSync(dir).isDirectory()) throw new CliError("unsafe_path");
  }
  return join(dir, basename(relative));
}

function regularFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new CliError("unsafe_path");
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

export function update(
  relative: string,
  edit: (previous: string | undefined) => string | undefined,
) {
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
    const held = fstatSync(fd);
    const current = regularFile(`${filePath(relative, false)}.flock`);
    if (current?.ino !== held.ino || current.dev !== held.dev) throw new CliError("unsafe_path");
    const previous = regularFile(path) ? readFileSync(path, "utf8") : undefined;
    const next = edit(previous);
    if (next === undefined || previous === next) return { path: relative, changed: false };
    writeAtomic(path, next);
    return { path: relative, changed: true };
  } finally {
    closeSync(fd);
  }
}

export async function updateMemory(command: "memory upsert" | "memory forget", input: unknown) {
  const entry =
    command === "memory upsert"
      ? key.extend({ text: memory.shape.text }).parse(input)
      : { ...key.parse(input), text: undefined };
  if (entry.botId || !offline()) await authorizeWriter(entry.botId, "memory");
  const prefix = entry.botId ? `bots/${entry.botId}/` : "";
  return update(`${prefix}memory/entries.json`, (previous) => {
    const list = previous === undefined ? [] : entries.parse(JSON.parse(previous));
    const index = list.findIndex((item) => item.id === entry.id);
    if (entry.text !== undefined) {
      if (list[index]?.text === entry.text) return;
      list[index < 0 ? list.length : index] = {
        id: entry.id,
        text: entry.text,
        updatedAt: Date.now(),
      };
    } else {
      if (index < 0) return;
      list.splice(index, 1);
    }
    return `${JSON.stringify(list, null, 2)}\n`;
  });
}

const textFile = z.strictObject({
  path: z.string(),
  text: z.string().refine((value) => value.trim().length > 0),
});

export async function writeDeliverable(input: unknown) {
  const { path, text } = textFile.parse(input);
  await authorizePath(path, ["deliverables"]);
  return update(path, (previous) => {
    if (previous !== undefined && previous !== text) throw new CliError("deliverable_exists");
    return text;
  });
}

export async function verifyDeliverable(path: string) {
  await authorizePath(path, ["deliverables"]);
  if (!regularFile(filePath(path, false))) throw new CliError("missing_workspace_file");
}

export async function appendMarkdown(input: unknown) {
  const { path, text: body } = textFile.parse(input);
  if (!path.endsWith(".md")) throw new CliError("unsafe_path");
  await authorizePath(path, ["memory", "goals", "deliverables"]);
  return update(path, (previous = "") => {
    const separator = previous && !previous.endsWith("\n") ? "\n" : "";
    return `${previous}${separator}${body}${body.endsWith("\n") ? "" : "\n"}`;
  });
}

export function probe() {
  const record = { ok: true, version: 1, origin: callbackOrigin(), checkedAt: Date.now() };
  return update(".cohub/cobo/probe.json", () => `${JSON.stringify(record)}\n`);
}
