import { WorkCard, workLabel, workPath, workSlug } from "@cobo/protocol";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { normalizedContent, type outputFilter } from "../cohub/output";
import { messages, workers } from "../db";
import { readWork } from "../db/message";
import { fail, parse } from "../errors";
import { internalTurn } from "../handoffs";
import type { Workspace } from "../service";
import { botForSession } from "../team";
import { addMessage, isAcceptingPrompt } from "../thread";
import { publicContent } from "./content";
import type { CliCall } from "./types";

const label = z.string().min(1).max(8192);
const work = z.strictObject({
  slug: workSlug,
  targetType: z.enum(["file", "directory", "port"]),
  targetRef: z.string().min(1).max(1024),
  title: label,
  subtitle: label.optional(),
  visibility: z.enum(["public", "space"]).optional(),
  hideHeader: z.boolean().optional(),
});

type Clean = ReturnType<typeof outputFilter>;
type Source = { task: string; outputDir: string };

// The grant proves a live main turn. Bind it to a Cobo request or its assigned continuation.
function checkOrigin(ctx: Workspace, { turnId, prompt }: CliCall, { task, outputDir }: Source) {
  const { db, userId, botId, mainSessionId } = ctx;
  const owner = botForSession(ctx, mainSessionId);
  if (owner.botId !== botId || owner.mainSessionId !== mainSessionId) fail("forbidden");
  const assignment = internalTurn(ctx, turnId);
  if (assignment) {
    const target = assignment.targetTurnId === turnId;
    if (
      assignment.status !== "running" ||
      !outputDir.endsWith(`/${assignment.id}`) ||
      (target
        ? assignment.toBotId !== botId || assignment.report || !task.startsWith("[cobo-handoff]")
        : assignment.fromBotId !== botId || !task.startsWith("[cobo-report]"))
    )
      fail("forbidden");
    return;
  }
  if (task.startsWith("[cobo-worker-report]")) {
    const worker = db
      .select({ id: workers.id })
      .from(workers)
      .where(
        and(
          eq(workers.userId, userId),
          eq(workers.botId, botId),
          eq(workers.cohubSpaceId, ctx.space.id),
          eq(workers.ownerSessionId, mainSessionId),
          eq(workers.wakeTurnId, turnId),
          eq(workers.status, "reported"),
        ),
      )
      .get();
    if (!worker || !outputDir.endsWith(`/${worker.id}`)) fail("forbidden");
    return;
  }
  if (isAcceptingPrompt(ctx, prompt)) return;
  const items = db
    .select({ item: messages.itemJson })
    .from(messages)
    .where(
      and(
        eq(messages.userId, userId),
        eq(messages.botId, botId),
        eq(messages.cohubSessionId, mainSessionId),
        eq(messages.cohubTurnId, turnId),
      ),
    )
    .all();
  if (!items.some(({ item }) => item.role === "user" && item.status !== "failed"))
    fail("forbidden");
}

function ownsWork({ db, userId, botId }: Workspace, workId: string) {
  const candidates = db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.userId, userId),
        eq(messages.botId, botId),
        sql`json_extract(${messages.workJson}, '$.component.workId') = ${workId}`,
        sql`json_valid(${messages.itemJson})`,
      ),
    )
    .all();
  return candidates.some((row) => readWork(row)?.spec.component.workId === workId);
}

function checkedLabel(text: string, limit: number, clean: Clean) {
  const value = workLabel(text, limit);
  if (
    !publicContent(text, clean) ||
    /\/\/|https?:/i.test(normalizedContent(text)) ||
    !normalizedContent(value).trim() ||
    !publicContent(value, clean)
  )
    fail("invalid_request");
  return value;
}

function validPath(path: string, outputDir: string, clean: Clean) {
  if (!path.startsWith(`${outputDir}/`)) return false;
  const relative = path.slice(outputDir.length + 1);
  return (
    publicContent(relative, clean) &&
    relative
      .split("/")
      .every(
        (part) =>
          Buffer.byteLength(part) <= 255 &&
          /^[\p{L}\p{N}\p{M}_()+. -]+$/u.test(part) &&
          !/^[. ]|[. ]$|\.\./.test(part.normalize("NFKC")),
      )
  );
}

export async function deliverWork(ctx: Workspace, call: CliCall, prompt: Source, clean: Clean) {
  checkOrigin(ctx, call, prompt);
  const input = parse(work, call.payload);
  const { targetType, targetRef, title, subtitle } = input;
  const validTarget =
    targetType === "port"
      ? targetRef === "3000" || targetRef === "5173"
      : validPath(targetRef, prompt.outputDir, clean);
  if (!validTarget || !publicContent(input.slug, clean)) fail("invalid_request");
  input.title = checkedLabel(title, 120, clean);
  if (subtitle !== undefined) input.subtitle = checkedLabel(subtitle, 240, clean);
  if (!ctx.space.publishWork) fail("unavailable");
  const result = WorkCard.safeParse(await ctx.space.publishWork(input, (id) => ownsWork(ctx, id)));
  if (!result.success) fail("unavailable");
  const component = result.data;
  if (
    clean(component.workId, "product-id") !== component.workId ||
    component.title !== input.title ||
    component.subtitle !== input.subtitle ||
    (input.visibility !== undefined && component.visibility !== input.visibility)
  )
    fail("unavailable");
  const blockId = crypto.randomUUID();
  const path = workPath(component.workId);
  const fallback = `[${component.title.replace(/[\\[\]`*_<>&]/g, "\\$&")}](${path})`;
  const spec = {
    version: 1,
    fallback: fallback.length <= 8192 ? fallback : path,
    component,
  } as const;
  const message = addMessage(
    ctx,
    "assistant",
    [{ type: "interaction", blockId, spec }],
    call.turnId,
  );
  return { messageId: message.id, blockId, workId: component.workId };
}
