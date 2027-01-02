import { ProductId, type WorkbenchSnapshot } from "@cobo/protocol";
import { and, eq } from "drizzle-orm";
import { writeReceipts } from "./db";
import { deliveryId } from "./delivery";
import { fail, parse } from "./errors";
import type { Workspace } from "./service";

export function checkWriteKey(req: Request, userId: string, supported: boolean) {
  const key = req.headers.get("idempotency-key");
  const viewer = req.headers.get("x-cobo-viewer");
  if (key === null && viewer === null) return;
  if (!supported || new URL(req.url).search) fail("invalid_request");
  parse(ProductId, key);
  if (parse(ProductId, viewer) !== userId) fail("forbidden");
}

export type Receipt = {
  message(id: string): void;
  reserve(id: string): void;
  release(): void;
  complete(): void;
  pending?: string;
};

// Called under Service.exclusive. Local writes commit their receipt in the same transaction;
// external creates reserve a server-generated identity before crossing the network.
export function acceptWrite(
  { db, userId, feed }: Workspace,
  req: Request,
  payload: unknown,
  resolve: () => Workspace,
  apply: (target: Workspace, receipt?: Receipt) => WorkbenchSnapshot | Promise<WorkbenchSnapshot>,
) {
  const clientRequestId = req.headers.get("idempotency-key");
  if (!clientRequestId) return apply(resolve());
  const path = decodeURIComponent(new URL(req.url).pathname);
  const fingerprint = deliveryId(req.method, [path, payload]);
  const key = and(
    eq(writeReceipts.userId, userId),
    eq(writeReceipts.clientRequestId, clientRequestId),
  );
  const prior = db.select().from(writeReceipts).where(key).get();
  if (prior && prior.fingerprint !== fingerprint) fail("conflict");
  // Even an exact replay must still resolve to a resource the caller owns.
  const target = resolve();
  if (prior && !prior.pendingId) return feed.snapshot();
  const identity = { userId, clientRequestId, fingerprint };
  let reserved = prior?.pendingId;
  return apply(target, {
    pending: prior?.pendingId ?? undefined,
    message(messageId) {
      db.insert(writeReceipts)
        .values({ ...identity, messageId })
        .run();
    },
    reserve(pendingId) {
      if (reserved === pendingId) return;
      if (reserved) db.update(writeReceipts).set({ pendingId }).where(key).run();
      else
        db.insert(writeReceipts)
          .values({ ...identity, pendingId })
          .run();
      reserved = pendingId;
    },
    release() {
      if (!reserved) fail("unavailable");
      db.delete(writeReceipts)
        .where(and(key, eq(writeReceipts.pendingId, reserved)))
        .run();
      reserved = null;
    },
    complete() {
      if (!reserved) fail("unavailable");
      db.update(writeReceipts).set({ pendingId: null }).where(key).run();
    },
  });
}
