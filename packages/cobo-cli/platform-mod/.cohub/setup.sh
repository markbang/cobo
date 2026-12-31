#!/bin/sh
set -eu
exec node --input-type=module - "$0" <<'JS'
import { randomUUID } from "node:crypto";
import { accessSync, chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const script = resolve(process.argv[2]);
const root = script.endsWith("/.cohub/setup.sh") ? resolve(dirname(script), "..") : "/mods/cobo";
const cli = join(root, "tools/cli.ts");
accessSync(cli);
const bin = join(homedir(), ".local/bin");
const target = join(bin, "cobo");
const wrapper = `#!/bin/sh
# Managed by Cobo
exec node '${cli.replaceAll("'", "'\\''")}' "$@"
`;
mkdirSync(bin, { recursive: true });
const previous = lstatSync(target, { throwIfNoEntry: false });
if (previous) {
  const installed = previous.isFile() ? readFileSync(target, "utf8") : "";
  if (!installed.startsWith("#!/bin/sh\n# Managed by Cobo\n"))
    throw new Error(`Move the existing ${target} before installing Cobo`);
  if (installed === wrapper && (previous.mode & 0o100)) process.exit(0);
}
const temp = `${target}.${randomUUID()}`;
writeFileSync(temp, wrapper, { flag: "wx", mode: 0o700 });
try {
  chmodSync(temp, 0o755);
  renameSync(temp, target);
} finally {
  rmSync(temp, { force: true });
}
JS
