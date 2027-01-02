import { expect, test } from "bun:test";
import { claimPlayback } from "./member-avatar-media";

test("the mast takes playback before the welcome portrait, even if mounted later", async () => {
  const events: string[] = [];
  const attempt = Promise.withResolvers<void>();
  const candidate = (name: string, order: number) => {
    let first = true;
    const video = Object.assign(new EventTarget(), {
      order,
      DOCUMENT_POSITION_PRECEDING: 2,
      compareDocumentPosition(other: { order: number }) {
        return other.order < order ? 2 : 4;
      },
      play() {
        events.push(`play ${name}`);
        if (name === "welcome" && first) {
          first = false;
          return attempt.promise;
        }
        return Promise.resolve();
      },
      pause() {
        events.push(`pause ${name}`);
      },
    });
    return claimPlayback(video as unknown as HTMLVideoElement, () => events.push(`fail ${name}`));
  };
  const welcome = candidate("welcome", 1);
  const mast = candidate("mast", 0);
  mast();
  attempt.reject(new DOMException("Paused", "AbortError"));
  await Promise.resolve();
  welcome();
  expect(events).toEqual([
    "play welcome",
    "pause welcome",
    "play mast",
    "pause mast",
    "play welcome",
    "pause welcome",
  ]);
});
