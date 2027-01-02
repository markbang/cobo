import { AVATAR_MAX_BYTES, AvatarMime, AvatarSlot, BotId } from "@cobo/protocol";
import { z } from "zod";
import { validateAvatar } from "../avatar-media";
import { clearAvatar, putAvatar } from "../avatar-store";
import { fail, parse } from "../errors";
import type { Workspace } from "../service";
import type { CliCall } from "./types";

const maxJson = 7 * 1024 * 1024;
export const setAvatarPayload = z.strictObject({
  slot: AvatarSlot,
  path: z.string().max(512),
  mime: AvatarMime,
  data: z
    .string()
    .min(4)
    .max(4 * Math.ceil(AVATAR_MAX_BYTES / 3)),
});
export const resetAvatarPayload = z.strictObject({ slot: AvatarSlot.optional() });

export async function avatarBody(req: Request) {
  const { body, headers } = req;
  const length = headers.get("content-length");
  if (
    !body ||
    !/^application\/json(?:;|$)/i.test(headers.get("content-type") ?? "") ||
    (length !== null && (!/^\d+$/.test(length) || Number(length) > maxJson))
  )
    fail("invalid_request");
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxJson) fail("invalid_request");
      chunks.push(value);
    }
    if (length !== null && Number(length) !== size) fail("invalid_request");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    return JSON.parse(text) as unknown;
  } catch {
    void reader.cancel().catch(() => {});
    fail("invalid_request");
  }
}

function validName(name: string, mime: AvatarMime) {
  if (
    Buffer.byteLength(name) > 255 ||
    !/^[\p{L}\p{N}_()-][\p{L}\p{N}_() .+-]*\.[a-zA-Z0-9]+$/u.test(name) ||
    name.includes("..")
  )
    return false;
  const suffix = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  if (suffix === "jpg") return mime === "image/jpeg";
  if (suffix === "png" && mime === "image/apng") return true;
  return mime.endsWith(`/${suffix}`);
}

export async function avatarCommand(ctx: Workspace, call: CliCall, root: string) {
  if (call.action === "avatar-reset") {
    const { slot } = parse(resetAvatarPayload, call.payload);
    return () => clearAvatar(ctx, slot);
  }
  const { slot, path, mime, data } = parse(setAvatarPayload, call.payload);
  const [bots, slug, folder, nonce, name, extra] = path.split("/");
  if (
    bots !== "bots" ||
    !BotId.safeParse(slug).success ||
    folder !== "deliverables" ||
    !z.uuidv4().safeParse(nonce).success ||
    !name ||
    extra !== undefined ||
    !validName(name, mime)
  )
    fail("invalid_request");
  if (slug !== ctx.botId) fail("forbidden");
  if (!path.startsWith(`${root}/`)) fail("invalid_request");
  const bytes = Buffer.from(data, "base64");
  if (bytes.byteLength > AVATAR_MAX_BYTES || bytes.toString("base64") !== data)
    fail("invalid_request");
  const type = await validateAvatar(slot, mime, bytes);
  return () => putAvatar(ctx, slot, type, bytes);
}
