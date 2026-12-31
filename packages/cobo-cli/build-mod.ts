import { chmodSync, copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { trustedOrigin } from "./src/config";

const origin = trustedOrigin(process.env.COBO_ORIGIN);
const out = resolve(process.argv[2] ?? join(import.meta.dir, "dist/mod"));
mkdirSync(out, { recursive: true });
if (readdirSync(out).length) throw new Error(`Choose an empty staging directory: ${out}`);

await Bun.build({
  entrypoints: [join(import.meta.dir, "src/index.ts")],
  target: "node",
  format: "esm",
  outdir: out,
  naming: "lib/cobo.mjs",
  define: { COBO_MOD_ORIGIN: JSON.stringify(origin) },
  minify: true,
  throw: true,
});
for (const script of ["bin/cobo", ".cohub/setup.sh"]) {
  const destination = join(out, script);
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(join(import.meta.dir, "mod", script), destination);
  chmodSync(destination, 0o755);
}
copyFileSync(join(import.meta.dir, "mod/AGENTS.md"), join(out, "AGENTS.md"));
console.log(`Stage ${out} as the root of the cobo Mod Space (origin: ${origin}).`);
