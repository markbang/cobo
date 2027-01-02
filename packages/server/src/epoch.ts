import { and, eq, inArray, sql } from "drizzle-orm";
import { refreshAgentMemory } from "./agent-memory";
import { setupAutomation } from "./cli/automation";
import { MainSessionFault } from "./cohub/session-fault";
import { messages, workers } from "./db";
import { checkEpochSchedules, prepareEpochLoops } from "./epoch-loops";
import { commitEpoch } from "./epoch-store";
import { fail } from "./errors";
import { rememberHandoffs } from "./handoffs";
import { expireLoopRuns } from "./loop-runs";
import { stopFailedSchedules } from "./loops";
import { generateHooks, installAgentHooks, type HookTrigger } from "./provision/hooks";
import type { Workspace } from "./service";
import { forBot, syncRole } from "./team";

function checkOwner(ctx: Workspace) {
  ctx.signal.throwIfAborted();
  if (
    ctx.feed.integration !== "agent" ||
    ctx.feed.db !== ctx.db ||
    ctx.feed.userId !== ctx.userId ||
    !ctx.modSpaceId ||
    !ctx.space.prepareAgent
  )
    fail("forbidden");
  const bot = forBot(ctx, ctx.botId);
  if (
    bot.mainSessionId !== ctx.mainSessionId ||
    !bot.memorySessionId ||
    bot.memorySessionId !== ctx.memorySessionId
  )
    fail("forbidden");
  return ctx.modSpaceId;
}

function busy(ctx: Workspace, allowFollowup: boolean) {
  const state = ctx.feed.snapshot();
  const active = state.thread.filter((item) => item.status === "streaming");
  if (!allowFollowup && active.some((item) => item.botId === ctx.botId)) fail("conflict");
  return (
    !!active.length ||
    state.handoffs?.some(({ status }) => status === "running") ||
    state.loops.some(
      ({ lastRun }) => lastRun?.status === "received" || lastRun?.status === "submitted",
    ) ||
    !!ctx.db
      .select({ id: workers.id })
      .from(workers)
      .where(
        and(
          eq(workers.userId, ctx.userId),
          eq(workers.cohubSpaceId, ctx.space.id),
          inArray(workers.status, ["running", "reported"]),
        ),
      )
      .get()
  );
}

async function prepareWorkspace(ctx: Workspace, active: boolean) {
  const refresh = (triggers?: HookTrigger[]) => {
    const hooks = triggers ? generateHooks(ctx.origin, triggers, true) : new Map<string, string>();
    const role = `bots/${ctx.botId}/ROLE.md`;
    return refreshAgentMemory(ctx, {
      paths: [role, ...hooks.keys()],
      async verify(files) {
        const changed = hooks
          .entries()
          .some(([path, content]) => files.get(path)?.content !== content);
        if (!changed || !triggers) return syncRole(ctx, files.get(role));
        await installAgentHooks(ctx.space, ctx.origin, triggers, ctx.signal);
        await syncRole(ctx);
        return { repaired: true };
      },
    });
  };
  if (active) {
    expireLoopRuns(ctx);
    await stopFailedSchedules(ctx);
    await refresh();
  } else await setupAutomation(ctx, refresh);
}

export async function prepareMain(ctx: Workspace, allowFollowup: boolean): Promise<Workspace> {
  if (ctx.feed.integration !== "agent") return ctx;
  const mod = checkOwner(ctx);
  const active = busy(ctx, allowFollowup);
  try {
    await ctx.space.prepareAgent!(ctx.mainSessionId, mod, active, allowFollowup || undefined);
  } catch (error) {
    if (!(error instanceof MainSessionFault)) throw error;
    return rotateMain(ctx, error);
  }
  await prepareWorkspace(ctx, active);
  return ctx;
}

// A preflight fault has no user row; a failed submission must name its exact row.
type Recovery = MainSessionFault | string;

function checkRotation(ctx: Workspace, recovery?: Recovery) {
  const mod = checkOwner(ctx);
  if (recovery === undefined && ctx.feed.resetBlocked().has(ctx.botId)) fail("conflict");
  const active = ctx.db
    .select({ id: messages.id, session: messages.cohubSessionId, item: messages.itemJson })
    .from(messages)
    .where(
      and(
        eq(messages.userId, ctx.userId),
        eq(messages.botId, ctx.botId),
        sql`json_extract(${messages.itemJson}, '$.status') = 'streaming'`,
      ),
    )
    .all();
  if (typeof recovery !== "string") {
    if (active.length) fail("conflict");
  } else if (
    active.length !== 1 ||
    active[0].id !== recovery ||
    active[0].item.role !== "user" ||
    active[0].session !== ctx.mainSessionId
  ) {
    fail("conflict");
  }
  return mod;
}

// Caller holds the per-user lock. Never prepare the old target: it may no longer exist.
export async function rotateMain(ctx: Workspace, recovery?: Recovery): Promise<Workspace> {
  const mod = checkRotation(ctx, recovery);
  if (!ctx.space.createMain) fail("forbidden");
  if (recovery === undefined) await checkEpochSchedules(ctx);
  const active = busy(ctx, true);
  const nextId = await ctx.space.createMain();
  await ctx.space.prepareAgent!(nextId, mod, active);
  await prepareWorkspace(ctx, active);
  const loops = await prepareEpochLoops(ctx, nextId);
  try {
    if (recovery === undefined) await checkEpochSchedules(ctx);
    ctx.db.transaction(() => {
      checkRotation(ctx, recovery);
      rememberHandoffs(ctx);
      loops.commit();
      commitEpoch(ctx, nextId);
    });
  } catch (error) {
    await loops.rollback();
    throw error;
  }
  await loops.finish();
  return forBot(ctx, ctx.botId);
}
