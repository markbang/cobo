import { randomBytes } from "node:crypto";
import type { CreateLoop, HookTriggerSpec } from "@cobo/protocol";
import { and, eq } from "drizzle-orm";
import { parse as parseYaml } from "yaml";
import { loops } from "./db";
import { fail } from "./errors";
import { notify } from "./feed";
import { createVerifiedCron, installHooks, verifyCron, type HookTrigger } from "./provision";
import type { Workspace } from "./service";

type Loop = typeof loops.$inferSelect;
type Schedule = Extract<HookTriggerSpec, { kind: "schedule" }>;

function cron(ctx: Workspace, trigger: Schedule) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: trigger.timezone });
  } catch {
    fail("invalid_request");
  }
  const fields = trigger.cron.split(/\s+/);
  const limits = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7],
  ];
  if (fields.length !== 5) fail("invalid_request");
  for (const [i, field] of fields.entries()) {
    const [min, max] = limits[i];
    for (const part of field.split(",")) {
      const match = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/([1-9]\d*))?$/.exec(part);
      if (
        !match ||
        +match[1] < min ||
        +match[1] > max ||
        +match[2] < +match[1] ||
        +match[2] > max ||
        +match[3] > max + 1
      )
        fail("invalid_request");
    }
  }
  return { sessionId: ctx.mainSessionId, cronExpression: trigger.cron, timezone: trigger.timezone };
}

async function hook(ctx: Workspace, id: string, trigger: Exclude<HookTriggerSpec, Schedule>) {
  let spec: HookTrigger;
  if (trigger.kind === "webhook") {
    const existing = await ctx.space.files.read(`.cohub/hooks/trigger-${id}.yml`);
    const previous = existing && parseYaml(existing.content)?.on?.secret;
    const secret =
      typeof previous === "string" && previous.length >= 32
        ? previous
        : randomBytes(32).toString("hex");
    spec = { id, event: "webhook", secret };
  } else spec = { id, event: "space.fs.changed", paths: [`${trigger.source}/**`] };
  await installHooks(ctx.space, ctx.origin, [spec]);
}

export function loopPrompt({ id, title }: Pick<Loop, "id" | "title">) {
  return `[cobo-loop:${id}]\n${title}\nReturn a concise update in the user's language. Do not repeat the internal routing marker.`;
}

export async function createLoop(ctx: Workspace, { title, trigger }: CreateLoop) {
  const { space, db, userId } = ctx;
  const id = crypto.randomUUID();
  let jobId: string | undefined;
  const schedule = trigger.kind === "schedule" ? trigger : undefined;
  try {
    if (trigger.kind === "schedule") {
      await createVerifiedCron(
        space,
        { ...cron(ctx, trigger), text: loopPrompt({ id, title }) },
        (saved) => {
          jobId = saved;
        },
      );
    } else await hook(ctx, id, trigger);
    db.insert(loops)
      .values({
        userId,
        id,
        title,
        triggerJson: trigger,
        scheduleCron: schedule?.cron,
        timezone: schedule?.timezone,
        cohubCronJobId: jobId,
        hookName: schedule ? null : `trigger-${id}`,
      })
      .run();
  } catch (error) {
    if (jobId) await space.deleteCronJob(jobId);
    throw error;
  }
}

export function findLoop({ db, userId }: Workspace, id: string) {
  const loop = db
    .select()
    .from(loops)
    .where(and(eq(loops.userId, userId), eq(loops.id, id)))
    .get();
  if (!loop) fail("not_found");
  return loop;
}

export async function updateLoop(ctx: Workspace, id: string, enabled: boolean) {
  const { triggerJson: trigger, cohubCronJobId: jobId, enabled: before } = findLoop(ctx, id);
  if (trigger.kind === "schedule") {
    if (!jobId) fail("conflict");
    const spec = cron(ctx, trigger);
    await verifyCron(ctx.space, jobId, spec, before);
    if (enabled !== before) {
      await ctx.space.toggleCronJob(jobId, enabled);
      try {
        await verifyCron(ctx.space, jobId, spec, enabled);
      } catch (error) {
        await ctx.space.toggleCronJob(jobId, before);
        throw error;
      }
    }
  } else if (enabled) await hook(ctx, id, trigger);
  ctx.db.update(loops).set({ enabled, updatedAt: Date.now() }).where(eq(loops.id, id)).run();
}

export function triggered(ctx: Workspace, loop: Loop, eventId: string) {
  const { db, userId } = ctx;
  const now = Date.now();
  db.update(loops).set({ lastTriggeredAt: now, updatedAt: now }).where(eq(loops.id, loop.id)).run();
  notify(db, {
    userId,
    eventId: `loop:${loop.id}:${eventId}`,
    title: loop.title,
    collapseKey: `loop:${loop.id}`,
    delivery: "silent",
  });
}
