import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { crc32 } from "node:zlib";
import { AVATAR_MAX_BYTES, AvatarMime, type AvatarSlot } from "@cobo/protocol";
import sharp from "sharp";
import { validateAvatar } from "./avatar-media";

const stills = {
  "still.png": "image/png",
  "still.jpg": "image/jpeg",
  "still.gif": "image/gif",
  "still.webp": "image/webp",
} as const;
const motion = {
  "loop.apng": "image/apng",
  "loop.gif": "image/gif",
  "loop.webp": "image/webp",
  "loop.mp4": "video/mp4",
  "loop.webm": "video/webm",
  "vp8.webm": "video/webm",
  "boundary.mp4": "video/mp4",
  "baseline.mp4": "video/mp4",
  "main.mp4": "video/mp4",
  "poster.apng": "image/apng",
} as const;

function fixture(name: string) {
  return readFileSync(new URL(`../test/avatar-media/${name}`, import.meta.url));
}

async function reject(type: string, bytes: Uint8Array, slot: AvatarSlot = "working") {
  await expect(validateAvatar(slot, type, bytes)).rejects.toMatchObject({
    code: "invalid_request",
  });
}

for (const [name, type] of Object.entries({ ...stills, ...motion })) {
  test(`${name}: accepts only compatible slots and complete media of the declared type`, async () => {
    const bytes = fixture(name);
    expect(await validateAvatar("idle", type, bytes)).toBe(type);
    if (name in stills) expect(await validateAvatar("still", type, bytes)).toBe(type);
    else await reject(type, bytes, "still");
    await reject(type, bytes.subarray(0, 12));
    await reject(type, bytes.subarray(0, -1));
    for (const other of AvatarMime.options) {
      if (other === type || (type === "image/apng" && other === "image/png")) continue;
      await reject(other, bytes);
    }
  });
}

test("APNG with a .png MIME is canonicalized and never treated as a still", async () => {
  for (const name of ["loop.apng", "poster.apng"]) {
    const bytes = fixture(name);
    expect(bytes.indexOf("IDAT") < bytes.indexOf("fcTL")).toBe(name === "poster.apng");
    expect(await validateAvatar("thinking", "image/png", bytes)).toBe("image/apng");
    await reject("image/png", bytes, "still");
  }
});

test("rejects empty, generic, active or disguised content", async () => {
  await reject("image/png", new Uint8Array());
  for (const type of [
    "",
    "application/octet-stream",
    "image/svg+xml",
    "image/png; charset=utf-8",
    "image/jpg",
  ]) {
    await reject(type, fixture("still.png"));
  }
  for (const type of AvatarMime.options) {
    await reject(type, Buffer.from("<svg><rect/></svg>"));
    await reject(type, Buffer.from("<!doctype html><script></script>"));
  }
});

function paddedPng(length: number) {
  const source = fixture("still.png");
  const chunk = Buffer.alloc(length - source.length);
  chunk.writeUInt32BE(chunk.length - 12);
  chunk.write("paDd", 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([source.subarray(0, -12), chunk, source.subarray(-12)]);
}

test("5 MiB is inclusive for a valid PNG", async () => {
  expect(await validateAvatar("still", "image/png", paddedPng(AVATAR_MAX_BYTES))).toBe("image/png");
  await reject("image/png", paddedPng(AVATAR_MAX_BYTES + 1));
});

test("rejects overwide, overtall and excessive aggregate canvas pixels", async () => {
  const image = (width: number, height: number) =>
    sharp({ create: { width, height, channels: 3, background: "blue" } })
      .png()
      .toBuffer();
  expect(await validateAvatar("still", "image/png", await image(4096, 1))).toBe("image/png");
  await reject("image/png", await image(4097, 1));
  await reject("image/png", await image(1, 4097));
  const gif = fixture("loop.gif");
  gif.writeUInt16LE(4096, 6);
  gif.writeUInt16LE(4096, 8);
  const extraFrame = gif.subarray(gif.lastIndexOf(0x2c), -1);
  await reject("image/gif", Buffer.concat([gif.subarray(0, -1), extraFrame, gif.subarray(-1)]));
});

test("rejects truncated image data even when the original trailer remains", async () => {
  const gif = fixture("loop.gif");
  await reject("image/gif", Buffer.concat([gif.subarray(0, -6), gif.subarray(-1)]));
  const jpeg = fixture("still.jpg");
  await reject("image/jpeg", Buffer.concat([jpeg.subarray(0, -7), jpeg.subarray(-2)]));
});

test("checks PNG integrity and decodes even later frames with valid CRCs", async () => {
  const badCrc = fixture("loop.apng");
  badCrc[badCrc.indexOf("fcTL") + 12] ^= 1;
  await reject("image/png", badCrc);
  for (const name of ["IDAT", "fdAT"]) {
    const bytes = fixture("loop.apng");
    const start = bytes.indexOf(name);
    const end = start + 4 + bytes.readUInt32BE(start - 4);
    bytes.fill(0, start + 8, end);
    bytes.writeUInt32BE(crc32(bytes.subarray(start, end)), end);
    await reject("image/apng", bytes);
  }
});

for (const format of ["mp4", "webm"]) {
  test(`${format}: rejects audio tracks even with silent samples, and 11-second clips`, async () => {
    await reject(`video/${format}`, fixture(`audio.${format}`));
    await reject(`video/${format}`, fixture(`long.${format}`));
  });
}

test("rejects HEVC, 10-bit and 4:4:4 outside the portable avatar subset", async () => {
  for (const name of ["hevc.mp4", "avc10.mp4", "avc444.mp4"])
    await reject("video/mp4", fixture(name));
  for (const name of ["vp9-10.webm", "vp9-444.webm"]) await reject("video/webm", fixture(name));
  const mismatched = fixture("avc444.mp4");
  mismatched[mismatched.indexOf("avcC") + 5] = 100;
  await reject("video/mp4", mismatched);
});

test("an unknown-size WebM segment must not hide a second EBML header or segment", async () => {
  const open = fixture("vp8.webm");
  const audio = fixture("audio.webm");
  const split = audio.indexOf(Buffer.from("18538067", "hex"));
  expect(split).toBeGreaterThan(0);
  for (const extra of [audio.subarray(0, split), audio.subarray(split), audio]) {
    await reject("video/webm", Buffer.concat([open, extra]));
  }
});

test("checks WebM packet timestamps independently of advertised duration", async () => {
  const webm = fixture("long.webm");
  const duration = webm.indexOf(Buffer.from([0x44, 0x89, 0x88])) + 3;
  expect(webm.readDoubleBE(duration)).toBe(11000);
  webm.writeDoubleBE(1000, duration);
  await reject("video/webm", webm);
});

test("requires actual video samples, a keyframe and bounded video geometry", async () => {
  await reject("video/mp4", fixture("wide.mp4"));
  const disguised = fixture("loop.mp4");
  disguised.write("avif", 8);
  await reject("video/mp4", disguised);
  const mp4 = fixture("loop.mp4");
  mp4.fill(0, mp4.indexOf("mdat") + 4, mp4.indexOf("moov") - 4);
  await reject("video/mp4", mp4);
  const webm = fixture("loop.webm");
  const start = webm.indexOf(Buffer.from([0x82, 0x49, 0x83, 0x42]));
  webm[start] = 0x86;
  await reject("video/webm", webm);
  webm[start] = 0x82;
  webm[start + 1] = 0;
  await reject("video/webm", webm);
});
