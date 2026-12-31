import { createHash } from "node:crypto";
import { z } from "zod";
import { callbackOrigin, CliError } from "./config.ts";

export const botId = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,30}[a-z0-9]$/)
  .refine((slug) => !["constructor", "prototype", "system"].includes(slug));
export const productId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const ok = z.strictObject({ ok: z.literal(true) });
const scope = ok.extend({ botId });
const roster = scope.extend({
  bots: z.array(
    z.strictObject({
      slug: botId,
      name: z.string().trim().min(1).max(48),
      role: z.string().trim().min(1).max(160),
      antiJobs: z.string().trim().min(1).max(4000),
    }),
  ),
});
const tell = z.strictObject({
  toBotId: botId,
  goal: z.string().trim().min(1).max(500),
  context: z.string().trim().min(1).max(8000).optional(),
});
const report = z.strictObject({
  handoffId: productId,
  report: z.string().trim().min(1).max(2000),
  artifactIds: z
    .array(productId)
    .max(12)
    .refine((ids) => new Set(ids).size === ids.length)
    .optional(),
});

type Route =
  | "decision"
  | "notification"
  | "artifact"
  | "turn-settled"
  | "fs-sync"
  | "webhook"
  | "bot-scope"
  | "bot-list"
  | "bot-tell"
  | "bot-report";

export async function request<T extends object>(
  route: Route,
  payload: object,
  schema: z.ZodType<T>,
  ...identity: unknown[]
) {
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
  const result = schema.safeParse(await response.json().catch(() => null));
  if (!result.success) throw new CliError("invalid_callback_response");
  return { ...result.data, deliveryKey };
}

export function turnId() {
  if (!process.env.COHUB_TURN_ID) throw new CliError("missing_turn_id");
  return process.env.COHUB_TURN_ID;
}

function botList() {
  return request("bot-list", {}, roster, turnId());
}

export function bot(command: "bot list" | "bot tell" | "bot report", input: unknown) {
  switch (command) {
    case "bot list":
      z.strictObject({}).parse(input);
      return botList();
    case "bot tell": {
      const payload = tell.parse(input);
      return request(
        "bot-tell",
        payload,
        ok.extend({ handoffId: productId }),
        turnId(),
        payload.toBotId,
        payload.goal,
      );
    }
    case "bot report": {
      const payload = report.parse(input);
      return request("bot-report", payload, ok, turnId(), payload.handoffId);
    }
  }
}

export async function authorizeWriter(owner: string | undefined, access: "main" | "memory") {
  const binding =
    access === "memory" ? await request("bot-scope", {}, scope, turnId()) : await botList();
  if (owner !== undefined && binding.botId !== owner) throw new CliError("wrong_bot_scope");
}
