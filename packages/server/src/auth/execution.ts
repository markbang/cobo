import { createHmac, timingSafeEqual } from "node:crypto";
import { createCohubClient } from "@neta-art/cohub";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { assistants, users, type CoboDatabase } from "../db";

const optionalId = z
  .string()
  .trim()
  .nullish()
  .transform((value) => value || null);
const grantSchema = z.object({
  actorUserId: optionalId,
  spaceId: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_-]+$/),
  sessionId: optionalId,
  turnId: optionalId,
  source: z.string().trim().min(1),
  scopes: z.array(z.string()).default([]),
  iat: z.int(),
  exp: z.int(),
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
  const verified = credentials(req, key);
  if (!verified?.grant.actorUserId) return null;
  const { grant, token } = verified;
  const owner = db
    .select({ userId: users.id, cohubUserId: users.cohubUserId })
    .from(users)
    .innerJoin(assistants, eq(users.id, assistants.userId))
    .where(
      and(
        eq(users.cohubUserId, verified.grant.actorUserId),
        eq(assistants.cohubSpaceId, grant.spaceId),
      ),
    )
    .get();
  return owner ? { ...owner, grant, client: clientForToken(token, baseUrl) } : null;
}
