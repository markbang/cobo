import { BufferSource, EncodedPacketSink, Input, Logging, LogLevel, MP4, WEBM } from "mediabunny";
import { fail } from "./errors";

Logging.level = LogLevel.Silent;

// Demuxers tolerate missing tails, e.g. fast-start MP4 and WebM ending inside Cues.
function checkMp4(bytes: Buffer) {
  const brand = bytes.toString("latin1", 8, 12);
  if (
    bytes.toString("latin1", 4, 8) !== "ftyp" ||
    bytes.readUInt32BE() < 16 ||
    !/^(iso[m2-9]|mp4[12]|avc1|dash|M4V |MSNV|cmfc)$/.test(brand)
  )
    fail("invalid_request");
  let movies = 0;
  let media = 0;
  for (let offset = 0; offset < bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (size < 8 || offset + size > bytes.length) fail("invalid_request");
    if (type === "moov") movies++;
    if (type === "mdat") media += size - 8;
    offset += size;
  }
  if (movies !== 1 || !media) fail("invalid_request");
  return media;
}

function checkWebm(bytes: Buffer) {
  let offset = 0;
  function element() {
    const idLength = Math.clz32(bytes.readUInt8(offset)) - 23;
    if (idLength > 4) fail("invalid_request");
    const id = bytes.readUIntBE(offset, idLength);
    offset += idLength;
    const first = bytes.readUInt8(offset++);
    const length = Math.clz32(first) - 23;
    if (length > 8) fail("invalid_request");
    let size = first ^ (256 >> length);
    let unknown = size === (256 >> length) - 1;
    for (let i = 1; i < length; i++) {
      const byte = bytes.readUInt8(offset++);
      unknown &&= byte === 255;
      size = size * 256 + byte;
    }
    if (!unknown && offset + size > bytes.length) fail("invalid_request");
    return { id, size: unknown ? null : size };
  }
  const ebmlId = 0x1a45dfa3;
  const segmentId = 0x18538067;
  const header = element();
  if (header.id !== ebmlId || !header.size) fail("invalid_request");
  offset += header.size;
  const segment = element();
  if (segment.id !== segmentId || (segment.size !== null && offset + segment.size !== bytes.length))
    fail("invalid_request");
  while (offset < bytes.length) {
    const { id, size } = element();
    if (id === ebmlId || id === segmentId) fail("invalid_request");
    if (size === null && id !== 0x1f43b675) fail("invalid_request");
    offset += size ?? 0;
  }
  return bytes.length;
}

export async function checkVideo(mime: "video/mp4" | "video/webm", bytes: Buffer) {
  const mp4 = mime === "video/mp4";
  const available = mp4 ? checkMp4(bytes) : checkWebm(bytes);
  using input = new Input({ formats: [mp4 ? MP4 : WEBM], source: new BufferSource(bytes) });
  const tracks = await input.getTracks();
  const video = tracks[0];
  if (tracks.length !== 1 || !video.isVideoTrack()) fail("invalid_request");
  const codec = await video.getCodec();
  if (mp4 ? codec !== "avc" : codec !== "vp8" && codec !== "vp9") fail("invalid_request");
  const dimensions = [
    await video.getCodedWidth(),
    await video.getCodedHeight(),
    await video.getDisplayWidth(),
    await video.getDisplayHeight(),
  ];
  if (dimensions.some((n) => !Number.isInteger(n) || n < 1 || n > 1920)) fail("invalid_request");
  const duration = await input.getDurationFromMetadata();
  if (duration !== null && !(duration >= 0 && duration <= 10)) fail("invalid_request");
  const config = await video.getDecoderConfig();
  if (!config) fail("invalid_request");
  if (codec === "avc") {
    // Baseline, Main or High; the first SPS must agree with the avcC profile.
    const avcc = config.description;
    if (
      !(avcc instanceof Uint8Array) ||
      ![66, 77, 100].includes(avcc[1]) ||
      (avcc[5] & 31) === 0 ||
      (avcc[8] & 31) !== 7 ||
      avcc[9] !== avcc[1]
    )
      fail("invalid_request");
  }

  let frames = 0;
  let total = 0;
  let end = 0;
  for await (const packet of new EncodedPacketSink(video).packets()) {
    total += packet.byteLength;
    end = Math.max(end, packet.timestamp + packet.duration);
    if (
      ++frames > 1200 ||
      !packet.byteLength ||
      total > available ||
      packet.timestamp < 0 ||
      packet.duration < 0 ||
      end > 10 + 10 * Number.EPSILON
    )
      fail("invalid_request");
    const type = await video.determinePacketType(packet);
    if (!type || (frames === 1 && (type !== "key" || packet.type !== "key")))
      fail("invalid_request");
    if (codec === "vp9" && (packet.data[0] & 0x30) !== 0) fail("invalid_request");
    if (type === "key" && (codec === "vp8" || codec === "vp9")) {
      const data = Buffer.from(packet.data.buffer, packet.data.byteOffset, packet.byteLength);
      if (data.length < 10) fail("invalid_request");
      if (codec === "vp8" && data.readUIntBE(3, 3) !== 0x9d012a) fail("invalid_request");
      if (codec === "vp9" && data.readUIntBE(1, 3) !== 0x498342) fail("invalid_request");
    }
  }
  if (!(end > 0)) fail("invalid_request");
}
