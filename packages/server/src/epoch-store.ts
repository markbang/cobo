import { ProductId } from "@cobo/protocol";
import { and, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import { assistants, bots, contextEpochs, workers } from "./db";
import { fail } from "./errors";
import type { Workspace } from "./service";

function binding({ db, userId, botId, space }: Workspace, id?: string) {
  return db
    .select({ main: bots.mainSessionId, memory: bots.memorySessionId })
    .from(bots)
    .innerJoin(assistants, eq(assistants.userId, bots.userId))
    .where(
      and(
        eq(bots.userId, userId),
        eq(bots.slug, botId),
        id === undefined ? undefined : eq(bots.mainSessionId, id),
        eq(assistants.cohubSpaceId, space.id),
        eq(assistants.spaceState, "ready"),
        botId === "cos" ? eq(assistants.mainSessionId, bots.mainSessionId) : undefined,
        botId === "cos" ? sql`${assistants.memorySessionId} is ${bots.memorySessionId}` : undefined,
      ),
    );
}

const scope = ({ userId, botId, space }: Workspace) =>
  and(
    eq(contextEpochs.userId, userId),
    eq(contextEpochs.cohubSpaceId, space.id),
    eq(contextEpochs.botId, botId),
  );

export function isRetired(ctx: Workspace, id: string): boolean {
  return !!ctx.db
    .select({ id: contextEpochs.retiredSessionId })
    .from(contextEpochs)
    .where(and(scope(ctx), eq(contextEpochs.retiredSessionId, id), exists(binding(ctx))))
    .get();
}

// For validating a historical origin, never for authorizing a new delivery.
export function ownsMain(ctx: Workspace, id: string): boolean {
  return binding(ctx).get()?.main === id || isRetired(ctx, id);
}

function pending(ctx: Workspace) {
  return and(
    scope(ctx),
    eq(contextEpochs.nextSessionId, ctx.mainSessionId),
    eq(contextEpochs.bootstrapAccepted, false),
    exists(binding(ctx, ctx.mainSessionId)),
  );
}

export function needsBootstrap(ctx: Workspace): boolean {
  return !!ctx.db
    .select({ id: contextEpochs.nextSessionId })
    .from(contextEpochs)
    .where(pending(ctx))
    .get();
}

export function acceptedBootstrap(ctx: Workspace): void {
  ctx.db.update(contextEpochs).set({ bootstrapAccepted: true }).where(pending(ctx)).run();
}

function assertAvailable({ db, mainSessionId }: Workspace, nextId: string) {
  const ids = [mainSessionId, nextId];
  if (
    !ProductId.safeParse(nextId).success ||
    db
      .select({ id: bots.slug })
      .from(bots)
      .where(or(eq(bots.mainSessionId, nextId), inArray(bots.memorySessionId, ids)))
      .get() ||
    db
      .select({ id: workers.id })
      .from(workers)
      .where(or(inArray(workers.sessionId, ids), eq(workers.ownerSessionId, nextId)))
      .get() ||
    db
      .select({ id: contextEpochs.retiredSessionId })
      .from(contextEpochs)
      .where(
        or(inArray(contextEpochs.retiredSessionId, ids), eq(contextEpochs.nextSessionId, nextId)),
      )
      .get()
  )
    fail("conflict");
}

export function commitEpoch(ctx: Workspace, nextId: string): void {
  const { db, feed, userId, botId, space, mainSessionId } = ctx;
  if (feed.integration !== "agent" || feed.db !== db || feed.userId !== userId) fail("forbidden");
  if (!db.$client.inTransaction) fail("conflict");
  const current = binding(ctx).get();
  if (!current || current.main !== mainSessionId || current.memory !== ctx.memorySessionId)
    fail("conflict");
  assertAvailable(ctx, nextId);
  db.insert(contextEpochs)
    .values({
      userId,
      botId,
      cohubSpaceId: space.id,
      retiredSessionId: mainSessionId,
      nextSessionId: nextId,
    })
    .run();
  const patch = { mainSessionId: nextId, updatedAt: Date.now() };
  // assistants_rebind_cos updates the primary Bot in the same statement.
  if (botId === "cos") {
    db.update(assistants)
      .set(patch)
      .where(
        and(
          eq(assistants.userId, userId),
          eq(assistants.cohubSpaceId, space.id),
          eq(assistants.mainSessionId, mainSessionId),
        ),
      )
      .run();
  } else {
    db.update(bots)
      .set(patch)
      .where(
        and(eq(bots.userId, userId), eq(bots.slug, botId), eq(bots.mainSessionId, mainSessionId)),
      )
      .run();
  }
  if (binding(ctx).get()?.main !== nextId) fail("conflict");
  db.update(workers)
    .set({ ownerSessionId: nextId, updatedAt: patch.updatedAt })
    .where(
      and(
        eq(workers.userId, userId),
        eq(workers.cohubSpaceId, space.id),
        eq(workers.botId, botId),
        eq(workers.ownerSessionId, mainSessionId),
        eq(workers.status, "running"),
        isNull(workers.wakeTurnId),
      ),
    )
    .run();
}
