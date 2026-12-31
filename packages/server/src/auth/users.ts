import { randomUUID } from "node:crypto";
import type { AuthViewer, UpdatePreferences } from "@cobo/protocol";
import { and, eq } from "drizzle-orm";
import { users, userPreferences, type CoboDatabase } from "../db";

export type Profile = Pick<
  typeof users.$inferSelect,
  "logtoSub" | "cohubUserId" | "displayName" | "avatarUrl" | "email"
>;

export function registerUser(db: CoboDatabase, profile: Profile) {
  db.transaction((tx) => {
    const row = tx
      .insert(users)
      .values({ id: randomUUID(), ...profile })
      .onConflictDoUpdate({
        target: users.logtoSub,
        set: {
          displayName: profile.displayName,
          avatarUrl: profile.avatarUrl,
          email: profile.email,
          updatedAt: Date.now(),
        },
        setWhere: eq(users.cohubUserId, profile.cohubUserId),
      })
      .returning({ userId: users.id })
      .get();
    if (!row) throw new Error("Account identity mismatch");
    tx.insert(userPreferences).values(row).onConflictDoNothing().run();
  });
}

export function findUser(db: CoboDatabase, profile: Profile) {
  return db
    .select({ userId: users.id, cohubUserId: users.cohubUserId })
    .from(users)
    .where(and(eq(users.logtoSub, profile.logtoSub), eq(users.cohubUserId, profile.cohubUserId)))
    .get();
}

export function readViewer(db: CoboDatabase, userId: string): AuthViewer {
  const viewer = db
    .select({
      id: users.id,
      displayName: users.displayName,
      preferences: {
        locale: userPreferences.locale,
        theme: userPreferences.theme,
        notifications: userPreferences.notifications,
      },
    })
    .from(users)
    .innerJoin(userPreferences, eq(users.id, userPreferences.userId))
    .where(eq(users.id, userId))
    .get();
  if (!viewer) throw new Error("User preferences not found");
  return viewer;
}

export function updatePreferences(
  db: CoboDatabase,
  userId: string,
  { locale, theme, notifications }: UpdatePreferences,
) {
  db.update(userPreferences)
    .set({ locale, theme, notifications, updatedAt: Date.now() })
    .where(eq(userPreferences.userId, userId))
    .run();
  return readViewer(db, userId);
}
