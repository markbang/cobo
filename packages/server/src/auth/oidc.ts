import LogtoClient, {
  decodeAccessToken,
  LogtoClientError,
  LogtoError,
  OidcError,
  type SessionData,
} from "@logto/node";
import type { Profile } from "./users";

const resource = "https://api.talesofai";

type Credentials = { appId: string; appSecret: string };

export function authenticationFailure(error: unknown) {
  if (error instanceof LogtoClientError || error instanceof LogtoError) return null;
  if (error instanceof OidcError && ["invalid_grant", "access_denied"].includes(error.error))
    return null;
  if (error instanceof Error && (error.name.startsWith("JWT") || error.name.startsWith("JWS")))
    return null;
  throw new Error("Identity provider unavailable");
}

export function createOidc(credentials: Credentials, data: SessionData) {
  let location: string | undefined;
  let changed = false;
  const client = new LogtoClient(
    {
      ...credentials,
      endpoint: "https://auth.neta.art/",
      resources: [resource],
      scopes: ["openid", "offline_access", "profile", "email"],
      requestTimeoutMs: 10000,
    },
    {
      navigate(url) {
        location = url;
      },
      storage: {
        async getItem(key) {
          return data[key] ?? null;
        },
        async setItem(key, value) {
          data[key] = value;
          changed = true;
        },
        async removeItem(key) {
          delete data[key];
          changed = true;
        },
      },
    },
  );

  return {
    async login(redirectUri: string) {
      await client.signIn({ redirectUri });
      if (!location || !data.signInSession) throw new Error("Logto login did not start");
      return location;
    },
    async callback(url: string) {
      await client.handleSignInCallback(url);
    },
    async identity() {
      if (!(await client.isAuthenticated())) return null;
      const accessToken = await client.getAccessToken(resource);
      const claims = await client.getIdTokenClaims();
      const token = decodeAccessToken(accessToken);
      if (!claims.sub || (token.sub && token.sub !== claims.sub)) return null;
      if (typeof token.talesofai_uuid !== "string" || !token.talesofai_uuid.trim()) return null;
      const profile: Profile = {
        logtoSub: claims.sub,
        cohubUserId: token.talesofai_uuid.trim(),
        displayName: (claims.name?.trim() || claims.username?.trim() || "Cobo").slice(0, 256),
        email: claims.email ?? null,
        avatarUrl: claims.picture ?? null,
      };
      return { accessToken, profile, changed };
    },
    async logout() {
      await client.signOut();
    },
  };
}
