import { AVATAR_MAX_BYTES, AvatarMime, AvatarSlot } from "@cobo/protocol";
import sharp from "sharp";
import { imageMatches } from "./artifact-stream";
import { pngAnimation } from "./avatar-png";
import { checkVideo } from "./avatar-video";
import { fail } from "./errors";

const maxPixels = 32 * 1024 * 1024;

function frameLimit(width: number, height: number) {
  if (!width || !height || width > 4096 || height > 4096) fail("invalid_request");
  return Math.min(600, Math.floor(maxPixels / (width * height)));
}

// GIF decoders may salvage a partial final frame or ignore the logical canvas.
function gifPages(bytes: Buffer) {
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  const limit = frameLimit(width, height);
  const paletteSize = (flags: number) => (flags & 0x80 ? 6 << (flags & 7) : 0);
  let offset = 13 + paletteSize(bytes[10]);
  let pages = 0;
  while (offset < bytes.length - 1) {
    const block = bytes[offset++];
    if (block === 0x2c) {
      const w = bytes.readUInt16LE(offset + 4);
      const h = bytes.readUInt16LE(offset + 6);
      if (
        ++pages > limit ||
        !w ||
        !h ||
        bytes.readUInt16LE(offset) + w > width ||
        bytes.readUInt16LE(offset + 2) + h > height
      )
        fail("invalid_request");
      offset += 10 + paletteSize(bytes[offset + 8]);
    } else if (block === 0x21) {
      offset++;
    } else fail("invalid_request");
    while (bytes.readUInt8(offset)) offset += bytes[offset] + 1;
    offset++;
  }
  if (!pages || offset !== bytes.length - 1 || bytes[offset] !== 0x3b) fail("invalid_request");
  return pages;
}

function decoder(bytes: Buffer) {
  return sharp(bytes, { animated: true, failOn: "warning", limitInputPixels: maxPixels });
}

async function decode(image: ReturnType<typeof decoder>) {
  await image.resize(1, 1, { fit: "fill", fastShrinkOnLoad: false }).raw().toBuffer();
}

async function checkImage(still: boolean, type: AvatarMime, bytes: Buffer): Promise<AvatarMime> {
  const mime = type === "image/apng" ? "image/png" : type;
  if (!imageMatches(mime, bytes)) fail("invalid_request");
  if (mime === "image/jpeg" && bytes.readUInt16BE(bytes.length - 2) !== 0xffd9)
    fail("invalid_request");
  const expected = mime === "image/gif" ? gifPages(bytes) : undefined;
  if (mime === "image/webp") {
    if (bytes.readUInt32LE(4) + 8 !== bytes.length) fail("invalid_request");
    if (still && bytes.toString("latin1", 12, 16) === "VP8X" && bytes[20] & 2)
      fail("invalid_request");
  }

  const image = decoder(bytes);
  const { format, width, height, pageHeight = height, pages = 1 } = await image.metadata();
  const limit = frameLimit(width, pageHeight);
  if (`image/${format}` !== mime || pages > limit || (still && pages !== 1))
    fail("invalid_request");
  if (expected !== undefined && pages !== expected) fail("invalid_request");

  const frames = mime === "image/png" ? pngAnimation(bytes, still ? 0 : limit) : undefined;
  if (frames && frames.length + 1 > limit) fail("invalid_request");
  if (!frames && type === "image/apng") fail("invalid_request");
  // JPEG shrink-on-load can skip damaged scan data.
  if (format === "jpeg") await image.stats();
  else await decode(image);
  if (!frames) return type;
  for (const frame of frames) await decode(decoder(frame));
  return "image/apng";
}

export async function validateAvatar(
  slot: AvatarSlot,
  mime: string,
  bytes: Uint8Array,
): Promise<AvatarMime> {
  if (!bytes.byteLength || bytes.byteLength > AVATAR_MAX_BYTES) fail("invalid_request");
  try {
    const still = AvatarSlot.parse(slot) === "still";
    const type = AvatarMime.parse(mime);
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (type === "video/webm" || type === "video/mp4") {
      if (still) fail("invalid_request");
      await checkVideo(type, buffer);
      return type;
    }
    return await checkImage(still, type, buffer);
  } catch {
    fail("invalid_request");
  }
}
