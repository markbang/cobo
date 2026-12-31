import { and, eq } from "drizzle-orm";
import { readViewer } from "./auth";
import { hookDeliveries, loops, type CoboDatabase } from "./db";
import { deliveryId } from "./delivery";
import { notify } from "./feed";

type Loop = typeof loops.$inferSelect;
type Run = NonNullable<Loop["runJson"]>;
type AgentRun = Run & { failures?: number; pausePending?: boolean };
const limit = 3;

// Keep the counter with the last run, never in the public LoopRun projection.
export function recordAgentRun(db: CoboDatabase, spaceId: string, id: string, input: Run) {
  db.transaction(() => {
    const loop = db.select().from(loops).where(eq(loops.id, id)).get();
    if (!loop) return;
    const { userId, botId, enabled } = loop;
    const previous: AgentRun | null = loop.runJson;
    const sameTurn = !!input.turnId && previous?.turnId === input.turnId;
    if (
      !enabled &&
      previous?.status !== "received" &&
      (!sameTurn || previous?.status !== "submitted")
    )
      return;
    const run: AgentRun = {
      ...input,
      summary: null,
      eventKey: input.eventKey ?? (sameTurn ? previous?.eventKey : undefined),
      failures: previous?.failures ?? 0,
    };
    let paused = false;
    if (enabled && (run.status === "failed" || run.status === "completed")) {
      const key = deliveryId("loop-outcome", [id, run.eventKey ?? run.turnId, run.status]);
      const fresh = db
        .insert(hookDeliveries)
        .values({ userId, cohubSpaceId: spaceId, deliveryKey: `loop-outcome:${key}` })
        .onConflictDoNothing()
        .returning({ key: hookDeliveries.deliveryKey })
        .get();
      if (fresh) {
        run.failures = run.status === "completed" ? 0 : (run.failures ?? 0) + 1;
        paused = run.failures >= limit;
        if (paused) {
          if (loop.triggerJson.kind === "schedule") run.pausePending = true;
          const title = Array.from(loop.title).slice(0, 80).join("");
          const en = readViewer(db, userId).preferences.locale === "en";
          notify(db, {
            userId,
            botId,
            delivery: "banner",
            eventId: `loop-paused:${key}`,
            collapseKey: `loop-paused:${id}`,
            title: en
              ? `Paused “${title}” after ${limit} consecutive failures. Check it before restarting.`
              : `「${title}」连续失败 ${limit} 次，已自动暂停。请检查后重新开启。`,
          });
        }
      }
    }
    const now = Date.now();
    db.update(loops)
      .set({
        runJson: run,
        enabled: enabled && !paused,
        lastTriggeredAt: sameTurn ? loop.lastTriggeredAt : now,
        updatedAt: now,
      })
      .where(and(eq(loops.id, id), eq(loops.userId, userId)))
      .run();
  });
}
