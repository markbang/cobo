import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import type { SessionData } from "@logto/node";
import { and, eq, gt, lte } from "drizzle-orm";
import { logtoSessions as sessions, type CoboDatabase } from "../db";

export const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;

type LoginData = SessionData & { returnTo?: string };
type Session = Omit<typeof sessions.$inferSelect, "data"> & { data: LoginData };

function aad({ sessionId, version, expiresAt }: Omit<Session, "data">) {
  return Buffer.from(`v2:${sessionId}:${version}:${expiresAt}`);
}

export function createSessionStore(
  db: CoboDatabase,
  secret: string,
  appId: string,
  now = Date.now,
) {
  if (secret.length < 32) throw new Error("LOGTO_COOKIE_SECRET must be at least 32 characters");
  const key = createHash("sha256")
    .update(JSON.stringify(["cobo", appId, secret]))
    .digest();

  function encrypt(session: Session) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad(session));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(session.data)), cipher.final()]);
    return [
      "v2",
      iv.toString("base64url"),
      encrypted.toString("base64url"),
      cipher.getAuthTag().toString("base64url"),
    ].join(".");
  }

  function load(sessionId: string): Session | null {
    const row = db
      .select()
      .from(sessions)
      .where(and(eq(sessions.sessionId, sessionId), gt(sessions.expiresAt, now())))
      .get();
    if (!row) return null;
    const [format, iv, encrypted, tag, extra] = row.data.split(".");
    if (format !== "v2" || !iv || !encrypted || !tag || extra !== undefined) return null;
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"), {
        authTagLength: 16,
      });
      decipher.setAAD(aad(row));
      decipher.setAuthTag(Buffer.from(tag, "base64url"));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(encrypted, "base64url")),
        decipher.final(),
      ]);
      return { ...row, data: JSON.parse(plaintext.toString("utf8")) };
    } catch {
      return null;
    }
  }

  function create(data: LoginData, ttl = SESSION_TTL_MS) {
    const session = { sessionId: randomUUID(), data, version: 1, expiresAt: now() + ttl };
    db.insert(sessions)
      .values({ ...session, data: encrypt(session) })
      .run();
    return session;
  }

  const current = (session: Session) =>
    and(
      eq(sessions.sessionId, session.sessionId),
      eq(sessions.version, session.version),
      gt(sessions.expiresAt, now()),
    );

  function save(session: Session) {
    const version = session.version + 1;
    const data = encrypt({ ...session, version });
    const written = db
      .update(sessions)
      .set({ data, version })
      .where(current(session))
      .returning({ id: sessions.sessionId })
      .get();
    return Boolean(written);
  }

  function rotate(session: Session) {
    return db.transaction((tx) => {
      const removed = tx
        .delete(sessions)
        .where(current(session))
        .returning({ id: sessions.sessionId })
        .get();
      return removed ? create(session.data) : null;
    });
  }

  return {
    load,
    create,
    save,
    rotate,
    isCurrent(session: Session) {
      return Boolean(
        db.select({ version: sessions.version }).from(sessions).where(current(session)).get(),
      );
    },
    remove(sessionId: string) {
      db.delete(sessions).where(eq(sessions.sessionId, sessionId)).run();
    },
    prune() {
      db.delete(sessions).where(lte(sessions.expiresAt, now())).run();
    },
  };
}
