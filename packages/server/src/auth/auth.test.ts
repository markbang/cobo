import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { Hono } from "hono";
import { logtoSessions, openDatabase, type CoboDatabase } from "../db";
import { createAuth, readViewer, updatePreferences } from "./index";

let db: CoboDatabase;
const production = {
  NODE_ENV: "production",
  COBO_ORIGIN: "https://app.example.test",
  LOGTO_APP_ID: "app-id",
  LOGTO_APP_SECRET: randomBytes(32).toString("hex"),
  LOGTO_COOKIE_SECRET: randomBytes(32).toString("hex"),
  COHUB_EXECUTION_SIGNING_KEY: randomBytes(32).toString("hex"),
};
const dev = { ...production, NODE_ENV: "test", COBO_AUTH_MODE: "dev" };
const cookieOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0];
const withCookie = (cookie: string) => new Request(production.COBO_ORIGIN, { headers: { cookie } });

beforeEach(() => {
  db = openDatabase(":memory:");
});
afterEach(() => db.$client.close());

test("dev login requires explicit mode and a local runtime, production fails closed on configuration errors", () => {
  for (const NODE_ENV of [undefined, "production", "staging"]) {
    expect(() => createAuth(db, { ...dev, NODE_ENV })).toThrow("COBO_AUTH_MODE");
  }
  expect(() => createAuth(db, { NODE_ENV: "test" })).toThrow("COBO_ORIGIN");
  for (const name of [
    "COBO_ORIGIN",
    "LOGTO_APP_ID",
    "LOGTO_APP_SECRET",
    "LOGTO_COOKIE_SECRET",
    "COHUB_EXECUTION_SIGNING_KEY",
  ]) {
    expect(() => createAuth(db, { ...production, [name]: "" })).toThrow(name);
  }
  expect(() => createAuth(db, { ...production, COBO_ORIGIN: "http://example.test" })).toThrow(
    "COBO_ORIGIN",
  );
});

test("offline auth defaults to the Vite origin and respects an explicit origin", () => {
  const local = { NODE_ENV: "development", COBO_AUTH_MODE: "dev" };
  expect(createAuth(db, local).origin).toBe("http://127.0.0.1:5173");
  const origin = "http://localhost:5173";
  expect(createAuth(db, { ...local, COBO_ORIGIN: origin }).origin).toBe(origin);
});

test("login accepts only literal work paths and preserves the query", async () => {
  const app = createAuth(db, dev).routes;
  const target = `/w/${crypto.randomUUID()}?embed=1&lang=zh-CN&value=a%2Fb`;
  const login = async (path: string) =>
    (await app.request(`/login?returnTo=${encodeURIComponent(path)}`)).headers.get("location");
  expect(await login(target)).toBe(target);
  for (const path of [
    `https://outside.test${target}`,
    `//outside.test${target}`,
    "/api/auth/login",
    "/w/user/../api",
    "/w/%75ser/project/title",
    "/w/user/project/title#other",
    "/w/user/project/title?x=\r\nHeader: value",
  ]) {
    expect(await login(path)).toBe("/");
  }
});

test("offline login uses only a revocable opaque session; user and preferences survive logout", async () => {
  const auth = createAuth(db, dev);
  const app = new Hono().route("/api/auth", auth.routes);
  expect(await auth.readPrincipal(withCookie("session_id=forged"))).toBeNull();
  const login = await app.request("/api/auth/login");
  expect(login.status).toBe(302);
  expect(login.headers.get("location")).toBe("/");
  expect(login.headers.get("set-cookie")).toMatch(
    /^__Host-session_id=[a-f0-9-]{36};.*HttpOnly.*Secure.*SameSite=Lax/,
  );
  const cookie = cookieOf(login);
  const req = withCookie(cookie);
  const principal = (await auth.readPrincipal(req))!;
  expect(principal.cohubUserId).toBe("offline-user");
  expect(auth.readExecution(req)).toBeNull();
  expect(await createAuth(db, production).readPrincipal(req)).toBeNull();
  const updated = updatePreferences(db, principal.userId, {
    locale: "en",
    theme: "dark",
    notifications: false,
  });
  expect(updated).toEqual({
    id: principal.userId,
    displayName: "Alex",
    preferences: { locale: "en", theme: "dark", notifications: false },
  });
  const blocked = await app.request("/api/auth/logout", {
    method: "POST",
    headers: { cookie, origin: "https://another.test" },
  });
  expect(blocked.status).toBe(403);
  const logout = await app.request("/api/auth/logout", { method: "POST", headers: { cookie } });
  expect(logout.status).toBe(204);
  expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
  expect(await auth.readPrincipal(req)).toBeNull();
  const next = cookieOf(await app.request("/api/auth/login"));
  expect(next).not.toBe(cookie);
  expect(await auth.readPrincipal(withCookie(next))).toEqual(principal);
  expect(readViewer(db, principal.userId)).toEqual(updated);
});

test("real Logto SDK performs PKCE, state and ID verification, resource exchange, rotation and revocation offline", async () => {
  const issuer = "https://auth.neta.art/oidc";
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const iat = Math.floor(Date.now() / 1000);
  const token = (claims: object) => {
    const body = [
      { alg: "ES256" },
      { sub: "logto-id", iss: issuer, iat, exp: iat + 3600, ...claims },
    ]
      .map((item) => Buffer.from(JSON.stringify(item)).toString("base64url"))
      .join(".");
    return (
      body +
      "." +
      sign("sha256", Buffer.from(body), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString(
        "base64url",
      )
    );
  };
  const access = token({ aud: "https://api.talesofai", talesofai_uuid: "cohub-id" });
  const jwks = { keys: [publicKey.export({ format: "jwk" })] };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(jwks) });
  const exchanges: URLSearchParams[] = [];
  let revoked = false;
  const transport: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = request.url;
      if (url === `${issuer}/.well-known/openid-configuration`)
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/auth`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: server.url.href,
          revocation_endpoint: `${issuer}/revoke`,
          end_session_endpoint: `${issuer}/logout`,
        });
      if (url === server.url.href) return Response.json(jwks);
      const body = new URLSearchParams(await request.text());
      if (url === `${issuer}/revoke`) {
        revoked = body.get("token") === "rotated";
        return new Response(null, { status: 204 });
      }
      if (
        url !== `${issuer}/token` ||
        !request.headers.get("authorization")?.startsWith("Basic ")
      ) {
        throw new Error("Unexpected Logto transport");
      }
      if (body.get("code") === "unavailable") throw new Error("Transport interrupted");
      const aud = body.get("code") === "mismatch" ? "another-app" : production.LOGTO_APP_ID;
      exchanges.push(body);
      const refresh = body.get("grant_type") === "refresh_token";
      return Response.json({
        ...(refresh ? {} : { id_token: token({ aud, name: "Pat" }) }),
        access_token: refresh ? access : "initial",
        refresh_token: refresh ? "rotated" : "first",
        expires_in: 3600,
        scope: "openid profile",
        token_type: "Bearer",
      });
    },
    { preconnect: fetch.preconnect },
  );
  const mock = spyOn(globalThis, "fetch").mockImplementation(transport);
  try {
    const auth = createAuth(db, production);
    const app = new Hono().route("/api/auth", auth.routes);
    const target = "/w/user/project/title?lang=en&next=1";
    const login = await app.request(`/api/auth/login?returnTo=${encodeURIComponent(target)}`);
    expect(login.status).toBe(302);
    expect(login.headers.get("location")).not.toContain("project");
    const pending = cookieOf(login);
    expect(await auth.readPrincipal(withCookie(pending))).toBeNull();
    const authUrl = new URL(login.headers.get("location")!);
    const params = authUrl.searchParams;
    expect(params.get("redirect_uri")).toBe(`${production.COBO_ORIGIN}/api/auth/callback`);
    expect(params.get("scope")?.split(" ").sort()).toEqual([
      "email",
      "offline_access",
      "openid",
      "profile",
    ]);
    expect(params.get("resource")).toBe("https://api.talesofai");
    expect(params.get("code_challenge_method")).toBe("S256");
    const callback = (state: string, code = "test") =>
      app.request(`/api/auth/callback?code=${code}&state=${state}`, {
        headers: { cookie: pending },
      });
    expect((await callback("wrong-state")).status).toBe(401);
    expect(exchanges).toHaveLength(0);
    const state = params.get("state")!;
    expect((await callback(state, "unavailable")).status).toBe(503);
    expect((await callback(state, "mismatch")).status).toBe(401);
    expect(await auth.readPrincipal(withCookie(pending))).toBeNull();
    const response = await callback(state);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(target);
    expect(exchanges[1].get("code_verifier")).toBeTruthy();
    expect(exchanges[2].get("resource")).toBe("https://api.talesofai");
    const cookie = cookieOf(response);
    expect(cookie).not.toBe(pending);
    expect((await callback(params.get("state")!)).status).toBe(401);
    const principal = (await auth.readPrincipal(withCookie(cookie)))!;
    expect(principal).toMatchObject({ accessToken: access, cohubUserId: "cohub-id" });
    expect(readViewer(db, principal.userId)).toMatchObject({ displayName: "Pat" });
    expect(db.select().from(logtoSessions).get()?.data).not.toContain(access);
    expect(
      (await app.request("/api/auth/logout", { method: "POST", headers: { cookie } })).status,
    ).toBe(204);
    expect(revoked).toBe(true);
    expect(await auth.readPrincipal(withCookie(cookie))).toBeNull();
  } finally {
    mock.mockRestore();
    await server.stop(true);
  }
});
