import { z } from "zod";
import { productId, request, turnId } from "./agent.ts";
import { challengePath, hookEvent, recordHookProbe } from "./hooks.ts";
import { verifyDeliverable } from "./workspace.ts";

const id = z.string().trim().min(1).max(128);
const title = z.string().trim().min(1).max(256);
const decision = z.strictObject({
  title,
  options: z
    .array(z.strictObject({ id: productId, label: title }))
    .min(1)
    .max(12)
    .refine((options) => new Set(options.map((option) => option.id)).size === options.length),
  blockId: productId,
});
const notification = z.strictObject({
  eventId: id,
  title,
  delivery: z.enum(["banner", "silent"]),
  collapseKey: id.optional(),
});
const artifact = z.strictObject({
  path: z.string(),
  mime: z
    .string()
    .max(256)
    .regex(/^[\w.+-]+\/[\w.+-]+$/),
});
const receipt = z.object({ ok: z.literal(true).optional(), error: z.never().optional() });

function post(
  route: "decision" | "notification" | "turn-settled" | "fs-sync" | "webhook",
  payload: object,
  ...identity: unknown[]
) {
  return request(route, payload, receipt, ...identity);
}

export async function callback(command: "decision" | "notification" | "artifact", input: unknown) {
  switch (command) {
    case "decision": {
      const payload = decision.parse(input);
      return post(command, payload, turnId(), payload.blockId);
    }
    case "notification": {
      const payload = notification.parse(input);
      return post(command, payload, payload.eventId);
    }
    case "artifact": {
      const payload = artifact.parse(input);
      await verifyDeliverable(payload.path);
      const response = receipt
        .extend({ artifactId: productId.optional() })
        .refine((reply) => !payload.path.startsWith("bots/") || (reply.ok && reply.artifactId));
      return request(command, payload, response, turnId(), payload.path, payload.mime);
    }
  }
}

export async function sendHook(kind: "turn-settled" | "fs-sync" | "webhook") {
  const event = hookEvent(kind);
  if ("paths" in event && event.paths.includes(challengePath)) {
    const paths = event.paths.filter((path) => path !== challengePath);
    if (!paths.length) return recordHookProbe(event);
    const changeCount = Math.max(1, event.changeCount - (event.paths.length - paths.length));
    let delivery;
    try {
      recordHookProbe(event);
    } finally {
      // A broken challenge must not swallow unrelated changes in this batch.
      delivery = await post(kind, { ...event, paths, changeCount }, event.hookPath, event.eventId);
    }
    return delivery;
  }
  if ("webhookName" in event) {
    const { body } = event;
    const external =
      body && typeof body === "object" && "eventId" in body ? body.eventId : undefined;
    if (typeof external === "string" && external.trim()) {
      return post(kind, event, event.webhookName, "sender", external);
    }
  }
  return post(kind, event, event.hookPath, event.eventId);
}
