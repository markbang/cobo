import { createHash } from "node:crypto";
import { z } from "zod";
import { callbackOrigin, CliError } from "./config.ts";
import { challengePath, hookEvent, recordHookProbe } from "./hooks.ts";
import { validPath } from "./workspace.ts";

const id = z.string().trim().min(1).max(128);
const productId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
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
  path: z.string().refine((path) => validPath(path, ["deliverables"])),
  mime: z.string().regex(/^[\w.+-]+\/[\w.+-]+$/),
});

type Route = "decision" | "notification" | "artifact" | "turn-settled" | "fs-sync" | "webhook";

async function post(route: Route, payload: object, ...identity: unknown[]) {
  const origin = callbackOrigin();
  const token = process.env.COHUB_EXECUTION_TOKEN;
  if (!token) throw new CliError("missing_execution_token");
  const deliveryKey = createHash("sha256")
    .update(JSON.stringify([route, ...identity]))
    .digest("hex");
  const response = await fetch(`${origin}/api/internal/agent/${route}`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(route === "artifact" ? 90_000 : 10_000),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ deliveryKey, payload }),
  }).catch(() => {
    throw new CliError("callback_failed");
  });
  if (!response.ok) throw new CliError(`callback_http_${response.status}`);
  const result = await response.json().catch(() => null);
  if (
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    "error" in result ||
    ("ok" in result && result.ok !== true)
  ) {
    throw new CliError("invalid_callback_response");
  }
  return { deliveryKey };
}

export function callback(command: "decision" | "notification" | "artifact", input: unknown) {
  switch (command) {
    case "decision": {
      const payload = decision.parse(input);
      if (!process.env.COHUB_TURN_ID) throw new CliError("missing_turn_id");
      return post(command, payload, process.env.COHUB_TURN_ID, payload.blockId);
    }
    case "notification": {
      const payload = notification.parse(input);
      return post(command, payload, payload.eventId);
    }
    case "artifact": {
      const payload = artifact.parse(input);
      return post(command, payload, process.env.COHUB_TURN_ID, payload.path, payload.mime);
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
