import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { hookDeliveries, type CoboDatabase } from "./db";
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

// The transport key handles CLI retries. The second key survives new deliveries and inbox folding.
export async function deliverOnce(
  ctx: Workspace,
  route: string,
  deliveryKey: string,
  identity: unknown,
  prepare: (key: string) => Promise<(() => void) | undefined>,
) {
  const { db, userId, space } = ctx;
  const key = deliveryId(route, identity);
  const keys = [`delivery:${route}:${deliveryKey}`, `${route}:${key}`];
  if (delivered(db, userId, space.id, keys)) return;
  const commit = await prepare(key);
  db.transaction(() => {
    commit?.();
    db.insert(hookDeliveries)
      .values(keys.map((deliveryKey) => ({ userId, cohubSpaceId: space.id, deliveryKey })))
      .run();
  });
  if (commit) ctx.feed.publish();
}
