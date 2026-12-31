import { createHash } from "node:crypto";
import type { CohubClient } from "@neta-art/cohub";
import { z } from "zod";
import { fail } from "../errors";

type Files = ReturnType<CohubClient["space"]>["files"];
export const maxImageBytes = 12 * 1024 * 1024;
const mimeType = z.enum(["image/png", "image/jpeg", "image/webp"]);
const image = z.object({
  type: z.literal("image"),
  source: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("base64"),
      mediaType: mimeType,
      data: z.base64().max((maxImageBytes * 4) / 3),
    }),
    z.object({ type: z.literal("url"), url: z.url({ protocol: /^https$/ }).max(8192) }),
  ]),
  meta: z
    .object({ size: z.int().positive().max(maxImageBytes), mimeType })
    .partial()
    .optional(),
});

export async function validateImage(data: Buffer, mime: string) {
  const decoder = new Bun.Image(data, { maxPixels: 24_000_000 });
  if (`image/${(await decoder.metadata()).format}` !== mimeType.parse(mime))
    fail("invalid_request");
  await decoder.resize(1, 1).png().bytes();
}

export async function importImage(files: Files, dir: string, output: unknown, signal: AbortSignal) {
  const { source, meta } = image.parse(output);
  const mime = source.type === "base64" ? source.mediaType : meta?.mimeType;
  if (!mime || (meta?.mimeType && meta.mimeType !== mime)) fail("invalid_request");
  const name = `image.${mime.slice(6)}`;
  const path = `${dir}/${name}`;
  if (await files.stat(path, { signal })) fail("conflict");
  if (source.type === "base64") {
    const data = Buffer.from(source.data, "base64");
    const size = data.length;
    if (!size || size > maxImageBytes || (meta?.size && meta.size !== size))
      fail("invalid_request");
    await validateImage(data, mime);
    const input = { path, content: source.data, encoding: "base64", exclusive: true } as const;
    const saved = await files.write(input);
    if (!saved.created || saved.path !== path || saved.size !== size) fail("conflict");
    return { path, mime, size, hash: createHash("sha256").update(data).digest("hex") };
  }
  const size = meta?.size;
  const url = new URL(source.url);
  if (!size || url.username || url.password || url.hash) fail("invalid_request");
  // Only the official import service can resolve remote media. Never fetch a model URL here.
  const id = crypto.randomUUID();
  const plan = await files.createUpload(
    {
      destination: { kind: "workspace", targetDir: dir },
      entries: [{ id, name, relativePath: name, size, mimeType: mime, downloadUrl: source.url }],
    },
    { signal },
  );
  if (
    !/^[\w-]+$/.test(plan.uploadId) ||
    plan.entries.length !== 1 ||
    plan.entries[0].id !== id ||
    plan.entries[0].downloadUrl !== source.url ||
    plan.entries[0].uploadUrl
  )
    fail("unavailable");
  const { ok, uploaded } = await files.completeUpload(plan.uploadId, { entries: [{ id }] });
  if (
    !ok ||
    uploaded.length !== 1 ||
    uploaded[0].path !== path ||
    uploaded[0].size !== size ||
    uploaded[0].created === false
  )
    fail("conflict");
  return { path, mime, size };
}
