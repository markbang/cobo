#!/bin/sh
set -eu
exec node --input-type=module - "$0" <<'JS'
import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync, closeSync, fchmodSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const script = resolve(process.argv[2]);
const root = script.endsWith("/.cohub/setup.sh") ? resolve(dirname(script), "..") : "/mods/cobo";
const cli = join(root, "tools/cli.ts");
accessSync(cli);
const workspace = root === "/mods/cobo" ? "/workspace" : process.cwd();
if (root !== "/mods/cobo" && workspace === "/workspace")
  throw new Error("Run local Cobo setup in a temporary workspace");

function conflict(path) {
  throw new Error(`Move the existing ${path} before installing Cobo; it may contain custom instructions or be linked`);
}

function checkDirectory(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) conflict(path);
}

function current(path) {
  checkDirectory(dirname(path));
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1) conflict(path);
  return { bytes: readFileSync(path), mode: stat.mode };
}

function managed(bytes) {
  const start = bytes.indexOf(10) + 1;
  if (!start) return false;
  const hash = createHash("sha256").update(bytes.subarray(start)).digest("hex");
  return bytes.subarray(0, start).equals(Buffer.from(`<!-- Managed by Cobo: system-v1 sha256=${hash} -->\n`));
}

function replace(path, previous, bytes, mode) {
  const temp = `${path}.${randomUUID()}`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      if (mode !== 0o600) fchmodSync(fd, mode);
    } finally {
      closeSync(fd);
    }
    const latest = current(path);
    if (latest?.bytes.equals(bytes) && (latest.mode & mode) === mode) return;
    if (previous ? !latest?.bytes.equals(previous.bytes) : latest) conflict(path);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

const source = join(root, ".agents/SYSTEM.md");
const system = current(source)?.bytes;
if (!system || !managed(system) || !isUtf8(system) || system.includes(13) || system.at(-1) !== 10)
  throw new Error(`Missing or invalid managed Cobo instructions: ${source}`);
const destination = join(workspace, ".agents/SYSTEM.md");
const existing = current(destination);
if (existing && !managed(existing.bytes)) conflict(destination);

const bin = join(homedir(), ".local/bin");
const target = join(bin, "cobo");
const wrapper = Buffer.from(`#!/bin/sh
# Managed by Cobo
exec node '${cli.replaceAll("'", "'\\''")}' "$@"
`);
checkDirectory(dirname(bin));
const previous = current(target);
if (previous && !previous.bytes.toString().startsWith("#!/bin/sh\n# Managed by Cobo\n")) conflict(target);

if (!existing?.bytes.equals(system)) {
  mkdirSync(dirname(destination), { recursive: true });
  replace(destination, existing, system, 0o600);
}
if (!previous?.bytes.equals(wrapper) || !(previous.mode & 0o100)) {
  mkdirSync(bin, { recursive: true });
  replace(target, previous, wrapper, 0o755);
}

const guide = `# Shared team conventions

Use the user's project names consistently across handoffs.
Reserve this file for team conventions and the user's global preferences.
Keep individual profiles, project state and credentials out of this file.
Edit this file only on request, never automatically after a turn.
`;
try {
  writeFileSync(join(workspace, "AGENTS.md"), guide, { flag: "wx", mode: 0o600 });
} catch (error) {
  if (error.code !== "EEXIST") throw error;
}
JS
