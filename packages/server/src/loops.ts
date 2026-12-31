import type { CreateLoop, HookTriggerSpec, WebhookConfig } from "@cobo/protocol";
import { and, eq } from "drizzle-orm";
import { loops } from "./db";
import { fail } from "./errors";
import {
  createVerifiedCron,
  generateHooks,
  installHooks,
  verifyCron,
  type HookTrigger,
} from "./provision";
import type { Workspace } from "./service";

type Loop = typeof loops.$inferSelect;
type Schedule = Extract<HookTriggerSpec, { kind: "schedule" }>;

function cron(ctx: Workspace, trigger: Schedule) {
  try {
    if (!Bun.cron.parse(trigger.cron, Date.now(), { tz: trigger.timezone }))
      fail("invalid_request");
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
    spec = { id, event: "webhook", secret: ctx.webhookKeys(id).relay };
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

export async function webhookConfig(ctx: Workspace, id: string): Promise<WebhookConfig> {
  const loop = findLoop(ctx, id);
  if (loop.triggerJson.kind !== "webhook" || loop.hookName !== `trigger-${id}`) fail("not_found");
  const { external, relay } = ctx.webhookKeys(id);
  const path = `.cohub/hooks/${loop.hookName}.yml`;
  const expected = generateHooks(ctx.origin, [{ id, event: "webhook", secret: relay }]).get(path);
  // M0 used a sandbox-only random secret. Repair it under the current owner's grant.
  if ((await ctx.space.files.read(path))?.content !== expected)
    await hook(ctx, id, loop.triggerJson);
  return { endpoint: `${ctx.origin}/api/webhooks/triggers/${id}`, secret: external };
}
