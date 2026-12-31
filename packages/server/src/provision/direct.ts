import { and, desc, eq, isNull, lt, ne } from "drizzle-orm";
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

export async function ensureDirectTeam(
  db: CoboDatabase,
  userId: string,
  space: AssistantSpace,
  agent = false,
) {
  const owner = eq(assistants.userId, userId);
  const binding = db.select().from(assistants).where(owner).get();
  const rows = db
    .select({ slug: bots.slug, main: bots.mainSessionId, memory: bots.memorySessionId })
    .from(bots)
    .where(eq(bots.userId, userId))
    .orderBy(desc(bots.isPrimary), bots.createdAt, bots.slug)
    .all();
  const primary = rows.find(({ slug }) => slug === "cos");
  if (
    !primary?.main ||
    binding?.cohubSpaceId !== space.id ||
    binding.mainSessionId !== primary.main ||
    binding.memorySessionId !== primary.memory
  )
    fail("conflict");
  const sessions = new Set<string>();
  function reserve(id: string) {
    if (!id || sessions.has(id)) fail("conflict");
    sessions.add(id);
    return id;
  }
  for (const { main, memory } of rows) {
    if (main !== null) reserve(main);
    if (memory !== null) reserve(memory);
  }
  for (const { slug, main } of rows) {
    if (main) continue;
    const mainSessionId = reserve(await space.createSession("main"));
    const update = db
      .update(bots)
      .set({ mainSessionId, updatedAt: Date.now() })
      .where(and(eq(bots.userId, userId), eq(bots.slug, slug), isNull(bots.mainSessionId)))
      .returning({ slug: bots.slug })
      .get();
    if (!update) fail("conflict");
  }
  if (!agent) return null;
  for (const row of rows) {
    if (row.memory) continue;
    const memorySessionId = reserve(await space.createSession("memory"));
    const patch = { memorySessionId, updatedAt: Date.now() };
    // Updating assistants also rebinds cos via assistants_rebind_cos.
    const update =
      row.slug === "cos"
        ? db
            .update(assistants)
            .set(patch)
            .where(and(owner, isNull(assistants.memorySessionId)))
            .returning({ id: assistants.memorySessionId })
            .get()
        : db
            .update(bots)
            .set(patch)
            .where(
              and(eq(bots.userId, userId), eq(bots.slug, row.slug), isNull(bots.memorySessionId)),
            )
            .returning({ id: bots.memorySessionId })
            .get();
    if (!update) fail("conflict");
    row.memory = memorySessionId;
  }
  return primary.memory;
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
    (!row.cohubSpaceId || row.setupVersion !== DIRECT_VERSION || row.spaceState === "migrating")
  )
    fail("conflict");
  if (existingOnly && !row) fail("not_found");
  const space = row?.cohubSpaceId
    ? await adapter.getSpace(row.cohubSpaceId)
    : await adapter.createDirectSpace();
  if (space.id === hostSpaceId || space.id === modSpaceId) fail("forbidden");
  if (existingOnly) {
    if (!row?.mainSessionId || row.spaceState !== "ready") fail("not_found");
    return { space, mainSessionId: row.mainSessionId, memorySessionId: row.memorySessionId };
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
  const memorySessionId = await ensureDirectTeam(db, userId, space, !!modSpaceId);
  if (row?.spaceState !== "ready") {
    db.update(assistants).set({ spaceState: "ready", updatedAt: Date.now() }).where(owner).run();
  }
  return { space, mainSessionId, memorySessionId };
}
