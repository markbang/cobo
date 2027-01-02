import { expect, test } from "bun:test";
import { claimPlayback } from "./member-avatar-media";

test("playback follows explicit preview then document order, skipping simultaneous removals", async () => {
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
    return claimPlayback(
      video as unknown as HTMLVideoElement,
      () => events.push(`fail ${name}`),
      name === "preview",
    );
  };
  const welcome = candidate("welcome", 1);
  await Promise.resolve();
  const mast = candidate("mast", 0);
  await Promise.resolve();
  const preview = candidate("preview", 2);
  await Promise.resolve();
  preview();
  expect(events.at(-1)).toBe("pause preview");
  await Promise.resolve();
  mast();
  expect(events.at(-1)).toBe("pause mast");
  await Promise.resolve();
  attempt.reject(new DOMException("Paused", "AbortError"));
  await Promise.resolve();
  const restored = candidate("mast", 0);
  await Promise.resolve();
  restored();
  welcome();
  await Promise.resolve();
  expect(events).toEqual([
    "play welcome",
    "pause welcome",
    "play mast",
    "pause mast",
    "play preview",
    "pause preview",
    "play mast",
    "pause mast",
    "play welcome",
    "pause welcome",
    "play mast",
    "pause mast",
  ]);
});
