import { and, eq, ne, sql } from "drizzle-orm";
import type { AssistantSpace, CronJob, CronSpec } from "./cohub";
import { loops } from "./db";
import { fail } from "./errors";
import { agentSchedulePrompts, findLoop, loopPrompt } from "./loops";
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

async function discard(space: AssistantSpace, job: CronJob, spec: CronSpec) {
  if (!matches(job, spec)) fail("conflict");
  // A failed DELETE may have committed remotely. Confirm the destination is
  // absent or disabled before restoring its predecessor.
  await space.deleteCronJob(job.id).catch(() => {});
  const leftover = (await space.listCronJobs()).find((item) => item.id === job.id);
  if (!leftover) return true;
  if (!matches(leftover, spec)) fail("conflict");
  if (leftover.enabled) {
    await space.toggleCronJob(job.id, false);
    await verifyCron(space, job.id, spec, false);
  }
  return false;
}

function loopOwner({ userId, botId }: Workspace) {
  return and(eq(loops.userId, userId), eq(loops.botId, botId));
}

function scheduledLoops(ctx: Workspace) {
  return ctx.db
    .select()
    .from(loops)
    .where(and(loopOwner(ctx), sql`json_extract(${loops.triggerJson}, '$.kind') = 'schedule'`))
    .all();
}

export async function checkEpochSchedules(ctx: Workspace) {
  const schedules = scheduledLoops(ctx).filter((loop) => loop.enabled && loop.cohubCronJobId);
  if (!schedules.length) return;
  if (!ctx.space.checkScheduledTurns) fail("unavailable");
  const prompts = new Set(schedules.flatMap(agentSchedulePrompts));
  await ctx.space.checkScheduledTurns(ctx.mainSessionId, prompts);
}

export async function prepareEpochLoops(ctx: Workspace, nextId: string) {
  const { db, userId, botId, mainSessionId, space } = ctx;
  if (ctx.feed.integration !== "agent" || forBot(ctx, botId).mainSessionId !== mainSessionId)
    fail("forbidden");
  if (!nextId || nextId === mainSessionId || nextId === ctx.memorySessionId) fail("conflict");
  const owner = loopOwner(ctx);
  const schedules = scheduledLoops(ctx);
  const jobs = schedules.length ? await space.listCronJobs() : [];
  if (jobs.some((job) => job.sessionId === nextId)) fail("conflict");
  const moves: Move[] = schedules.map((loop) => {
    const { triggerJson: trigger, scheduleCron, timezone, cohubCronJobId: id } = loop;
    if (
      !id ||
      trigger.kind !== "schedule" ||
      scheduleCron !== trigger.cron ||
      timezone !== trigger.timezone ||
      db
        .select({ id: loops.id })
        .from(loops)
        .where(and(eq(loops.userId, userId), eq(loops.cohubCronJobId, id), ne(loops.id, loop.id)))
        .get()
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
    for (const { loop, before, replacement, spec } of staged.toReversed()) {
      try {
        // Creation can succeed upstream even when its response is lost. Only the fresh,
        // previously empty target and this exact schedule are eligible for compensation.
        const current = await space.listCronJobs();
        const created = current.filter((job) =>
          replacement ? job.id === replacement : !known.has(job.id) && matches(job, spec),
        );
        if (created.length > 1) fail("conflict");
        const [job] = created;
        if (job && !(await discard(space, job, spec))) failed = true;
        // A concurrent run observer may have suspended this loop while we staged it.
        if (before?.enabled) {
          const binding = findLoop(ctx, loop.id);
          if (binding.cohubCronJobId !== before.id) fail("conflict");
          if (!binding.enabled) continue;
          const old = { ...spec, sessionId: mainSessionId };
          if (!current.find((row) => row.id === before.id)?.enabled) {
            await verifyCron(space, before.id, old, false);
            await space.toggleCronJob(before.id, true);
          }
          await verifyCron(space, before.id, old);
        }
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
      if (!db.$client.inTransaction) fail("conflict");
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
