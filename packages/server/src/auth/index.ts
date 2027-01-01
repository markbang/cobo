import { randomBytes } from "node:crypto";
import { isWorkPath } from "@cobo/protocol";
import { Hono } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import { parse } from "hono/utils/cookie";
import type { CoboDatabase } from "../db";
import { MissingConfiguration } from "../errors";
import { readExecution } from "./execution";
import { authenticationFailure, createOidc } from "./oidc";
import { createSessionStore, SESSION_TTL_MS } from "./session-store";
import { findUser, registerUser, type Profile } from "./users";

export {
  canPrompt,
  verifyExecutionGrant,
  cohubClientFromExecutionRequest,
  type ExecutionGrant,
} from "./execution";
export { createSessionStore } from "./session-store";
export { readViewer, updatePreferences } from "./users";

export type Principal = { userId: string; cohubUserId: string; accessToken: string };

type Environment = Record<string, string | undefined>;
const devProfile: Profile = {
  logtoSub: "cobo:offline",
  cohubUserId: "offline-user",
  displayName: "Alex",
  avatarUrl: null,
  email: null,
};

function afterLogin(path: string | undefined) {
  if (!path || path.length > 8192 || !isWorkPath(path.split("?", 1)[0])) return "/";
  const url = new URL(path, "https://local.invalid");
  return url.pathname + url.search === path ? path : "/";
}

function configuration(env: Environment) {
  const mode = env.COBO_AUTH_MODE ?? "logto";
  if (mode !== "dev" && mode !== "logto") throw new Error("COBO_AUTH_MODE must be dev or logto");
  const integration = env.COBO_INTEGRATION ?? "full";
  if (integration !== "full" && integration !== "direct" && integration !== "agent")
    throw new Error("COBO_INTEGRATION must be full, direct or agent");
  const direct = integration !== "full";
  if (direct && mode !== "logto") throw new Error(`COBO_INTEGRATION=${integration} requires Logto`);
  if (integration === "agent") {
    if (!env.COHUB_SPACE_ID?.trim()) throw new Error("Missing COHUB_SPACE_ID");
    if (
      !env.COBO_PLATFORM_MOD_SPACE_ID?.trim() ||
      env.COBO_PLATFORM_MOD_SPACE_ID.trim() === env.COHUB_SPACE_ID.trim()
    )
      throw new Error("A separate COBO_PLATFORM_MOD_SPACE_ID is required");
  }
  const local = env.NODE_ENV === "development" || env.NODE_ENV === "test";
  if (mode === "dev" && !local)
    throw new Error("COBO_AUTH_MODE=dev requires NODE_ENV=development or test");
  const required = (key: MissingConfiguration["setting"]) => {
    const value = env[key];
    if (!value?.trim()) throw new MissingConfiguration(key);
    return value;
  };
  const url = new URL(
    mode === "dev" ? (env.COBO_ORIGIN ?? "http://127.0.0.1:5173") : required("COBO_ORIGIN"),
  );
  if (
    (!local && url.protocol !== "https:") ||
    !["https:", "http:"].includes(url.protocol) ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new Error(
      "COBO_ORIGIN must be a bare origin (HTTPS required outside development and test)",
    );
  }
  return {
    mode,
    origin: url.origin,
    secure: url.protocol === "https:",
    oidc:
      mode === "dev"
        ? null
        : { appId: required("LOGTO_APP_ID"), appSecret: required("LOGTO_APP_SECRET") },
    secret:
      mode === "dev"
        ? (env.LOGTO_COOKIE_SECRET ?? randomBytes(32).toString("base64url"))
        : required("LOGTO_COOKIE_SECRET"),
    direct,
    integration,
    signingKey: direct
      ? null
      : mode === "dev"
        ? (env.COHUB_EXECUTION_SIGNING_KEY ?? "")
        : required("COHUB_EXECUTION_SIGNING_KEY"),
  } as const;
}

export function createAuth(db: CoboDatabase, env: Environment = process.env) {
  const { mode, origin, secure, secret, oidc, signingKey, direct, integration } =
    configuration(env);
  const store = createSessionStore(db, secret, `${mode}:${origin}:${oidc?.appId ?? ""}`);
  const cookieName = secure ? "__Host-session_id" : "session_id";
  const cookie = { httpOnly: true, secure, path: "/", sameSite: "Lax" } as const;
  const callbackUrl = `${origin}/api/auth/callback`;
  const sessionId = (req: Request) =>
    parse(req.headers.get("cookie") ?? "", cookieName)[cookieName];
  const routes = new Hono();
  routes.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  routes.onError((_error, c) => c.json({ error: "unavailable" }, 503));

  routes.get("/login", async (c) => {
    const returnTo = afterLogin(c.req.query("returnTo"));
    const data = {};
    const location = oidc ? await createOidc(oidc, data).login(callbackUrl) : returnTo;
    const ttl = oidc ? 10 * 60 * 1000 : SESSION_TTL_MS;
    store.prune();
    const previous = sessionId(c.req.raw);
    const session = db.transaction(() => {
      if (previous) store.remove(previous);
      if (!oidc) registerUser(db, devProfile);
      return store.create(oidc && returnTo !== "/" ? { ...data, returnTo } : data, ttl);
    });
    setCookie(c, cookieName, session.sessionId, { ...cookie, maxAge: ttl / 1000 });
    return c.redirect(location);
  });

  routes.get("/callback", async (c) => {
    const id = sessionId(c.req.raw);
    const session = id ? store.load(id) : null;
    if (!oidc || !session?.data.signInSession) return c.json({ error: "unauthorized" }, 401);
    const client = createOidc(oidc, session.data);
    const identity = await client
      .callback(callbackUrl + new URL(c.req.url).search)
      .then(() => client.identity())
      .catch(authenticationFailure);
    if (!identity) return c.json({ error: "unauthorized" }, 401);
    const returnTo = afterLogin(session.data.returnTo);
    delete session.data.returnTo;
    const rotated = db.transaction(() => {
      const next = store.rotate(session);
      if (next) registerUser(db, identity.profile);
      return next;
    });
    if (!rotated) return c.json({ error: "unauthorized" }, 401);
    setCookie(c, cookieName, rotated.sessionId, { ...cookie, maxAge: SESSION_TTL_MS / 1000 });
    return c.redirect(returnTo);
  });

  routes.post("/logout", async (c) => {
    const source = c.req.header("origin");
    if ((source && source !== origin) || c.req.header("sec-fetch-site") === "cross-site") {
      return c.json({ error: "forbidden" }, 403);
    }
    const id = sessionId(c.req.raw);
    const session = id ? store.load(id) : null;
    if (id) store.remove(id);
    deleteCookie(c, cookieName, cookie);
    if (oidc && session?.data.refreshToken) {
      await createOidc(oidc, session.data)
        .logout()
        .catch(() => undefined);
    }
    return c.body(null, 204);
  });

  async function authenticate(id: string): Promise<Principal | null> {
    const session = store.load(id);
    if (!session) return null;
    const identity = oidc
      ? await createOidc(oidc, session.data).identity().catch(authenticationFailure)
      : { profile: devProfile, accessToken: "offline", changed: false };
    if (!identity) return null;
    if (oidc && !(identity.changed ? store.save(session) : store.isCurrent(session))) return null;
    const owner = findUser(db, identity.profile);
    return owner ? { ...owner, accessToken: identity.accessToken } : null;
  }

  const pending = new Map<string, Promise<Principal | null>>();
  async function readPrincipal(req: Request) {
    const id = sessionId(req);
    if (!id) return null;
    const current = pending.get(id);
    if (current) return current;
    const request = authenticate(id).finally(() => pending.delete(id));
    pending.set(id, request);
    return request;
  }

  return {
    mode,
    origin,
    direct,
    integration,
    routes,
    readPrincipal,
    hasSession(req: Request) {
      const id = sessionId(req);
      return !!id && store.load(id) !== null;
    },
    readExecution: (req: Request) =>
      signingKey === null ? null : readExecution(db, req, signingKey, env.COHUB_BASE_URL),
  };
}

export type Auth = ReturnType<typeof createAuth>;
