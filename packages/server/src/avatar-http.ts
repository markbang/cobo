import { AVATAR_MAX_BYTES, AvatarMime } from "@cobo/protocol";
import type { Auth } from "./auth";
import { fail, parse } from "./errors";
import { checkWriteKey } from "./write-receipts";

export async function avatarPrincipal(auth: Auth, req: Request) {
  const write = req.method === "PUT" || req.method === "DELETE";
  const origin = req.headers.get("origin");
  const site = req.headers.get("sec-fetch-site");
  if ((write || origin !== null) && origin !== auth.origin) fail("forbidden");
  if (site !== null && site !== "same-origin" && (write || site !== "none")) fail("forbidden");
  const principal = await auth.readPrincipal(req);
  if (!principal) fail("unauthorized");
  if (write && req.headers.get("x-cobo-avatar-owner") !== principal.userId) fail("forbidden");
  checkWriteKey(req, principal.userId, false);
  if (new URL(req.url).search || (req.method === "DELETE" && req.body)) fail("invalid_request");
  return principal;
}

export async function readAvatarBody(req: Request) {
  const mime = parse(AvatarMime, req.headers.get("content-type"));
  const length = req.headers.get("content-length");
  const limit = length === null ? AVATAR_MAX_BYTES : Number(length);
  if (
    !req.body ||
    req.headers.has("content-encoding") ||
    (length !== null && !/^\d+$/.test(length)) ||
    limit < 1 ||
    limit > AVATAR_MAX_BYTES
  )
    fail("invalid_request");

  const bytes = new Uint8Array(limit);
  let size = 0;
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(30_000)]);
  await req.body
    .pipeTo(
      new WritableStream<Uint8Array>({
        write(chunk) {
          if (size + chunk.byteLength > limit) fail("invalid_request");
          bytes.set(chunk, size);
          size += chunk.byteLength;
        },
      }),
      { signal },
    )
    .catch(() => fail("invalid_request"));
  if (!size || (length !== null && size !== limit)) fail("invalid_request");
  return { mime, bytes: bytes.subarray(0, size) };
}

function byteRange(range: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
  if (!match) return;
  const [, first, last] = match;
  const start = first ? Number(first) : Math.max(0, size - Number(last));
  const end = first && last ? Math.min(size - 1, Number(last)) : size - 1;
  if (start <= end) return { start, end };
}

export function avatarResponse(req: Request, media: { mime: AvatarMime; bytes: Uint8Array }) {
  const { bytes, mime } = media;
  const size = bytes.byteLength;
  const headers = new Headers({
    "Cache-Control": "private, no-store",
    "Content-Security-Policy":
      "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Type": mime,
    "Accept-Ranges": "bytes",
  });
  const range = req.headers.get("range");
  if (req.method === "GET" && range !== null && !req.headers.has("if-range")) {
    const span = byteRange(range, size);
    if (!span) {
      headers.set("Content-Range", `bytes */${size}`);
      headers.set("Content-Length", "0");
      return new Response(null, { status: 416, headers });
    }
    const { start, end } = span;
    headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
    headers.set("Content-Length", String(end - start + 1));
    return new Response(bytes.slice(start, end + 1), { status: 206, headers });
  }
  headers.set("Content-Length", String(size));
  return new Response(req.method === "HEAD" ? null : bytes.slice(), { headers });
}
