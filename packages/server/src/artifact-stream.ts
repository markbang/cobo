import { createHash } from "node:crypto";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicContent } from "./cli/content";
import { outputFilter } from "./cohub/output";
import { fail } from "./errors";
import type { Workspace } from "./service";

const maxBytes = 128 * 1024 * 1024;
let active = 0;

function reserve() {
  if (active >= 8) fail("rate_limited");
  active++;
}

async function ingest(
  ctx: Workspace,
  path: string,
  signal: AbortSignal,
  file?: FileHandle,
  limit = maxBytes,
  chunks?: Buffer[],
) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  deadline.throwIfAborted();
  const source = await ctx.space.openFile(path, deadline);
  if (!source) fail("not_found");
  const hash = createHash("sha256");
  const prefix = Buffer.alloc(12);
  let size = 0;
  await source.pipeTo(
    new WritableStream<Uint8Array>({
      async write(chunk) {
        if (size + chunk.byteLength > limit) fail("invalid_request");
        if (size < prefix.length) prefix.set(chunk.subarray(0, prefix.length - size), size);
        hash.update(chunk);
        chunks?.push(Buffer.from(chunk));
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
  return { hash: hash.digest("hex"), size, prefix };
}

export async function artifactHash(ctx: Workspace, path: string, turnId?: string) {
  reserve();
  try {
    if (ctx.feed.integration !== "agent") return (await ingest(ctx, path, ctx.signal)).hash;
    const chunks: Buffer[] = [];
    const { hash } = await ingest(ctx, path, ctx.signal, undefined, 2 * 1024 * 1024, chunks);
    const clean = outputFilter(ctx.db, ctx.userId, turnId);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
      if (/\.json$/i.test(path) && !publicContent(JSON.stringify(JSON.parse(text)), clean))
        fail("invalid_request");
    } catch {
      fail("invalid_request");
    }
    if (!text.trim() || !publicContent(text, clean)) fail("invalid_request");
    if (
      /\.html$/i.test(path) &&
      /<\s*(?:script|iframe|object|embed|base)\b|[\s/]on\w+\s*=|javascript\s*:|\bsrcdoc\s*=/i.test(
        text,
      )
    )
      fail("invalid_request");
    return hash;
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
  row: { path: string; hash: string | null },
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
    const result = await ingest(ctx, row.path, signal, file, limit);
    if (result.hash !== row.hash) fail("conflict");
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
