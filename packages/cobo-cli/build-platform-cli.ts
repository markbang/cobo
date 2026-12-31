import { chmodSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const [root, mode, ...extra] = process.argv.slice(2);
if ((mode && mode !== "--compile") || extra.length || root?.startsWith("-")) {
  throw new Error("Usage: bun build-platform-cli.ts [staging-root [--compile]]");
}
const outdir = resolve(root ?? join(import.meta.dir, "dist/platform-mod"), "tools");
const outfile = join(outdir, "cobo");
mkdirSync(outdir, { recursive: true });
await Bun.build({
  entrypoints: [join(import.meta.dir, "src/platform-cli.ts")],
  ...(mode === "--compile"
    ? { compile: { outfile, autoloadDotenv: false, autoloadBunfig: false } }
    : { outdir, naming: "cobo", target: "node" }),
  minify: true,
  throw: true,
});
chmodSync(outfile, 0o755);
