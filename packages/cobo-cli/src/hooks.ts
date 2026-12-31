import { z } from "zod";
import { CliError } from "./config.ts";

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
