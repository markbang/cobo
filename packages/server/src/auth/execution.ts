import { createHmac, timingSafeEqual } from "node:crypto";
import { createCohubClient, type Permission } from "@neta-art/cohub";
import { and, eq, ne, or } from "drizzle-orm";
import { z } from "zod";
import { assistants, bots, handoffs, messages, users, type CoboDatabase } from "../db";
import { fail, MissingConfiguration } from "../errors";

const identifier = z.string().regex(/^\S+$/);
const optionalId = identifier.nullish().transform((value) => value ?? null);
const epochSeconds = z.int().positive().max(9_999_999_999);
const grantSchema = z.object({
  actorUserId: identifier,
  spaceId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  sessionId: optionalId,
  turnId: optionalId,
  source: identifier,
  scopes: z.array(z.string()).default([]),
  iat: epochSeconds,
  exp: epochSeconds,
  nbf: epochSeconds.optional(),
});

export type ExecutionGrant = z.infer<typeof grantSchema>;

function hasScopes(grant: ExecutionGrant, ...required: Permission[]) {
  return required.every((scope) => grant.scopes.includes(scope));
}

export function canPrompt(grant: ExecutionGrant) {
  return hasScopes(grant, "session.view", "session.prompt.fullaccess");
}

function allowed(grant: ExecutionGrant) {
  if (!hasScopes(grant, "space.view", "file.view")) return false;
  if (grant.source !== "hook" && grant.source !== "turn") return false;
  if (!grant.sessionId && !grant.turnId) return grant.source === "hook";
  return !!grant.sessionId && !!grant.turnId && canPrompt(grant);
}

function checkExecutionGrant(
  token: string,
  signingKey: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): ExecutionGrant | "forbidden" | null {
  if (
    !Number.isFinite(nowSeconds) ||
    !signingKey.trim() ||
    !/^[\w-]+\.[\w-]+\.[\w-]{43}$/.test(token)
  )
    return null;
  const [header, body, signature] = token.split(".");
  const expected = createHmac("sha256", signingKey).update(`${header}.${body}`).digest("base64url");
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const { alg, typ } = JSON.parse(Buffer.from(header, "base64url").toString());
    if (alg !== "HS256" || typ !== "JWT") return null;
    const grant = grantSchema.parse(JSON.parse(Buffer.from(body, "base64url").toString()));
    if (grant.nbf !== undefined && grant.nbf > nowSeconds) return null;
    if (grant.exp <= nowSeconds || grant.iat > nowSeconds + 60 || grant.exp <= grant.iat)
      return null;
    return allowed(grant) ? grant : "forbidden";
  } catch {
    return null;
  }
}

export function verifyExecutionGrant(token: string, signingKey: string, nowSeconds?: number) {
  const grant = checkExecutionGrant(token, signingKey, nowSeconds);
  return grant === "forbidden" ? null : grant;
}

function bearer(req: Request) {
  return req.headers.get("authorization")?.match(/^Bearer +([^\s]+)$/i)?.[1];
}

function clientForToken(token: string, baseUrl?: string) {
  return createCohubClient({ baseUrl, getAccessToken: () => token });
}

export function cohubClientFromExecutionRequest(
  req: Request,
  key = process.env.COHUB_EXECUTION_SIGNING_KEY ?? "",
  baseUrl = process.env.COHUB_BASE_URL,
) {
  const token = bearer(req);
  return token && verifyExecutionGrant(token, key) ? clientForToken(token, baseUrl) : undefined;
}

export function readExecution(db: CoboDatabase, req: Request, key: string, baseUrl?: string) {
  if (!key.trim()) throw new MissingConfiguration("COHUB_EXECUTION_SIGNING_KEY");
  const token = bearer(req);
  if (!token) return null;
  const grant = checkExecutionGrant(token, key);
  if (grant === "forbidden") fail("forbidden");
  if (!grant) return null;
  const owner = db
    .select({
      userId: users.id,
      cohubUserId: users.cohubUserId,
    })
    .from(users)
    .innerJoin(assistants, eq(users.id, assistants.userId))
    .where(
      and(eq(users.cohubUserId, grant.actorUserId), eq(assistants.cohubSpaceId, grant.spaceId)),
    )
    .get();
  return owner ? { ...owner, grant, client: clientForToken(token, baseUrl) } : null;
}

export function executionBinding(
  db: CoboDatabase,
  userId: string,
  grant: ExecutionGrant,
  sessionId: string | null,
  turnId: string | null = grant.turnId,
) {
  if (grant.exp <= Math.floor(Date.now() / 1000)) fail("unauthorized");
  const matches = db
    .select({
      botId: bots.slug,
      mainSessionId: bots.mainSessionId,
      memorySessionId: bots.memorySessionId,
    })
    .from(bots)
    .innerJoin(users, eq(users.id, bots.userId))
    .innerJoin(assistants, eq(assistants.userId, bots.userId))
    .where(
      and(
        eq(bots.userId, userId),
        eq(users.cohubUserId, grant.actorUserId),
        eq(assistants.cohubSpaceId, grant.spaceId),
        sessionId === null
          ? eq(bots.isPrimary, true)
          : or(eq(bots.mainSessionId, sessionId), eq(bots.memorySessionId, sessionId)),
      ),
    )
    .all();
  if (matches.length !== 1) fail("forbidden");
  const { botId, mainSessionId, memorySessionId } = matches[0];
  if (!mainSessionId || !memorySessionId || mainSessionId === memorySessionId) fail("forbidden");
  const overlap = db
    .select({ slug: bots.slug })
    .from(bots)
    .where(
      and(
        eq(bots.userId, userId),
        or(eq(bots.mainSessionId, memorySessionId), eq(bots.memorySessionId, mainSessionId)),
      ),
    )
    .get();
  if (overlap) fail("forbidden");
  if (turnId && sessionId) {
    // The issuer attests active turns before they have local rows. Known correlations must agree.
    const mismatch = db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.userId, userId),
          eq(messages.cohubTurnId, turnId),
          or(ne(messages.botId, botId), ne(messages.cohubSessionId, sessionId)),
        ),
      )
      .get();
    if (mismatch) fail("forbidden");
    const transfer = db
      .select()
      .from(handoffs)
      .where(
        and(
          eq(handoffs.userId, userId),
          or(
            eq(handoffs.sourceTurnId, turnId),
            eq(handoffs.targetTurnId, turnId),
            eq(handoffs.reportTurnId, turnId),
          ),
        ),
      )
      .get();
    if (
      transfer &&
      (sessionId !== mainSessionId ||
        botId !== (transfer.targetTurnId === turnId ? transfer.toBotId : transfer.fromBotId))
    )
      fail("forbidden");
  }
  return { botId, mainSessionId, memorySessionId };
}
