import { crc32 } from "node:zlib";
import { fail } from "./errors";

function chunk(name: string, data: Buffer) {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length);
  bytes.write(name, 4);
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

// libpng decodes only the default image. Present each additional APNG frame as a standalone PNG.
export function pngAnimation(bytes: Buffer, limit: number) {
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString("latin1", 12, 16) !== "IHDR")
    fail("invalid_request");
  const header = bytes.subarray(16, 29);
  const width = header.readUInt32BE();
  const height = header.readUInt32BE(4);
  const palette: Buffer[] = [];
  const frames: Buffer[] = [];
  let count = 0;
  let controls = 0;
  let sequence = 0;
  let hasDefault = false;
  let frame: Buffer[] | undefined;
  let chunks = 0;

  function finishFrame() {
    if (!frame) return;
    if (frame.length === 2 + palette.length) fail("invalid_request");
    frames.push(Buffer.concat([...frame, bytes.subarray(-12)]));
  }

  for (let start = 8; start < bytes.length;) {
    const size = bytes.readUInt32BE(start);
    const end = start + 12 + size;
    if (
      ++chunks > 8192 ||
      end > bytes.length ||
      crc32(bytes.subarray(start + 4, end - 4)) !== bytes.readUInt32BE(end - 4)
    )
      fail("invalid_request");
    const name = bytes.toString("latin1", start + 4, start + 8);
    const data = bytes.subarray(start + 8, end - 4);
    switch (name) {
      case "PLTE":
      case "tRNS":
        if (hasDefault || size > 768 || palette.length >= 2) fail("invalid_request");
        palette.push(bytes.subarray(start, end));
        break;
      case "acTL":
        if (count || hasDefault || size !== 8) fail("invalid_request");
        count = data.readUInt32BE();
        if (!count || count > limit) fail("invalid_request");
        break;
      case "fcTL": {
        if (++controls > count || size !== 26 || data.readUInt32BE() !== sequence++)
          fail("invalid_request");
        const w = data.readUInt32BE(4);
        const h = data.readUInt32BE(8);
        if (
          !w ||
          !h ||
          w + data.readUInt32BE(12) > width ||
          h + data.readUInt32BE(16) > height ||
          data[24] > 2 ||
          data[25] > 1
        )
          fail("invalid_request");
        if (!hasDefault) {
          if (controls !== 1 || w !== width || h !== height) fail("invalid_request");
        } else {
          finishFrame();
          const ihdr = Buffer.from(header);
          data.copy(ihdr, 0, 4, 12);
          frame = [bytes.subarray(0, 8), chunk("IHDR", ihdr), ...palette];
        }
        break;
      }
      case "IDAT":
        if (frame) fail("invalid_request");
        hasDefault = true;
        break;
      case "fdAT":
        if (!frame || size < 4 || data.readUInt32BE() !== sequence++) fail("invalid_request");
        frame.push(chunk("IDAT", data.subarray(4)));
        break;
      case "IEND":
        if (size || !hasDefault || controls !== count || end !== bytes.length)
          fail("invalid_request");
        finishFrame();
        return count ? frames : undefined;
    }
    start = end;
  }
  fail("invalid_request");
}
