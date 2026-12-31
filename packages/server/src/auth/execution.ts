import { createHmac, timingSafeEqual } from "node:crypto";
import { createCohubClient } from "@neta-art/cohub";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { assistants, users, type CoboDatabase } from "../db";
import { MissingConfiguration } from "../errors";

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

export function verifyExecutionGrant(
  token: string,
  signingKey: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): ExecutionGrant | null {
  if (!signingKey.trim() || !/^[\w-]+\.[\w-]+\.[\w-]{43}$/.test(token)) return null;
  const [header, body, signature] = token.split(".");
  const expected = createHmac("sha256", signingKey).update(`${header}.${body}`).digest("base64url");
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const { alg, typ } = JSON.parse(Buffer.from(header, "base64url").toString());
    if (alg !== "HS256" || typ !== "JWT") return null;
    const grant = grantSchema.parse(JSON.parse(Buffer.from(body, "base64url").toString()));
    if (grant.nbf !== undefined && grant.nbf > nowSeconds) return null;
    return grant.exp > nowSeconds && grant.iat <= nowSeconds + 60 && grant.exp > grant.iat
      ? grant
      : null;
  } catch {
    return null;
  }
}

function credentials(req: Request, key: string) {
  const token = req.headers.get("authorization")?.match(/^Bearer +([^\s]+)$/i)?.[1];
  if (!token) return null;
  const grant = verifyExecutionGrant(token, key);
  return grant && { grant, token };
}

function clientForToken(token: string, baseUrl?: string) {
  return createCohubClient({ baseUrl, getAccessToken: () => token });
}

export function cohubClientFromExecutionRequest(
  req: Request,
  key = process.env.COHUB_EXECUTION_SIGNING_KEY ?? "",
  baseUrl = process.env.COHUB_BASE_URL,
) {
  const verified = credentials(req, key);
  return verified ? clientForToken(verified.token, baseUrl) : undefined;
}

export function readExecution(db: CoboDatabase, req: Request, key: string, baseUrl?: string) {
  if (!key.trim()) throw new MissingConfiguration("COHUB_EXECUTION_SIGNING_KEY");
  const verified = credentials(req, key);
  if (!verified) return null;
  const { grant, token } = verified;
  const owner = db
    .select({
      userId: users.id,
      cohubUserId: users.cohubUserId,
      mainSessionId: assistants.mainSessionId,
      memorySessionId: assistants.memorySessionId,
    })
    .from(users)
    .innerJoin(assistants, eq(users.id, assistants.userId))
    .where(
      and(eq(users.cohubUserId, grant.actorUserId), eq(assistants.cohubSpaceId, grant.spaceId)),
    )
    .get();
  return owner ? { ...owner, grant, client: clientForToken(token, baseUrl) } : null;
}
