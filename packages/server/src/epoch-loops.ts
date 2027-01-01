import { and, eq, sql } from "drizzle-orm";
import type { CronJob, CronSpec } from "./cohub";
import { loops } from "./db";
import { fail } from "./errors";
import { loopPrompt } from "./loops";
import { verifyCron } from "./provision";
import type { Workspace } from "./service";
import { forBot } from "./team";

type Move = {
  loop: typeof loops.$inferSelect;
  before?: CronJob;
  spec: CronSpec;
  replacement?: string;
};

function matches(job: CronJob, spec: CronSpec) {
  return (
    job.sessionId === spec.sessionId &&
    job.cronExpression === spec.cronExpression &&
    job.timezone === spec.timezone
  );
}

export async function prepareEpochLoops(ctx: Workspace, nextId: string) {
  const { db, userId, botId, mainSessionId, space } = ctx;
  if (ctx.feed.integration !== "agent" || forBot(ctx, botId).mainSessionId !== mainSessionId)
    fail("forbidden");
  if (!nextId || nextId === mainSessionId || nextId === ctx.memorySessionId) fail("conflict");
  const owner = and(eq(loops.userId, userId), eq(loops.botId, botId));
  const schedules = db
    .select()
    .from(loops)
    .where(and(owner, sql`json_extract(${loops.triggerJson}, '$.kind') = 'schedule'`))
    .all();
  const jobs = schedules.length ? await space.listCronJobs() : [];
  if (jobs.some((job) => job.sessionId === nextId)) fail("conflict");
  const moves: Move[] = schedules.map((loop) => {
    const { triggerJson: trigger, scheduleCron, timezone, cohubCronJobId: id } = loop;
    if (
      !id ||
      trigger.kind !== "schedule" ||
      scheduleCron !== trigger.cron ||
      timezone !== trigger.timezone
    )
      fail("conflict");
    const spec = {
      sessionId: nextId,
      cronExpression: scheduleCron,
      timezone,
      native: true,
      text: loopPrompt(loop, true),
    };
    const before = jobs.find((job) => job.id === id);
    // A deleted main can take its job with it. Never take over a surviving job on another session.
    if (
      before &&
      (!matches(before, { ...spec, sessionId: mainSessionId }) || before.enabled !== loop.enabled)
    )
      fail("conflict");
    return { loop, before, spec };
  });
  const known = new Set(jobs.map((job) => job.id));
  const staged: Move[] = [];

  async function rollback() {
    let failed = false;
    for (const { before, replacement, spec } of staged.toReversed()) {
      try {
        // Creation can succeed upstream even when its response is lost. Only the fresh,
        // previously empty target and this exact schedule are eligible for compensation.
        const current = await space.listCronJobs();
        const created = current.filter((job) =>
          replacement ? job.id === replacement : !known.has(job.id) && matches(job, spec),
        );
        if (created.length > 1) fail("conflict");
        const [job] = created;
        if (job) {
          if (!matches(job, spec)) fail("conflict");
          if (job.enabled) {
            await space.toggleCronJob(job.id, false);
            await verifyCron(space, job.id, spec, false);
          }
        }
        if (before?.enabled) {
          const old = { ...spec, sessionId: mainSessionId };
          if (!current.find((row) => row.id === before.id)?.enabled) {
            await verifyCron(space, before.id, old, false);
            await space.toggleCronJob(before.id, true);
          }
          await verifyCron(space, before.id, old);
        }
        if (job) await space.deleteCronJob(job.id);
      } catch {
        failed = true;
      }
    }
    if (failed) fail("unavailable");
  }

  try {
    for (const move of moves) {
      const { loop, before, spec } = move;
      staged.push(move);
      // SDK repeat prompts are born enabled and have no session reassignment patch.
      if (before?.enabled) {
        await space.toggleCronJob(before.id, false);
        await verifyCron(space, before.id, { ...spec, sessionId: mainSessionId }, false);
      }
      const id = await space.createCronJob(spec);
      if (!id || known.has(id)) fail("conflict");
      known.add(id);
      move.replacement = id;
      await verifyCron(space, id, spec);
      if (!loop.enabled) {
        await space.toggleCronJob(id, false);
        await verifyCron(space, id, spec, false);
      }
    }
  } catch (error) {
    await rollback();
    throw error;
  }

  return {
    rollback,
    commit() {
      for (const { loop, replacement } of moves) {
        const saved = db
          .update(loops)
          .set({ cohubCronJobId: replacement })
          .where(
            and(
              owner,
              eq(loops.id, loop.id),
              eq(loops.cohubCronJobId, loop.cohubCronJobId!),
              eq(loops.enabled, loop.enabled),
            ),
          )
          .returning({ id: loops.id })
          .get();
        if (!saved) fail("conflict");
      }
      // Old submissions can no longer deliver. Release their coalescing lock without
      // counting a reset as a failed check or disturbing pending webhook receipts.
      db.update(loops)
        .set({ runJson: sql`json_set(${loops.runJson}, '$.status', 'failed')` })
        .where(and(owner, sql`json_extract(${loops.runJson}, '$.status') = 'submitted'`))
        .run();
    },
    async finish() {
      for (const { before, spec } of moves) {
        if (!before) continue;
        try {
          await verifyCron(space, before.id, { ...spec, sessionId: mainSessionId }, false);
          await space.deleteCronJob(before.id);
        } catch {
          // An already committed rotation stays usable if disabled-job cleanup fails.
          console.warn("cobo.retired_schedule_cleanup_failed");
        }
      }
    },
  };
}
