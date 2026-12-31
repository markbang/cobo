import { BotId } from "@cobo/protocol";
import { stringify } from "yaml";
import { z } from "zod";
import type { AssistantSpace } from "../cohub";
import { fail } from "../errors";
import { updateHook, updateSpaceText } from "../space-fs";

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

export const loopSettlementPath = ".cohub/hooks/cobo-loop-settled.yml";

export function generateHooks(origin: string, triggers: HookTrigger[] = [], agent = false) {
  const base = trustedOrigin(origin);
  const hooks = new Map<string, string>();
  function add(name: string, on: object, command: "turn-settled" | "fs-sync" | "webhook") {
    const path = `.cohub/hooks/${name}.yml`;
    if (hooks.has(path)) throw new Error("Duplicate hook name");
    const operation = { "turn-settled": "settled", "fs-sync": "fs", webhook: "webhook" }[command];
    hooks.set(
      path,
      stringify({
        schema: "cohub.space-hook.v1",
        on,
        run: agent
          ? `bash /mods/cobo/.cohub/setup.sh && cobo hook ${operation}`
          : `COBO_ORIGIN='${base}' /mods/cobo/bin/cobo hook ${command}`,
      }),
    );
  }
  add(
    agent ? "cobo-loop-settled" : "00-turn-settled",
    { event: "session.turn.finalized" },
    "turn-settled",
  );
  if (!agent) add("10-fs-sync", { event: "space.fs.changed", paths }, "fs-sync");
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

export async function installAgentHooks(
  space: AssistantSpace,
  origin: string,
  triggers: HookTrigger[],
  signal: AbortSignal,
  activate = false,
) {
  const written = new Set<string>();
  for (const [path, content] of generateHooks(origin, triggers, true)) {
    const result = await updateSpaceText(space.files, path, (current) => {
      if (!current || current.content === content) return content;
      // Allow relay key rotation, but never take over an unrelated hook at the same path.
      const redact = (yaml: string) => yaml.replace(/^  secret: [a-f0-9]{64}$/m, "  secret:");
      if (redact(content) === content || redact(current.content) !== redact(content))
        fail("conflict");
      return content;
    });
    if (result.status === "conflict") fail("conflict");
    if (result.status === "unchanged") continue;
    if ((await space.files.read(path))?.content !== content) fail("unavailable");
    written.add(path);
  }
  const names = triggers
    .filter((trigger) => trigger.event === "webhook")
    .map(({ id }) => `trigger-${id}`)
    .filter((name) => activate || written.has(`.cohub/hooks/${name}.yml`));
  if (!names.length) return;
  if (!space.waitWebhooks) fail("unavailable");
  await space.waitWebhooks(names, signal).catch(() => fail("unavailable"));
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
