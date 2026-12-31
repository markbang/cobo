import { BotId } from "@cobo/protocol";
import { stringify } from "yaml";
import { z } from "zod";
import type { AssistantSpace } from "../cohub";
import { updateHook } from "../space-fs";

const rootPaths = ["memory/**", "goals/**", "deliverables/**"] as const;
const paths = [...rootPaths, ...rootPaths.map((path) => `bots/*/${path}`)];
type TriggerPath = (typeof rootPaths)[number] | `bots/${BotId}/${"memory" | "deliverables"}/**`;

function validTriggerPath(path: string) {
  if (rootPaths.some((root) => root === path)) return true;
  const match = /^bots\/([^/]+)\/(?:memory|deliverables)\/\*\*$/.exec(path);
  return !!match && BotId.safeParse(match[1]).success;
}
const triggerPaths = z.array(z.string().refine(validTriggerPath)).min(1);

export type HookTrigger = { id: string } & (
  | { event: "webhook"; secret: string }
  | { event: "space.fs.changed"; paths: TriggerPath[] }
);

export function trustedOrigin(value: string) {
  const url = URL.parse(value);
  if (
    !url ||
    !/^https?:\/\/[a-z0-9.:[\]-]+$/.test(url.origin) ||
    (value !== url.origin && value !== `${url.origin}/`) ||
    (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  ) {
    throw new Error("Invalid COBO_ORIGIN");
  }
  return url.origin;
}

export function generateHooks(origin: string, triggers: HookTrigger[] = []) {
  const base = trustedOrigin(origin);
  const hooks = new Map<string, string>();
  function add(name: string, on: object, command: "turn-settled" | "fs-sync" | "webhook") {
    const path = `.cohub/hooks/${name}.yml`;
    if (hooks.has(path)) throw new Error("Duplicate hook name");
    hooks.set(
      path,
      stringify({
        schema: "cohub.space-hook.v1",
        on,
        run: `COBO_ORIGIN='${base}' /mods/cobo/bin/cobo hook ${command}`,
      }),
    );
  }
  add("00-turn-settled", { event: "session.turn.finalized" }, "turn-settled");
  add("10-fs-sync", { event: "space.fs.changed", paths }, "fs-sync");
  for (const trigger of triggers) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(trigger.id)) throw new Error("Invalid trigger ID");
    const name = `trigger-${trigger.id}`;
    if (trigger.event === "webhook") {
      if (!trigger.secret.trim()) throw new Error("Webhook secret required");
      add(name, { event: trigger.event, secret: trigger.secret }, "webhook");
    } else {
      if (trigger.event !== "space.fs.changed" || !triggerPaths.safeParse(trigger.paths).success) {
        throw new Error("Invalid trigger paths");
      }
      add(name, { event: trigger.event, paths: trigger.paths }, "fs-sync");
    }
  }
  return hooks;
}

const probeRecord = z.object({
  ok: z.literal(true),
  version: z.literal(1),
  origin: z.string(),
  checkedAt: z.int().positive(),
});

export async function installHooks(
  space: AssistantSpace,
  origin: string,
  triggers: HookTrigger[] = [],
) {
  const hooks = generateHooks(origin, triggers);
  for (const [path, content] of hooks) {
    const written = await updateHook(space.files, path, content);
    if (written.isErr()) throw new Error(`Hook installation failed: ${written.error.kind}`);
    if ((await space.files.read(path))?.content !== content)
      throw new Error("Hook readback failed");
  }
  const path = ".cohub/cobo/probe.json";
  const before = await space.files.read(path);
  await space.probe(hooks);
  const after = await space.files.read(path);
  if (!after || after.content === before?.content)
    throw new Error("Cobo probe record is missing or stale");
  const probe = probeRecord.parse(JSON.parse(after.content));
  if (probe.origin !== trustedOrigin(origin)) throw new Error("Cobo probe origin mismatch");
  return probe;
}
