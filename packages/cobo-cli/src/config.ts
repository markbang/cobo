declare const COBO_MOD_ORIGIN: string | undefined;

export class CliError extends Error {}

export function callbackOrigin() {
  const pinned = typeof COBO_MOD_ORIGIN === "string" ? COBO_MOD_ORIGIN : undefined;
  const origin = trustedOrigin(process.env.COBO_ORIGIN ?? pinned);
  if (pinned && origin !== pinned) throw new CliError("cobo_origin_mismatch");
  return origin;
}

export function trustedOrigin(value: string | undefined): string {
  const url = value && URL.parse(value);
  if (
    !url ||
    !/^[a-z0-9.:[\]-]+$/.test(url.host) ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) ||
    (value !== url.origin && value !== `${url.origin}/`)
  ) {
    throw new CliError("invalid_cobo_origin");
  }
  return url.origin;
}
