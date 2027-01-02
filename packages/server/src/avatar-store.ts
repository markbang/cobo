import type { AvatarMedia, AvatarMime, AvatarSet, AvatarSlot } from "@cobo/protocol";
import { and, eq, sql } from "drizzle-orm";
import { botAvatars, type CoboDatabase } from "./db";
import type { Workspace } from "./service";

export function putAvatar(
  { db, userId, botId }: Workspace,
  slot: AvatarSlot,
  mime: AvatarMime,
  bytes: Uint8Array,
): AvatarMedia {
  const id = crypto.randomUUID();
  db.insert(botAvatars)
    .values({ userId, botId, slot, id, mime, bytes })
    .onConflictDoUpdate({
      target: [botAvatars.userId, botAvatars.botId, botAvatars.slot],
      set: { id, mime, bytes: sql`excluded.bytes` },
    })
    .run();
  return { id, mime };
}

export function clearAvatar({ db, userId, botId }: Workspace, slot?: AvatarSlot): void {
  db.delete(botAvatars)
    .where(
      and(
        eq(botAvatars.userId, userId),
        eq(botAvatars.botId, botId),
        slot === undefined ? undefined : eq(botAvatars.slot, slot),
      ),
    )
    .run();
}

export function readAvatar(
  db: CoboDatabase,
  userId: string,
  id: string,
): { mime: AvatarMime; bytes: Uint8Array } | undefined {
  return db
    .select({ mime: botAvatars.mime, bytes: botAvatars.bytes })
    .from(botAvatars)
    .where(and(eq(botAvatars.userId, userId), eq(botAvatars.id, id)))
    .get();
}

export function avatarSets(db: CoboDatabase, userId: string) {
  const { botId, slot, id, mime } = botAvatars;
  const rows = db
    .select({ botId, slot, id, mime })
    .from(botAvatars)
    .where(eq(botAvatars.userId, userId))
    .all();
  const sets = new Map<string, AvatarSet>();
  for (const row of rows) {
    const set: AvatarSet = sets.get(row.botId) ?? {};
    set[row.slot] = { id: row.id, mime: row.mime };
    sets.set(row.botId, set);
  }
  return sets;
}
