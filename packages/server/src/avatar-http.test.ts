import { expect, test } from "bun:test";
import { AVATAR_MAX_BYTES } from "@cobo/protocol";
import { avatarResponse, readAvatarBody } from "./avatar-http";

const url = "http://127.0.0.1/api/bots/cos/avatar/working";

function upload(body: BodyInit, length?: string, signal?: AbortSignal) {
  const headers = new Headers({ "content-type": "image/png" });
  if (length !== undefined) headers.set("content-length", length);
  return readAvatarBody(new Request(url, { method: "PUT", body, headers, signal }));
}

test("declared and actual upload sizes must agree and stay within the byte limit", async () => {
  const full = new Uint8Array(AVATAR_MAX_BYTES);
  const result = await upload(full, String(full.length));
  expect(result.bytes.byteLength).toBe(AVATAR_MAX_BYTES);
  for (const length of ["-1", "1e1", "0", "3", "5", String(full.length + 1)]) {
    await expect(upload(full.subarray(0, 4), length)).rejects.toThrow("invalid_request");
  }
  let cancelled = false;
  const overflow = new ReadableStream({
    start(controller) {
      controller.enqueue(full);
      controller.enqueue(Uint8Array.of(1));
    },
    cancel() {
      cancelled = true;
    },
  });
  await expect(upload(overflow)).rejects.toThrow("invalid_request");
  expect(cancelled).toBeTrue();
});

test("an interrupted upload cancels the pending source without accepting its prefix", async () => {
  let cancelled = false;
  const pending = new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.of(1));
    },
    cancel() {
      cancelled = true;
    },
  });
  await expect(upload(pending, undefined, AbortSignal.timeout(20))).rejects.toThrow(
    "invalid_request",
  );
  expect(cancelled).toBeTrue();
});

test("single ranges support playback probes, seeks and suffixes without incorrect lengths", async () => {
  const bytes = Uint8Array.of(1, 2, 3, 4, 5);
  const get = (range: string) =>
    avatarResponse(new Request(url, { headers: { range } }), { bytes, mime: "video/mp4" });
  for (const [range, start, end] of [
    ["bytes=0-1", 0, 1],
    ["bytes=1-", 1, 4],
    ["bytes=3-9", 3, 4],
    ["bytes=-2", 3, 4],
    ["bytes=-6", 0, 4],
  ] as const) {
    const response = get(range);
    expect(response.status).toBe(206);
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(response.headers.get("content-length")).toBe(String(end - start + 1));
    expect(response.headers.get("content-range")).toBe(`bytes ${start}-${end}/5`);
    expect(await response.bytes()).toEqual(bytes.slice(start, end + 1));
  }
  for (const range of [
    "bytes=5-",
    "bytes=3-2",
    "bytes=-0",
    "bytes=-",
    "bytes=0-1,3-4",
    "bytes=1.2-",
  ]) {
    const response = get(range);
    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe("bytes */5");
    expect(response.body).toBeNull();
  }
});
