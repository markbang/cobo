import { ProductId } from "@cobo/protocol";
import {
  COHUB_ENVIRONMENTS,
  createCohubClient,
  HttpError,
  SETTLED_TURN_STATUSES,
  type CohubClient,
} from "@neta-art/cohub";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { sourceText } from "../cohub/stream";
import { assistants, users, type CoboDatabase } from "../db";
import { fail } from "../errors";
import { hookCommandId, verifyAgentHook, type HookCall } from "./agent-hook";
import { canPrompt, type ExecutionGrant } from "./execution";

// The SDK interpolates session and turn IDs directly into request paths.
const id = z.string().regex(/^[a-zA-Z0-9_-]+$/);
const optionalId = id.nullish().transform((value) => value ?? null);
const seconds = z.int().positive().max(9_999_999_999);
const claims = z.object({
  actorUserId: id,
  viewerUserId: optionalId,
  spaceId: id,
  sessionId: optionalId,
  turnId: optionalId,
  source: z.enum(["turn", "hook", "public_api", "run_command"]),
  taskRunId: z.string().nullish(),
  scopes: z.array(z.string()),
  iat: seconds,
  exp: seconds,
  nbf: seconds.optional(),
});

// Decoding is only a rejection filter. Cohub must authenticate this exact bearer.
function candidate(token: string) {
  if (!/^[\w-]+\.[\w-]+\.[\w-]{43}$/.test(token)) return null;
  try {
    const [header, body] = token.split(".");
    const { alg, typ } = JSON.parse(Buffer.from(header, "base64url").toString());
    if (alg !== "HS256" || typ !== "JWT") return null;
    const { viewerUserId, ...grant } = claims.parse(
      JSON.parse(Buffer.from(body, "base64url").toString()),
    );
    const now = Math.floor(Date.now() / 1000);
    const unscopedApi = grant.source === "public_api" && grant.scopes.length === 0;
    if (
      (viewerUserId && viewerUserId !== grant.actorUserId) ||
      grant.iat > now + 60 ||
      grant.exp <= grant.iat ||
      grant.exp <= now ||
      (grant.nbf !== undefined && grant.nbf > now)
    )
      return null;
    if (grant.source === "run_command")
      return hookCommandId.safeParse(grant.taskRunId).success &&
        !grant.turnId &&
        !grant.scopes.length
        ? grant
        : null;
    if (
      (grant.taskRunId != null && !ProductId.safeParse(grant.taskRunId).success) ||
      (grant.source !== "hook" && !grant.turnId) ||
      !!grant.sessionId !== !!grant.turnId ||
      (!unscopedApi &&
        (!grant.scopes.includes("space.view") ||
          !grant.scopes.includes("file.view") ||
          !canPrompt(grant)))
    )
      return null;
    return grant;
  } catch {
    return null;
  }
}

async function verifiedPrompt(client: CohubClient, grant: ExecutionGrant, action?: string) {
  const { actorUserId, spaceId, sessionId, turnId, source } = grant;
  const space = client.space(spaceId);
  if (!sessionId || !turnId) {
    // A space-wide hook authenticates the source, not the event in the body.
    // The hook handler must separately bind the event to a configured trigger.
    if (source !== "hook" || sessionId || turnId) return null;
    const owner = await space.get();
    return owner?.id === spaceId && owner.userUuid === actorUserId ? "" : null;
  }
  if (source === "public_api") {
    // Public API turns can have no declared scopes. Verify ownership and access at the issuer.
    const owner = await space.get();
    if (owner?.id !== spaceId || owner.userUuid !== actorUserId) return null;
  }
  const { session, turn } = await space.session(sessionId).turns.get(turnId);
  if (
    session?.id !== sessionId ||
    session.spaceId !== spaceId ||
    session.userUuid !== actorUserId ||
    session.archivedAt ||
    turn?.id !== turnId ||
    turn.sessionId !== sessionId ||
    turn.userUuid !== actorUserId ||
    turn.executionKind !== "agent" ||
    turn.intent === "compact" ||
    (turn.meta?.mode != null && turn.meta.mode !== "agent") ||
    ((source === "public_api" || turn.meta?.accessMode != null) &&
      turn.meta?.accessMode !== "full_access") ||
    ((source === "public_api" || action === "avatar-set" || action === "avatar-reset") &&
      turn.meta?.harness != null &&
      turn.meta.harness !== "cohub") ||
    !Array.isArray(turn.userContent)
  )
    return null;
  if (source !== "hook") {
    if (
      turn.status !== "running" ||
      (session.activeTurn !== undefined &&
        (session.activeTurn?.id !== turnId || session.activeTurn.status !== "running"))
    )
      return null;
  } else if (!SETTLED_TURN_STATUSES.some((status) => status === turn.status)) return null;
  try {
    const text = sourceText(turn);
    return text?.trim() ? text : null;
  } catch {
    return null;
  }
}

async function privateDownload(url: string, init: RequestInit) {
  const response = await fetch(url, { ...init, redirect: "manual" });
  if (response.status < 300 || response.status >= 400) return response;
  await response.body?.cancel();
  const target = URL.parse(response.headers.get("location") ?? "");
  if (
    response.status !== 302 ||
    target?.origin !== "https://sessions.cohub.live" ||
    target.username ||
    target.password ||
    target.hash ||
    !target.search ||
    !/^\/[^/]+\/spaces\/.+/.test(target.pathname)
  )
    fail("unavailable");

  // Start a fresh request: only the signed URL and cancellation signal belong on this hop.
  const file = await fetch(target.href, {
    method: "GET",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    signal: init.signal,
  });
  if (file.status !== 200 || !file.body) {
    await file.body?.cancel();
    fail("unavailable");
  }
  return new Response(file.body);
}

export async function readAgentExecution(
  db: CoboDatabase,
  req: Request,
  env: Record<string, string | undefined>,
  call?: HookCall,
) {
  const host = env.COHUB_SPACE_ID?.trim();
  const mod = env.COBO_PLATFORM_MOD_SPACE_ID?.trim();
  if (env.COBO_INTEGRATION !== "agent" || !host || !mod || host === mod) return null;
  const token = req.headers.get("authorization")?.match(/^Bearer +([^\s]+)$/i)?.[1];
  if (!token) return null;
  const parsed = candidate(token);
  if (!parsed || parsed.spaceId === host || parsed.spaceId === mod) return null;
  const { taskRunId, ...grant } = parsed;
  if (grant.source === "run_command" && !call?.action.startsWith("hook-")) return null;

  const endpoint = COHUB_ENVIRONMENTS[env.ENV === "dev" ? "dev" : "prod"];
  const baseUrl = env.COHUB_BASE_URL?.trim() || endpoint.apiBaseUrl;
  const download = `${COHUB_ENVIRONMENTS.prod.apiBaseUrl}/api/spaces/${grant.spaceId}/fs/download`;
  let accepted = false;
  const client = createCohubClient({
    baseUrl,
    getAccessToken: (options) => (options?.forceRefresh ? null : token),
    fetch: ((url, init) => {
      const options = {
        ...init,
        credentials: "omit" as const,
        signal: init?.signal ?? AbortSignal.timeout(15_000),
      };
      if (
        accepted &&
        typeof url === "string" &&
        url.startsWith(download) &&
        /^\?path=[^&#]+$/.test(url.slice(download.length)) &&
        (init?.method ?? "GET") === "GET" &&
        new Headers(init?.headers).get("authorization") === `Bearer ${token}`
      )
        return privateDownload(url, options).catch(() => {
          options.signal.throwIfAborted();
          fail("unavailable");
        });
      return fetch(url, { ...options, redirect: "error" });
    }) as typeof fetch,
  });
  try {
    const me = await client.user.getMe();
    if (me?.uuid !== grant.actorUserId) return null;
    const owner = db
      .select({ userId: users.id, cohubUserId: users.cohubUserId })
      .from(users)
      .innerJoin(assistants, eq(users.id, assistants.userId))
      .where(and(eq(users.cohubUserId, me.uuid), eq(assistants.cohubSpaceId, grant.spaceId)))
      .get();
    if (!owner) return null;
    let prompt: string | null;
    if (grant.source === "run_command") {
      if (!call || !taskRunId || !(await verifyAgentHook(client, grant, call, taskRunId)))
        return null;
      grant.source = "hook";
      prompt = "";
    } else {
      prompt = await verifiedPrompt(client, grant, call?.action);
    }
    if (prompt === null || grant.exp <= Math.floor(Date.now() / 1000)) return null;
    accepted = true;
    const source = grant.source === "public_api" ? "turn" : grant.source;
    return { ...owner, grant: { ...grant, source }, client, prompt } as const;
  } catch (error) {
    if (error instanceof HttpError && [401, 403, 404].includes(error.status)) return null;
    fail("unavailable");
  } finally {
    if (!accepted) client.dispose();
  }
}
