import { chmodSync, copyFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { trustedOrigin } from "./src/config";
import { documents } from "./src/install";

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
const scripts = ["bin/cobo", ".cohub/setup.sh"];
for (const file of [...scripts, ...documents]) {
  const destination = join(out, file);
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(join(import.meta.dir, "mod", file), destination);
  if (scripts.includes(file)) chmodSync(destination, 0o755);
}
const pkg = { name: "@cobo/cli", private: true, type: "module", bin: { cobo: "./bin/cobo" } };
writeFileSync(join(out, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
console.log(`Stage ${out} as the root of the cobo Mod Space (origin: ${origin}).`);
