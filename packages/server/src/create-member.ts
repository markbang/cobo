import type { CreateBot } from "@cobo/protocol";
import { eq } from "drizzle-orm";
import { initializeAgentMemory } from "./agent-memory";
import { bots } from "./db";
import { fail } from "./errors";
import type { Workspace } from "./service";
import { createBot, digest, ensureTeam, forBot, refreshTeamMemory, syncRole } from "./team";
import type { Receipt } from "./write-receipts";

export async function createMember(ctx: Workspace, input: CreateBot, receipt?: Receipt) {
  if (!receipt) return createBot(ctx, input);
  const { db, userId, space, feed } = ctx;
  const roster = db
    .select({
      slug: bots.slug,
      mainSessionId: bots.mainSessionId,
      memorySessionId: bots.memorySessionId,
    })
    .from(bots)
    .where(eq(bots.userId, userId))
    .all();
  const existing = roster.find(({ slug }) => slug === input.slug);
  if (receipt.pending) {
    if (!existing?.mainSessionId || digest(existing.mainSessionId) !== receipt.pending)
      fail("unavailable");
    if (feed.integration === "agent") {
      await syncRole(forBot(ctx, input.slug));
      await initializeAgentMemory(ctx);
    } else if (feed.integration === "full") {
      await ensureTeam(db, userId, space, true);
      await refreshTeamMemory(ctx);
    }
    receipt.complete();
    return feed.publish();
  }
  if (existing) fail("conflict");
  if (
    feed.integration === "agent" &&
    [input.role, input.instructions, input.antiJobs].some(
      (field) => !/[^\s\p{Cc}\p{Default_Ignorable_Code_Point}]/u.test(field),
    )
  )
    fail("invalid_request");
  // Never expose a partially bound member: normal workspace setup would create missing
  // sessions again if a session was created remotely but its reply was lost.
  const sessions = new Set(roster.flatMap((bot) => [bot.mainSessionId, bot.memorySessionId]));
  async function provision(role: "main" | "memory") {
    const id = await space.createSession(role);
    if (!id || sessions.has(id)) fail("conflict");
    sessions.add(id);
    return id;
  }
  receipt.reserve("provisioning");
  const mainSessionId = await provision("main");
  const memorySessionId = feed.integration === "direct" ? null : await provision("memory");
  receipt.reserve(digest(mainSessionId));
  const member = { ...input, mainSessionId, memorySessionId };
  const snapshot = await createBot(ctx, member);
  receipt.complete();
  return snapshot;
}
