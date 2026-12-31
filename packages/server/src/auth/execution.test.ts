import { expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { assistants, openDatabase, users } from "../db";
import { cohubClientFromExecutionRequest, createAuth, verifyExecutionGrant } from "./index";

const key = randomBytes(32).toString("hex");
const now = Math.floor(Date.now() / 1000);
const payload = {
  spaceId: "space-1",
  actorUserId: "actor",
  sessionId: "thread",
  turnId: "turn",
  source: "turn",
  scopes: ["space.view", "file.view", "session.view", "session.prompt.fullaccess"],
  iat: now,
  exp: now + 120,
};
function sign(claims: Record<string, unknown>, alg = "HS256") {
  const body = [{ typ: "JWT", alg }, claims]
    .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
    .join(".");
  return body + "." + createHmac("sha256", key).update(body).digest("base64url");
}
const request = (token: string) =>
  new Request("https://example.test/api/internal/agent/decision", {
    headers: { authorization: `Bearer ${token}` },
  });

test("execution JWT signature, exact framing, required claims and expiry are validated before issuing a client", () => {
  const token = sign(payload);
  expect(verifyExecutionGrant(token, key, now)).toEqual(payload);
  expect(verifyExecutionGrant(token, key, payload.exp)).toBeNull();
  expect(verifyExecutionGrant(token, key + "x", now)).toBeNull();
  expect(verifyExecutionGrant(token, "", now)).toBeNull();
  for (const invalid of [
    "x",
    token + ".extra",
    sign(payload, "none"),
    sign({ ...payload, source: "" }),
    sign({ ...payload, source: " turn" }),
    sign({ ...payload, actorUserId: null }),
    sign({ ...payload, actorUserId: "actor " }),
    sign({ ...payload, sessionId: "" }),
    sign({ ...payload, turnId: " " }),
    sign({ ...payload, spaceId: "" }),
    sign({ ...payload, scopes: "file.view" }),
    sign({ ...payload, exp: now }),
    sign({ ...payload, exp: payload.exp * 1000 }),
    sign({ ...payload, iat: undefined }),
  ]) {
    expect(verifyExecutionGrant(invalid, key, now)).toBeNull();
    expect(cohubClientFromExecutionRequest(request(invalid), key)).toBeUndefined();
  }
});

test("the verifier and SDK factory reject unsupported sources, insufficient scopes and partial grants", () => {
  const scopes = ["space.view", "file.view"];
  const hook = { ...payload, source: "hook", sessionId: null, turnId: null, scopes };
  expect(verifyExecutionGrant(sign(hook), key, now)).toEqual(hook);
  for (const claims of [
    { ...payload, source: "agent" },
    { ...hook, source: "space_hook" },
    { ...hook, source: "turn", scopes: payload.scopes },
    { ...hook, scopes: undefined },
    { ...hook, scopes: [] },
    { ...hook, scopes: ["files:read"] },
    { ...hook, scopes: ["space.view", "file.view.filtered"] },
    { ...hook, scopes: ["file.view"] },
    { ...payload, scopes },
    { ...payload, source: "hook", scopes },
    { ...payload, turnId: null },
    { ...payload, source: "hook", sessionId: null },
    ...payload.scopes.map((missing) => ({
      ...payload,
      scopes: payload.scopes.filter((scope) => scope !== missing),
    })),
  ]) {
    const token = sign(claims);
    expect(verifyExecutionGrant(token, key, now)).toBeNull();
    expect(cohubClientFromExecutionRequest(request(token), key)).toBeUndefined();
  }
});

test("timestamps are integer seconds, with 60s issue skew but no activation or expiry grace", () => {
  const check = (claims: object) => verifyExecutionGrant(sign({ ...payload, ...claims }), key, now);
  expect(check({ iat: now + 60 })).not.toBeNull();
  expect(check({ exp: now + 365 * 86400 })).not.toBeNull();
  expect(check({ iat: now + 61 })).toBeNull();
  expect(check({ iat: now + 1, exp: now + 1 })).toBeNull();
  expect(check({ nbf: now + 1 })).toBeNull();
  expect(check({ nbf: now, exp: now + 1 })).not.toBeNull();
  expect(check({ exp: now + 0.5 })).toBeNull();
  expect(check({ iat: now - 60, exp: now })).toBeNull();
});

test("the SDK forwards exactly the verified execution credential, with no browser or fallback credentials", async () => {
  const token = sign(payload);
  const client = cohubClientFromExecutionRequest(request(token), key, "https://example.test")!;
  const headers: (string | null)[] = [];
  const transport: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      headers.push(new Request(input, init).headers.get("authorization"));
      return Response.json({ id: payload.spaceId });
    },
    { preconnect: fetch.preconnect },
  );
  try {
    await client.spaces.get(payload.spaceId, transport);
    expect(headers).toEqual([`Bearer ${token}`]);
  } finally {
    client.dispose();
  }
});

test("callbacks must match both the authenticated actor and its assigned workspace", async () => {
  const db = openDatabase(":memory:");
  try {
    db.insert(users)
      .values({ id: "product", logtoSub: "sub", cohubUserId: "actor", displayName: "Sam" })
      .run();
    db.insert(assistants).values({ userId: "product", cohubSpaceId: payload.spaceId }).run();
    const auth = createAuth(db, {
      COBO_AUTH_MODE: "dev",
      NODE_ENV: "test",
      COHUB_EXECUTION_SIGNING_KEY: key,
    });
    expect(auth.readExecution(request(sign({ ...payload, spaceId: "another" })))).toBeNull();
    expect(auth.readExecution(request(sign({ ...payload, actorUserId: "sub" })))).toBeNull();
    expect(auth.readExecution(request(sign({ ...payload, actorUserId: null })))).toBeNull();
    const req = request(sign(payload));
    expect(await auth.readPrincipal(req)).toBeNull();
    const execution = auth.readExecution(req)!;
    expect(execution).toMatchObject({ userId: "product", cohubUserId: "actor", grant: payload });
    execution.client.dispose();
  } finally {
    db.$client.close();
  }
});
