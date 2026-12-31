import { and, eq, isNull, lt, ne } from "drizzle-orm";
import type { AssistantSpace, SdkCohubAdapter } from "../cohub";
import { assistants, bots, type CoboDatabase } from "../db";
import { fail } from "../errors";

// Callback-free bindings never upgrade to full setup (versions >= 0).
const DIRECT_VERSION = -1;

export function checkIntegration(db: CoboDatabase, direct: boolean) {
  const version = assistants.setupVersion;
  const mismatch = direct ? ne(version, DIRECT_VERSION) : lt(version, 0);
  if (db.select({ version }).from(assistants).where(mismatch).get())
    throw new Error("Use a separate COBO_DB_PATH for each COBO_INTEGRATION");
}

export async function ensureDirectTeam(db: CoboDatabase, userId: string, space: AssistantSpace) {
  const missing = db
    .select({ slug: bots.slug })
    .from(bots)
    .where(and(eq(bots.userId, userId), isNull(bots.mainSessionId)))
    .all();
  for (const { slug } of missing) {
    if (slug === "cos") fail("conflict");
    const mainSessionId = await space.createSession("main");
    db.update(bots)
      .set({ mainSessionId, updatedAt: Date.now() })
      .where(and(eq(bots.userId, userId), eq(bots.slug, slug)))
      .run();
  }
}

export async function provisionDirect(
  db: CoboDatabase,
  userId: string,
  adapter: SdkCohubAdapter,
  hostSpaceId?: string,
  modSpaceId?: string,
  existingOnly = false,
) {
  const owner = eq(assistants.userId, userId);
  const row = db.select().from(assistants).where(owner).get();
  if (
    row &&
    (!row.cohubSpaceId ||
      row.setupVersion !== DIRECT_VERSION ||
      row.spaceState === "migrating" ||
      row.memorySessionId)
  )
    fail("conflict");
  if (existingOnly && !row) fail("not_found");
  const space = row?.cohubSpaceId
    ? await adapter.getSpace(row.cohubSpaceId)
    : await adapter.createDirectSpace();
  if (space.id === hostSpaceId || space.id === modSpaceId) fail("forbidden");
  if (existingOnly) {
    if (!row?.mainSessionId || row.spaceState !== "ready") fail("not_found");
    return { space, mainSessionId: row.mainSessionId, memorySessionId: null };
  }
  if (!row) {
    db.insert(assistants)
      .values({ userId, cohubSpaceId: space.id, setupVersion: DIRECT_VERSION })
      .run();
  }
  const mainSessionId = row?.mainSessionId ?? (await space.createSession("main"));
  if (!row?.mainSessionId) {
    // The existing assistants_rebind_cos trigger keeps the primary bot in sync.
    db.update(assistants).set({ mainSessionId, updatedAt: Date.now() }).where(owner).run();
  }
  await ensureDirectTeam(db, userId, space);
  if (row?.spaceState !== "ready") {
    db.update(assistants).set({ spaceState: "ready", updatedAt: Date.now() }).where(owner).run();
  }
  return { space, mainSessionId, memorySessionId: null };
}
