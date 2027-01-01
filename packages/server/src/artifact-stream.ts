import { createHash } from "node:crypto";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { none } from "stream-chain/core";
import { jsonParser, type TokenSource } from "stream-json/core/parser.js";
import { stringer } from "stream-json/core/stringer.js";
import { publicContent } from "./cli/content";
import { textMimes } from "./cohub/delivery";
import { outputFilter } from "./cohub/output";
import { fail } from "./errors";
import type { Workspace } from "./service";

const maxBytes = 128 * 1024 * 1024;
const jsonChunkSize = 16 * 1024;
const windowSize = 128 * 1024;
const overlap = 16 * 1024;
let active = 0;

function reserve() {
  if (active >= 8) fail("rate_limited");
  active++;
}

async function ingest(
  ctx: Workspace,
  path: string,
  signal: AbortSignal,
  {
    file,
    limit = maxBytes,
    inspect,
  }: {
    file?: FileHandle;
    limit?: number;
    inspect?: (chunk: Uint8Array) => void;
  } = {},
) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  deadline.throwIfAborted();
  const source = await ctx.space.openFile(path, deadline);
  if (!source) fail("not_found");
  const hash = createHash("sha256");
  const prefix = Buffer.alloc(32);
  let size = 0;
  await source.pipeTo(
    new WritableStream<Uint8Array>({
      async write(chunk) {
        if (size + chunk.byteLength > limit) fail("invalid_request");
        if (size < prefix.length) prefix.set(chunk.subarray(0, prefix.length - size), size);
        hash.update(chunk);
        inspect?.(chunk);
        if (file) {
          let offset = 0;
          while (offset < chunk.byteLength) {
            deadline.throwIfAborted();
            const { bytesWritten } = await file.write(
              chunk,
              offset,
              chunk.byteLength - offset,
              size + offset,
            );
            if (!bytesWritten) fail("unavailable");
            offset += bytesWritten;
          }
        }
        size += chunk.byteLength;
      },
    }),
    { signal: deadline },
  );
  deadline.throwIfAborted();
  return { hash: hash.digest("hex"), size, prefix: prefix.subarray(0, size) };
}

export function imageMatches(mime: string, prefix: Buffer) {
  const signature = prefix.toString("latin1", 0, 12);
  switch (mime) {
    case "image/png":
      return signature.startsWith("\x89PNG\r\n\x1a\n");
    case "image/jpeg":
      return signature.startsWith("\xff\xd8\xff");
    case "image/gif":
      return /^GIF8[79]a/.test(signature);
    case "image/webp":
      return signature.startsWith("RIFF") && signature.slice(8) === "WEBP";
    default:
      return false;
  }
}

function binaryMatches(mime: string, prefix: Buffer, trailer?: Buffer) {
  const signature = prefix.toString("latin1");
  switch (mime) {
    case "application/zip":
      return signature.startsWith("PK\x05\x06") || signature.startsWith("PK\x03\x04");
    case "application/vnd.android.package-archive":
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
    case "application/vnd.openxmlformats-officedocument.presentationml.presentation":
      return signature.startsWith("PK\x03\x04");
    case "application/gzip":
      return signature.startsWith("\x1f\x8b\x08");
    case "application/x-apple-diskimage":
      return trailer?.toString("latin1", 0, 4) === "koly";
    case "application/vnd.microsoft.portable-executable":
      return signature.startsWith("MZ");
    case "application/x-msi":
    case "application/msword":
    case "application/vnd.ms-excel":
    case "application/vnd.ms-powerpoint":
      return signature.startsWith("\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1");
    case "application/vnd.debian.binary-package":
      return signature.startsWith("!<arch>\ndebian-binary");
    case "application/x-appimage":
      return (
        signature.startsWith("\x7fELF") &&
        signature.startsWith("AI", 8) &&
        (prefix[10] === 1 || prefix[10] === 2)
      );
    case "application/pdf":
      return signature.startsWith("%PDF-");
    default:
      return imageMatches(mime, prefix);
  }
}

async function inspectBinary(ctx: Workspace, path: string, mime: string) {
  // UDIF stores its signature in the last 512 bytes, not the header.
  const trailer = mime === "application/x-apple-diskimage" ? Buffer.alloc(512) : undefined;
  const { hash, size, prefix } = await ingest(ctx, path, ctx.signal, {
    inspect(chunk) {
      if (!trailer) return;
      const tail = chunk.subarray(-trailer.length);
      trailer.copyWithin(0, tail.length);
      trailer.set(tail, trailer.length - tail.length);
    },
  });
  if (!binaryMatches(mime, prefix, trailer)) fail("invalid_request");
  return { hash, size };
}

function privacyTail(text: string) {
  // Keep context across reads, even for a command split by a long whitespace run.
  // Prefer a word boundary to avoid cutting a URL or a surrogate pair in half.
  const compact = text.replace(/\s+/gu, " ");
  const at = compact.length - overlap;
  if (at <= 0) return compact;
  const space = compact.lastIndexOf(" ", at);
  if (space >= 0 && at - space <= overlap) return compact.slice(space);
  return compact.slice(at - (compact.codePointAt(at - 1)! > 0xffff ? 1 : 0));
}

function normalizedJson() {
  // Stream keys and scalar values too. The parser's Flushable type omits its EOF sentinel.
  const parse = jsonParser({ packValues: false }) as (
    chunk: string | typeof none,
  ) => ReturnType<TokenSource>;
  const stringify = stringer();
  return (chunk: string | typeof none) => {
    const tokens = parse(chunk);
    if (tokens === none) return "";
    let result = "";
    for (const token of tokens.values) {
      const part = stringify(token);
      if (part !== none) result += part;
    }
    return result;
  };
}

async function inspectText(ctx: Workspace, path: string, mime: string, turnId: string) {
  const clean = outputFilter(ctx.db, ctx.userId, turnId);
  const json = mime === "application/json" ? normalizedJson() : undefined;
  const chunkSize = json ? jsonChunkSize : windowSize;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let raw = "";
  let normalized = "";
  let hasContent = false;

  function validate(text: string) {
    if (!publicContent(text, clean)) fail("invalid_request");
    if (
      mime === "text/html" &&
      /<\s*(?:script|iframe|object|embed|base)\b|[\s/]on\w+\s*=|javascript\s*:|\bsrcdoc\s*=/i.test(
        text,
      )
    )
      fail("invalid_request");
    if (text.trim()) hasContent = true;
    return privacyTail(text);
  }

  const { hash, size } = await ingest(ctx, path, ctx.signal, {
    inspect(chunk) {
      for (let i = 0; i < chunk.length; i += chunkSize) {
        try {
          const text = decoder.decode(chunk.subarray(i, i + chunkSize), { stream: true });
          raw += text;
          if (json) normalized += json(text);
        } catch {
          fail("invalid_request");
        }
        if (raw.length >= windowSize) raw = validate(raw);
        if (normalized.length >= windowSize) normalized = validate(normalized);
      }
    },
  });
  try {
    const tail = decoder.decode();
    raw += tail;
    if (json) normalized += json(tail) + json(none);
  } catch {
    fail("invalid_request");
  }
  validate(raw);
  if (json) validate(normalized);
  if (!hasContent) fail("invalid_request");
  return { hash, size };
}

export async function inspectArtifact(ctx: Workspace, path: string, mime: string, turnId: string) {
  reserve();
  try {
    if (ctx.feed.integration !== "agent")
      return { hash: (await ingest(ctx, path, ctx.signal)).hash };
    return textMimes.has(mime)
      ? await inspectText(ctx, path, mime, turnId)
      : await inspectBinary(ctx, path, mime);
  } finally {
    active--;
  }
}

function body(file: FileHandle, size: number, signal: AbortSignal, release: () => Promise<void>) {
  let offset = 0;
  let closed = false;
  let abort: () => void;
  function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", abort);
    return release();
  }
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        abort = () => {
          controller.error(signal.reason);
          void close();
        };
        signal.addEventListener("abort", abort, { once: true });
      },
      async pull(controller) {
        try {
          const chunk = new Uint8Array(Math.min(64 * 1024, size - offset));
          const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
          if (closed) return;
          if (!bytesRead) fail("unavailable");
          offset += bytesRead;
          controller.enqueue(chunk.subarray(0, bytesRead));
          if (offset === size) {
            controller.close();
            await close();
          }
        } catch {
          controller.error(new Error("File unavailable"));
          await close();
        }
      },
      cancel: close,
    },
    { highWaterMark: 0 },
  );
}

export async function verifiedArtifact(
  ctx: Workspace,
  row: { path: string; hash: string | null; size: number | null },
  request: Request,
  limit: number | undefined,
  headers: (prefix: Buffer) => Headers,
) {
  reserve();
  let file: FileHandle | undefined;
  let released = false;
  async function release() {
    if (released) return;
    released = true;
    await file?.close().catch(() => {});
    active--;
  }
  try {
    // An unlinked private snapshot outlives the SDK client but never exposes unverified bytes.
    const path = join(tmpdir(), `cobo-${crypto.randomUUID()}`);
    file = await open(path, "wx+", 0o600);
    await unlink(path);
    const signal = AbortSignal.any([ctx.signal, request.signal, AbortSignal.timeout(300_000)]);
    const result = await ingest(ctx, row.path, signal, { file, limit });
    if (result.hash !== row.hash || (row.size !== null && row.size !== result.size))
      fail("conflict");
    const values = headers(result.prefix);
    values.set("Content-Length", String(result.size));
    if (request.method === "HEAD" || !result.size) {
      await release();
      return new Response(null, { headers: values });
    }
    return new Response(body(file, result.size, signal, release), { headers: values });
  } catch (error) {
    await release();
    throw error;
  }
}
