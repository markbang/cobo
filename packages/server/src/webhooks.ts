import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ProductId } from "@cobo/protocol";
import { createCohubClient } from "@neta-art/cohub";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { assistants, hookDeliveries, loops, users } from "./db";
import { delivered, deliveryId } from "./delivery";
import { fail, parse } from "./errors";
import type { Feed } from "./feed";
import { expireLoopRuns, finishOffline, recordRun, relayTimeoutMs, runTrigger } from "./loop-runs";
import { generateHooks, SETUP_VERSION } from "./provision";
import type { Environment, Service, Workspace } from "./service";

const maxBytes = 64 * 1024;
const maxSkew = 300;
const retryAfter = 30_000;
const event = z.object({ eventId: ProductId });

export function webhookKeys(env: Environment, origin: string) {
  const root =
    env.COBO_WEBHOOK_SECRET ?? env.LOGTO_COOKIE_SECRET ?? randomBytes(32).toString("hex");
  if (root.trim().length < 32)
    throw new Error("COBO_WEBHOOK_SECRET must have at least 32 characters");
  return (userId: string, spaceId: string, id: string) => {
    const derive = (purpose: string) =>
      createHmac("sha256", root)
        .update(JSON.stringify(["cobo-webhook-v1", purpose, origin, userId, spaceId, id]))
        .digest("hex");
    return { external: derive("external"), relay: derive("relay") };
  };
}

function checkTime(timestamp: number) {
  if (Math.abs(Math.floor(Date.now() / 1000) - timestamp) > maxSkew) fail("unauthorized");
}

async function verify(request: Request, secret: string) {
  const { headers, body } = request;
  const timestamp = headers.get("x-cobo-timestamp") ?? "";
  const signature = /^sha256=([a-f0-9]{64})$/.exec(headers.get("x-cobo-signature") ?? "");
  if (!signature || !/^\d{10}$/.test(timestamp)) fail("unauthorized");
  checkTime(Number(timestamp));
  if (!body || !/^application\/json(?:;|$)/i.test(headers.get("content-type") ?? ""))
    fail("invalid_request");
  if (Number(headers.get("content-length")) > maxBytes) fail("invalid_request");
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((size += value.length) > maxBytes) {
      void reader.cancel().catch(() => {});
      fail("invalid_request");
    }
    chunks.push(value);
  }
  const raw = Buffer.concat(chunks);
  const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature[1], "hex"))) fail("unauthorized");
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    fail("invalid_request");
  }
  return { ...parse(event, value), timestamp: Number(timestamp) };
}

export function createRelay(baseUrl?: string) {
  return async (spaceId: string, name: string, secret: string, eventId: string) => {
    const client = createCohubClient({
      baseUrl,
      // The SDK otherwise auto-detects execution credentials and app sessions.
      getAccessToken: () => null,
      fetch: ((url, init) =>
        fetch(url, {
          ...init,
          credentials: "omit",
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        })) as typeof fetch,
    });
    try {
      const receipt = await client.space(spaceId).webhooks.trigger(name, { eventId }, { secret });
      if (
        !receipt.taskRunId ||
        !receipt.eventId ||
        (receipt.hook !== name && receipt.hook !== `.cohub/hooks/${name}.yml`)
      )
        fail("unavailable");
    } catch {
      fail("unavailable");
    } finally {
      client.dispose();
    }
  };
}

function monitorRelay(service: Service, userId: string, spaceId: string) {
  setTimeout(() => {
    void service
      .exclusive(userId, async (feed) =>
        expireLoopRuns({ db: service.db, userId, space: { id: spaceId }, feed }),
      )
      .catch(() => {});
  }, relayTimeoutMs).unref();
}

export async function acceptWebhook(service: Service, request: Request, id: string) {
  if (service.auth.integration === "direct") fail("forbidden");
  const agent = service.auth.integration === "agent";
  const { db } = service;
  const lookup = () =>
    db
      .select({
        loop: loops,
        spaceId: assistants.cohubSpaceId,
        state: assistants.spaceState,
        setupVersion: assistants.setupVersion,
        cohubUserId: users.cohubUserId,
      })
      .from(loops)
      .innerJoin(assistants, eq(loops.userId, assistants.userId))
      .innerJoin(users, eq(loops.userId, users.id))
      .where(eq(loops.id, id))
      .get();
  const owner = lookup();
  if (!owner?.spaceId || owner.loop.triggerJson.kind !== "webhook") fail("unauthorized");
  const {
    spaceId,
    loop: { userId },
  } = owner;
  const { external, relay } = service.webhookKeys(userId, spaceId, id);
  const { eventId, timestamp } = await verify(request, external);
  const name = `trigger-${id}`;
  const key = deliveryId("webhook", [id, eventId]);
  const deliveryKey = `relay:${key}`;
  const signatureKey = `relay-signed:${key}`;
  const signedAt = timestamp * 1000;
  async function forward(feed?: Feed, offline?: Workspace) {
    checkTime(timestamp);
    const current = lookup();
    if (
      !current ||
      current.spaceId !== spaceId ||
      current.loop.userId !== userId ||
      current.state !== "ready" ||
      current.setupVersion !== (agent ? -1 : SETUP_VERSION) ||
      current.loop.triggerJson.kind !== "webhook" ||
      current.loop.hookName !== name
    )
      fail("unavailable");
    if (!current.loop.enabled) fail("conflict");
    if (delivered(db, userId, spaceId, [`webhook:${key}`])) {
      const run = current.loop.runJson;
      if (offline && run?.eventKey === key && run.turnId) await finishOffline(offline, run.turnId);
      return;
    }
    // Acceptance is not submission. A lost hook may be redelivered with the same business ID.
    const receivedAt = Date.now();
    const receipt = delivered(db, userId, spaceId, [deliveryKey]);
    if (receipt) {
      if (receivedAt - receipt.receivedAt < retryAfter) return;
      // Older receipts stored the later of the two clocks, a safe upper bound on signed time.
      const previous = delivered(db, userId, spaceId, [signatureKey]);
      if (signedAt <= (previous?.receivedAt ?? receipt.receivedAt)) return;
    }
    const hookPath = `.cohub/hooks/${name}.yml`;
    try {
      if (offline) {
        const file = await offline.space.files.read(hookPath);
        const expected = generateHooks(offline.origin, [{ id, event: "webhook", secret: relay }]);
        if (
          !offline.offline ||
          offline.space.id !== spaceId ||
          !file ||
          file.content !== expected.get(hookPath)
        )
          fail("unavailable");
      } else await service.relayWebhook(spaceId, name, relay, eventId);
    } catch {
      recordRun(db, id, "failed", null, agent ? key : undefined, agent ? spaceId : undefined);
      feed?.publish();
      fail("unavailable");
    }
    db.transaction(() => {
      db.insert(hookDeliveries)
        .values([
          { userId, cohubSpaceId: spaceId, deliveryKey, receivedAt },
          { userId, cohubSpaceId: spaceId, deliveryKey: signatureKey, receivedAt: signedAt },
        ])
        .onConflictDoUpdate({
          target: [hookDeliveries.userId, hookDeliveries.cohubSpaceId, hookDeliveries.deliveryKey],
          set: { receivedAt: sql`excluded.received_at` },
        })
        .run();
      recordRun(db, id, "received", null, agent ? key : undefined, agent ? spaceId : undefined);
    });
    if (agent) monitorRelay(service, userId, spaceId);
    feed?.publish();
    if (offline)
      await runTrigger(
        offline,
        { eventType: "webhook", eventId, hookPath, webhookName: name },
        key,
        true,
      );
  }
  if (service.auth.mode === "dev") {
    return service.run({ userId, cohubUserId: owner.cohubUserId, accessToken: "offline" }, (ctx) =>
      forward(ctx.feed, ctx),
    );
  }
  return service.exclusive(userId, forward);
}
