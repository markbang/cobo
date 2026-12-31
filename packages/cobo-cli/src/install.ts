import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { callbackOrigin, CliError } from "./config.ts";
import { probe, sha256, stageAsset, update } from "./workspace.ts";

export const documents = [
  "AGENTS.md",
  ".agents/skills/cobo-memory/SKILL.md",
  ".agents/skills/cobo-delivery/SKILL.md",
  ".agents/skills/cobo-team/SKILL.md",
];
const assets = ["package.json", "lib/cobo.mjs", "bin/cobo", ...documents];
const manifest = z.strictObject({
  version: z.literal(1),
  hashes: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)),
});

export function setup() {
  callbackOrigin();
  if (!existsSync(new URL("../.cohub/setup.sh", import.meta.url))) {
    throw new CliError("setup_requires_mod");
  }
  update(".cohub/cobo/install.json", (previous) => {
    const installed = previous === undefined ? {} : manifest.parse(JSON.parse(previous)).hashes;
    const hashes: Record<string, string> = {};
    // Preflight the entire release under one lock before replacing any managed file.
    const writes = assets.map((name) => {
      const bytes = readFileSync(new URL(`../${name}`, import.meta.url));
      hashes[name] = sha256(bytes);
      return stageAsset(name, bytes, installed[name]);
    });
    for (const write of writes) write?.();
    return `${JSON.stringify({ version: 1, hashes })}\n`;
  });
  return probe();
}
