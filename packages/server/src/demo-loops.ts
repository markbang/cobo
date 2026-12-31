import { eq, isNotNull } from "drizzle-orm";
import { loops, users } from "./db";
import { deliverOnce } from "./delivery";
import { matchingPaths } from "./loop-paths";
import { finishOffline, recordRun, runTrigger } from "./loop-runs";
import { findLoop, loopPrompt } from "./loops";
import { verifyCron } from "./provision";
import type { Service, Workspace } from "./service";
import { forBot } from "./team";

// Only product edits emulate an fs event. Provisioning, probes and loop replies never call this.
export async function filesChanged(ctx: Workspace, paths: string[]) {
  if (!ctx.offline) return;
  const eventId = crypto.randomUUID();
  for (const loop of ctx.db.select().from(loops).where(eq(loops.userId, ctx.userId)).all()) {
    const trigger = loop.triggerJson;
    if (!loop.enabled || trigger.kind !== "change") continue;
    if (!matchingPaths(loop.botId, trigger.source, paths).length) continue;
    try {
      await runTrigger(
        ctx,
        {
          eventId,
          eventType: "space.fs.changed",
          paths,
          hookPath: `.cohub/hooks/${loop.hookName}.yml`,
        },
        eventId,
        true,
      );
    } catch {
      // The file edit has committed. Don't invite a second write when its hook fails.
      recordRun(ctx.db, loop.id, "failed");
      ctx.feed.publish();
    }
  }
}

export async function tickOffline(service: Service, now = Date.now()) {
  if (service.auth.mode !== "dev") return;
  const minute = Math.floor(now / 60_000) * 60_000;
  const scheduled = service.db
    .select({ loop: loops, cohubUserId: users.cohubUserId })
    .from(loops)
    .innerJoin(users, eq(loops.userId, users.id))
    .where(isNotNull(loops.cohubCronJobId))
    .all();
  for (const { loop, cohubUserId } of scheduled) {
    const trigger = loop.triggerJson;
    if (!loop.enabled || trigger.kind !== "schedule" || minute < loop.createdAt) continue;
    const { cron, timezone } = trigger;
    if (Bun.cron.parse(cron, minute - 1, { tz: timezone })?.getTime() !== minute) continue;
    await service.run(
      { userId: loop.userId, cohubUserId, accessToken: "offline" },
      async (workspace) => {
        if (!workspace.offline) return;
        try {
          const ctx = forBot(workspace, loop.botId);
          const current = findLoop(ctx, loop.id);
          if (!current.enabled || !current.cohubCronJobId) return;
          const sessionId = ctx.mainSessionId;
          const tick = `${loop.id}:${minute}`;
          let turnId: string | undefined;
          await verifyCron(ctx.space, current.cohubCronJobId, {
            sessionId,
            cronExpression: cron,
            timezone,
          });
          await deliverOnce(ctx, "offline-clock", tick, tick, async (clientMessageId) => {
            const id = await ctx.space.submit({
              sessionId,
              text: loopPrompt(current),
              clientMessageId,
            });
            turnId = id;
            return () => recordRun(ctx.db, loop.id, "submitted", id);
          });
          if (turnId) await finishOffline(ctx, turnId);
        } catch {
          recordRun(workspace.db, loop.id, "failed");
          workspace.feed.publish();
        }
      },
    );
  }
}
