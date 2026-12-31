import { z } from "zod";
import { callbackOrigin, CliError } from "./config.ts";
import { readWorkspace, sha256, update } from "./workspace.ts";

const eventTypes = {
  "turn-settled": "session.turn.finalized",
  "fs-sync": "space.fs.changed",
  webhook: "webhook",
} as const;

function hookField(field: string) {
  const value = process.env[`COHUB_HOOK_${field}`];
  if (!value) throw new CliError(`missing_hook_${field.toLowerCase()}`);
  return value;
}

function hookList(value: string) {
  if (value.startsWith("[")) return z.array(z.string()).parse(JSON.parse(value));
  return value.split("\n").filter(Boolean);
}

export const challengePath = "goals/cobo-probe.json";
const hookFiles = ["00-turn-settled.yml", "10-fs-sync.yml"];
const challenge = z.strictObject({ version: z.literal(1), nonce: z.uuidv4() });

type FsEvent = Extract<ReturnType<typeof hookEvent>, { paths: string[] }>;

export function recordHookProbe(event: FsEvent) {
  if (event.hookPath !== ".cohub/hooks/10-fs-sync.yml") {
    // A goal trigger can match the same path. It must neither attest nor wake a loop.
    if (/^\.cohub\/hooks\/trigger-[A-Za-z0-9_-]{1,128}\.yml$/.test(event.hookPath ?? "")) return;
    throw new CliError("wrong_probe_hook");
  }
  if (
    !event.eventId.trim() ||
    event.eventId.length > 128 ||
    !event.changeCount ||
    !event.kinds.length
  ) {
    throw new CliError("invalid_probe_event");
  }
  return update(".cohub/cobo/hook-probe.json", () => {
    const { nonce } = challenge.parse(JSON.parse(readWorkspace(challengePath).toString("utf8")));
    const digests = Object.fromEntries(
      hookFiles.map((name) => [name, sha256(readWorkspace(`.cohub/hooks/${name}`))]),
    );
    const record = {
      version: 1,
      nonce,
      eventId: event.eventId,
      hookPath: event.hookPath,
      origin: callbackOrigin(),
      checkedAt: Date.now(),
      digests,
    };
    return `${JSON.stringify(record)}\n`;
  });
}

export function hookEvent(kind: keyof typeof eventTypes) {
  const eventType = hookField("EVENT_TYPE");
  if (eventType !== eventTypes[kind]) throw new CliError("wrong_hook_event");
  const event = {
    eventId: hookField("EVENT_ID"),
    eventType,
    hookPath: process.env.COHUB_HOOK_PATH,
    spaceId: process.env.COHUB_HOOK_SPACE_ID,
    occurredAt: process.env.COHUB_HOOK_OCCURRED_AT,
  };
  switch (kind) {
    case "turn-settled":
      return { ...event, sessionId: hookField("SESSION_ID"), turnId: hookField("TURN_ID") };
    case "fs-sync":
      return {
        ...event,
        paths: hookList(hookField("FS_PATHS")),
        kinds: hookList(hookField("FS_KINDS")),
        changeCount: z.coerce.number().int().nonnegative().parse(hookField("FS_CHANGE_COUNT")),
      };
    case "webhook":
      return {
        ...event,
        webhookName: hookField("WEBHOOK_NAME"),
        body: JSON.parse(hookField("WEBHOOK_BODY")) as unknown,
      };
  }
}
