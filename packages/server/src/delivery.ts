import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { hookDeliveries, type CoboDatabase } from "./db";
import { fail } from "./errors";
import type { Workspace } from "./service";

export const deliveryId = (route: string, identity: unknown) =>
  createHash("sha256")
    .update(JSON.stringify([route, identity]))
    .digest("hex");

export function delivered(db: CoboDatabase, userId: string, spaceId: string, keys: string[]) {
  return db
    .select()
    .from(hookDeliveries)
    .where(
      and(
        eq(hookDeliveries.userId, userId),
        eq(hookDeliveries.cohubSpaceId, spaceId),
        inArray(hookDeliveries.deliveryKey, keys),
      ),
    )
    .get();
}

export function turnDelivered(ctx: Workspace, turnId: string) {
  const keys = [deliveryId("turn-settled", [ctx.botId, turnId])];
  // Preserve M1/M2 primary receipts after an upgrade.
  if (ctx.botId === "cos") keys.push(deliveryId("turn-settled", turnId));
  return !!delivered(
    ctx.db,
    ctx.userId,
    ctx.space.id,
    keys.map((key) => `turn-settled:${key}`),
  );
}

// Inside the caller's transaction, pin retries to their original data without retaining private context.
export function bindReceipt(
  ctx: Workspace,
  route: string,
  origin: unknown,
  data: unknown,
  required = false,
) {
  const { db, userId, space } = ctx;
  const claim = `claim:${deliveryId(route, origin)}`;
  const deliveryKey = `${claim}:${deliveryId(claim, data)}`;
  const existing = db
    .select({ key: hookDeliveries.deliveryKey })
    .from(hookDeliveries)
    .where(
      and(
        eq(hookDeliveries.userId, userId),
        eq(hookDeliveries.cohubSpaceId, space.id),
        sql`${hookDeliveries.deliveryKey} GLOB ${`${claim}:*`}`,
      ),
    )
    .get();
  if (existing) {
    if (existing.key !== deliveryKey) fail(required ? "forbidden" : "conflict");
    return;
  }
  if (required) fail("forbidden");
  db.insert(hookDeliveries).values({ userId, cohubSpaceId: space.id, deliveryKey }).run();
}

// The transport key handles CLI retries. The second key survives new deliveries and inbox folding.
export async function deliverOnce(
  ctx: Workspace,
  route: string,
  deliveryKey: string,
  identity: unknown,
  prepare: (key: string) => Promise<(() => void) | undefined>,
  payload?: unknown,
) {
  const { db, userId, space } = ctx;
  const key = deliveryId(route, identity);
  const logical = `${route}:${key}`;
  const transport = `delivery:${route}:${deliveryKey}`;
  const bind = () => {
    bindReceipt(ctx, transport, null, [key, payload]);
    bindReceipt(ctx, logical, null, payload);
  };
  const keys = payload === undefined ? [transport, logical] : [logical];
  if (delivered(db, userId, space.id, keys)) {
    if (payload !== undefined) db.transaction(bind);
    return;
  }
  const commit = await prepare(key);
  const committed = db.transaction(() => {
    if (payload !== undefined) bind();
    if (delivered(db, userId, space.id, keys)) return false;
    commit?.();
    db.insert(hookDeliveries)
      .values(keys.map((deliveryKey) => ({ userId, cohubSpaceId: space.id, deliveryKey })))
      .run();
    return true;
  });
  if (commit && committed) ctx.feed.publish();
}
