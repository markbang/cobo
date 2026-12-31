import { ImageCard, type ImageAction } from "@cobo/protocol";
import { and, eq } from "drizzle-orm";
import { registerArtifact } from "./artifacts";
import type { ImageRequest } from "./cohub";
import { outputFilter } from "./cohub/output";
import { imageOrders, messages } from "./db";
import { fail } from "./errors";
import type { Workspace } from "./service";

async function quote(
  ctx: Workspace,
  { model, prompt }: ImageRequest,
  changed = false,
): Promise<ImageCard> {
  const amountUsd = await ctx.space
    .images!.estimate({ model, prompt }, ctx.signal)
    .catch(() => null);
  return ImageCard.parse({
    model,
    prompt,
    amountUsd,
    quoteId: crypto.randomUUID(),
    expiresAt: Date.now() + 5 * 60_000,
    status: amountUsd === null ? "unavailable" : changed ? "changed" : "quoted",
  });
}

export async function proposeImage(
  ctx: Workspace,
  messageId: string,
  turnId: string,
  input: ImageRequest,
) {
  const clean = outputFilter(ctx.db, ctx.userId, turnId);
  if (
    ctx.feed.integration !== "agent" ||
    !ctx.space.images ||
    clean(input.model) !== input.model ||
    clean(input.prompt) !== input.prompt
  )
    return;
  const card = await quote(ctx, input);
  return () =>
    ctx.db
      .insert(imageOrders)
      .values({ messageId, cohubSpaceId: ctx.space.id, cohubTurnId: turnId, card })
      .run();
}

export async function actOnImage(ctx: Workspace, action: ImageAction) {
  const { db, space, feed } = ctx;
  const images = space.images;
  const { messageId, botId, quoteId } = action;
  if (!images || botId !== ctx.botId || feed.integration !== "agent") fail("forbidden");
  const row = db
    .select({ order: imageOrders, item: messages.itemJson })
    .from(imageOrders)
    .innerJoin(messages, eq(messages.id, imageOrders.messageId))
    .where(
      and(
        eq(messages.userId, ctx.userId),
        eq(messages.botId, botId),
        eq(messages.id, messageId),
        eq(messages.cohubSessionId, ctx.mainSessionId),
        eq(messages.cohubTurnId, imageOrders.cohubTurnId),
        eq(imageOrders.cohubSpaceId, space.id),
      ),
    )
    .get();
  if (!row || row.item.role !== "assistant" || row.item.status !== "complete") fail("not_found");
  const {
    order: { card, taskId, cohubTurnId },
    item,
  } = row;
  if (card.quoteId !== quoteId) fail("conflict");
  function update(before: ImageCard, next: ImageCard, id = taskId) {
    const updated = db
      .update(imageOrders)
      .set({ card: ImageCard.parse(next), taskId: id })
      .where(and(eq(imageOrders.messageId, messageId), eq(imageOrders.card, before)))
      .returning()
      .get();
    if (!updated) fail("conflict");
  }
  if (action.type === "image.check") {
    if (!taskId || !["pending", "importFailed"].includes(card.status)) fail("conflict");
    const result = await images.read(taskId, card, ctx.signal);
    if (result === "pending") return feed.snapshot();
    if (result === "failed") {
      update(card, { ...card, status: "failed" });
    } else {
      const billed = { ...card, billing: result.billing };
      try {
        const file = await result.save(`bots/${botId}/deliverables/${crypto.randomUUID()}`);
        const register = await registerArtifact(
          ctx,
          cohubTurnId,
          file.path,
          file.mime,
          (part) => {
            db.update(messages)
              .set({ itemJson: { ...item, parts: [part] }, updatedAt: Date.now() })
              .where(eq(messages.id, messageId))
              .run();
          },
          file,
        );
        db.transaction(() => {
          update(card, { ...billed, status: "complete" });
          register();
        });
      } catch {
        update(card, { ...billed, status: "importFailed" });
      }
    }
    return feed.publish();
  }
  if (taskId || !["quoted", "changed", "unavailable"].includes(card.status)) fail("conflict");
  if (action.type === "image.cancel") {
    update(card, { ...card, status: "cancelled" });
  } else if (action.type === "image.estimate") {
    update(card, await quote(ctx, card));
  } else if (action.type === "image.generateOne") {
    if (card.amountUsd === null || card.amountUsd !== action.amountUsd) fail("conflict");
    const checked = await quote(ctx, card, true);
    if (card.expiresAt <= Date.now() || checked.amountUsd !== card.amountUsd) {
      update(card, checked);
    } else {
      // Commit before the only billable call. A crash or lost response must never unlock it.
      const consumed = { ...card, status: "unknown" } as const;
      update(card, consumed);
      const id = await images.create(card).catch(() => null);
      if (id) update(consumed, { ...card, status: "pending" }, id);
    }
  }
  return feed.publish();
}
