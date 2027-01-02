import { CreateLoop, ProductId, UpdateLoop } from "@cobo/protocol";
import { and, eq, or, sql } from "drizzle-orm";
import { z } from "zod";
import { bots, loops } from "../db";
import { delivered, deliveryId, deliverOnce } from "../delivery";
import { fail, parse } from "../errors";
import { expireLoopRuns, matchingLoop, runLoop, runTrigger, settleLoop } from "../loop-runs";
import { createLoop, loopHooks, stopFailedSchedules, updateLoop, webhookConfig } from "../loops";
import { installAgentHooks, loopSettlementPath, type HookTrigger } from "../provision/hooks";
import type { Service, Workspace } from "../service";
import { botForSession } from "../team";
import { acceptWebhook } from "../webhooks";
import type { CliCall } from "./types";

const target = z.strictObject({ id: ProductId });
const identifier = z.string().max(128).regex(/^\S+$/);
const event = {
  eventId: identifier,
  spaceId: identifier,
  hookPath: z.string(),
  occurredAt: z
    .string()
    .refine((value) => Number.isFinite(Date.parse(value)))
    .optional(),
};
const changed = z.strictObject({
  ...event,
  eventType: z.literal("space.fs.changed"),
  paths: z.array(z.string()).min(1),
  kinds: z.array(z.string()).min(1),
  changeCount: z.int().positive(),
});
const webhook = z.strictObject({
  ...event,
  eventType: z.literal("webhook"),
  webhookName: identifier,
  body: z.strictObject({ eventId: ProductId }),
});
const settled = z.strictObject({
  ...event,
  eventType: z.literal("session.turn.finalized"),
  hookPath: z.literal(loopSettlementPath),
  sessionId: ProductId,
  turnId: ProductId,
});

const checkActions = new Set([
  "bot-list",
  "inbox",
  "preferences-get",
  "artifact-list",
  "notification-list",
  "say",
  "notify",
]);

export function authorizeLoopTurn(ctx: Workspace, call: CliCall): void {
  if (!call.prompt.trimStart().startsWith("[cobo-loop:")) return;
  if (call.source !== "turn" || call.sessionId !== ctx.mainSessionId || !call.turnId)
    fail("forbidden");
  const loop = matchingLoop(ctx, call.turnId, call.prompt);
  if (
    !loop?.enabled ||
    (loop.runJson?.turnId === call.turnId && loop.runJson.status !== "submitted")
  )
    fail("forbidden");
  if (call.action === "memory" && call.payload.action === "list") return;
  if (!checkActions.has(call.action)) fail("forbidden");
}

export async function setupAutomation(
  ctx: Workspace,
  prepare?: (hooks?: HookTrigger[]) => Promise<void>,
): Promise<void> {
  if (ctx.feed.integration !== "agent") fail("forbidden");
  expireLoopRuns(ctx);
  await stopFailedSchedules(ctx);
  const hooks = loopHooks(ctx);
  if (prepare) await prepare(hooks);
  else if (hooks) await installAgentHooks(ctx.space, ctx.origin, hooks, ctx.signal);
}

export async function agentWebhook(service: Service, req: Request, id: string): Promise<void> {
  if (service.auth.integration !== "agent") fail("forbidden");
  await acceptWebhook(service, req, parse(ProductId, id));
}

async function finalize(ctx: Workspace, call: CliCall) {
  const { sessionId, turnId } = parse(settled, call.payload);
  if ((call.sessionId && call.sessionId !== sessionId) || (call.turnId && call.turnId !== turnId))
    fail("forbidden");
  const { userId, db, space } = ctx;
  // This hook also fires for worker and memory sessions. Never import their turns.
  const owner = db
    .select({ slug: bots.slug })
    .from(bots)
    .innerJoin(loops, and(eq(loops.userId, bots.userId), eq(loops.botId, bots.slug)))
    .where(
      and(
        eq(bots.userId, userId),
        eq(bots.mainSessionId, sessionId),
        or(
          sql`json_extract(${loops.runJson}, '$.turnId') = ${turnId}`,
          sql`json_extract(${loops.runJson}, '$.pausePending') = 1`,
          and(eq(loops.enabled, true), sql`${loops.cohubCronJobId} IS NOT NULL`),
        ),
      ),
    )
    .get();
  if (!owner) return;
  const bot = botForSession(ctx, sessionId);
  await stopFailedSchedules(bot);
  const key = [bot.botId, turnId];
  if (delivered(db, userId, space.id, [`loop-final:${deliveryId("loop-final", key)}`])) return;
  const turn = await space.settled(sessionId, turnId, { native: true });
  if (!turn) return;
  const commit = settleLoop(bot, turnId, turn);
  if (!commit) return;
  await deliverOnce(
    bot,
    "loop-final",
    deliveryId("loop-final", [bot.botId, call.deliveryKey]),
    key,
    async () => commit,
  );
  if (turn.failed) await stopFailedSchedules(ctx);
}

async function hook(ctx: Workspace, call: CliCall) {
  const { action, payload, deliveryKey } = call;
  if (payload.spaceId !== ctx.space.id || deliveryKey !== payload.eventId) fail("forbidden");
  if (action === "hook-settled") return finalize(ctx, call);
  if (call.sessionId || call.turnId) fail("forbidden");
  if (action === "hook-fs") return runTrigger(ctx, parse(changed, payload), deliveryKey);
  if (action === "hook-webhook") {
    const data = parse(webhook, payload);
    return runTrigger(ctx, { ...data, eventId: data.body.eventId }, deliveryKey);
  }
  fail("forbidden");
}

export async function automationCommand(ctx: Workspace, call: CliCall): Promise<object> {
  if (ctx.feed.integration !== "agent") fail("forbidden");
  if (call.source === "hook") {
    await hook(ctx, call);
    return {};
  }
  const { payload, action, turnId, sessionId, deliveryKey } = call;
  if (call.source !== "turn" || !turnId || sessionId !== ctx.mainSessionId) fail("forbidden");
  const owner = botForSession(ctx, sessionId);
  if (owner.botId !== ctx.botId || owner.mainSessionId !== sessionId) fail("forbidden");
  authorizeLoopTurn(ctx, call);
  switch (action) {
    case "loop-list":
      parse(z.strictObject({}), payload);
      return { loops: ctx.feed.snapshot().loops.filter((loop) => loop.botId === ctx.botId) };
    case "loop-create":
      return { id: await createLoop(ctx, parse(CreateLoop, payload)) };
    case "loop-update": {
      const { id, enabled } = parse(UpdateLoop.extend(target.shape), payload);
      await updateLoop(ctx, id, enabled);
      return { id, enabled };
    }
    case "loop-run": {
      const { id } = parse(target, payload);
      const key = deliveryId(action, [ctx.userId, ctx.botId, turnId, deliveryKey, id]);
      await runLoop(ctx, id, key);
      return { id };
    }
    case "loop-webhook": {
      const { id } = parse(target, payload);
      const { endpoint } = await webhookConfig(ctx, id);
      return { id, endpoint: new URL(endpoint).pathname, secretAvailableInWorkbench: true };
    }
    default:
      fail("forbidden");
  }
}
