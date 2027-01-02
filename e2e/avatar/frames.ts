import { expect, type Locator } from "@playwright/test";

export async function shown(root: Locator, id: string, size = 64) {
  const media = root.locator(`:is(img, video)[src$="/api/avatars/${id}"]`);
  await expect(media).toBeVisible();
  await expect
    .poll(() =>
      media.evaluate((el, size) => {
        if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
        if (el instanceof HTMLVideoElement)
          return el.videoWidth === size && el.videoHeight === size && el.readyState >= 2;
        return el instanceof HTMLImageElement && el.complete && el.naturalWidth === size;
      }, size),
    )
    .toBe(true);
  return media;
}

export async function expectPlaying(video: Locator) {
  await expect
    .poll(() => video.evaluate((el: HTMLVideoElement) => !el.paused && el.currentTime > 0))
    .toBe(true);
  for (const property of ["muted", "defaultMuted", "playsInline", "loop"])
    await expect(video).toHaveJSProperty(property, true);
  await expect(video).toHaveJSProperty("controls", false);
}

export function watchPlayback() {
  const videos = new Set<HTMLVideoElement>();
  document.addEventListener(
    "play",
    (event) => {
      if (event.target instanceof HTMLVideoElement) videos.add(event.target);
      if ([...videos].filter((video) => !video.paused).length > 1)
        throw new Error("concurrent avatar playback");
    },
    true,
  );
}

export function watchPortrait(button: Element) {
  const bounds = (el: Element) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height };
  };
  const initial = bounds(button.firstElementChild!);
  const errors = new Set<string>();
  let cls = 0;
  const mast = button.closest(".mast")!;
  const shifts: { value: number; sources: string[] }[] = [];
  const collect = (entries: PerformanceEntry[]) => {
    for (const entry of entries) {
      const shift = entry as PerformanceEntry & { value: number; sources: { node: Node | null }[] };
      if (shift.sources.some(({ node }) => mast.contains(node) || node?.contains(mast))) {
        shifts.push({
          value: shift.value,
          sources: shift.sources.map(({ node }) =>
            node instanceof Element
              ? `${node.tagName}.${node.className}`
              : (node?.nodeName ?? "detached"),
          ),
        });
      }
      if (shift.sources.some(({ node }) => button.contains(node) || node?.contains(button)))
        cls += shift.value;
    }
  };
  const observer = new PerformanceObserver((list) => collect(list.getEntries()));
  observer.observe({ type: "layout-shift" });
  const frames: { time: number; state: string; visible: string[]; playing: string[] }[] = [];
  const mediaId = (el: HTMLImageElement | HTMLVideoElement) => el.src.split("/").at(-1)!;
  function playback() {
    const playing = [...document.querySelectorAll("video")].filter((video) => !video.paused);
    if (playing.length > 1) errors.add("concurrent videos");
    return playing.map(mediaId);
  }
  document.addEventListener("play", playback, true);
  const maxFrameGap = 250;
  const seekStarts = new WeakMap<HTMLVideoElement, number>();
  function seek(event: Event) {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement) || !video.loop || !button.contains(video)) return;
    if (event.type === "seeking") seekStarts.set(video, event.timeStamp);
    else {
      const start = seekStarts.get(video);
      if (start !== undefined && event.timeStamp - start > 150) errors.add("slow loop seek");
      seekStarts.delete(video);
    }
  }
  button.addEventListener("seeking", seek, true);
  button.addEventListener("seeked", seek, true);
  let previous: { video: HTMLVideoElement; position: number; time: number } | undefined;
  let seeking: HTMLVideoElement | undefined;
  const wraps: number[] = [];
  function sample(time: number) {
    const recovery = seeking;
    seeking = undefined;
    let current: typeof previous;
    if (
      !button.isConnected ||
      JSON.stringify(bounds(button.firstElementChild!)) !== JSON.stringify(initial)
    )
      errors.add("moved");
    const visible: string[] = [];
    for (const el of button.querySelectorAll("img,video,svg")) {
      if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      if (JSON.stringify(bounds(el)) !== JSON.stringify(initial)) errors.add("wrong media bounds");
      if (el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0)
        visible.push(mediaId(el));
      else if (el instanceof HTMLVideoElement && el.readyState >= 2 && el.videoWidth > 0) {
        current = { video: el, position: el.currentTime, time };
        visible.push(mediaId(el));
      } else if (
        // Chromium retains the painted frame during a loop seek. Only one rAF may straddle it.
        el instanceof HTMLVideoElement &&
        previous?.video === el &&
        time - previous.time <= maxFrameGap &&
        el.loop &&
        !el.paused &&
        el.seeking &&
        el.readyState === 1 &&
        el.videoWidth > 0 &&
        !el.error &&
        Number.isFinite(el.duration) &&
        el.duration > 0 &&
        previous.position >= el.duration - Math.min(el.duration / 4, maxFrameGap / 1000) &&
        el.currentTime === 0
      ) {
        seeking = el;
        wraps.push(time);
        visible.push(mediaId(el));
      } else if (el instanceof HTMLVideoElement)
        errors.add(
          `unready video at ${time}: ${el.readyState}, time ${el.currentTime}, seeking ${el.seeking}`,
        );
      else errors.add(`unready or preset: ${el.tagName}`);
    }
    if (
      recovery &&
      (current?.video !== recovery || recovery.seeking || time - wraps.at(-1)! > maxFrameGap)
    )
      errors.add("loop seek did not recover on the next frame");
    previous = current;
    if (visible.length !== 1) errors.add("blank or overlapping layers");
    frames.push({
      time,
      state: document.querySelector(".mast [role=status]")!.textContent,
      visible,
      playing: playback(),
    });
    id = requestAnimationFrame(sample);
  }
  let id = requestAnimationFrame(sample);
  return () => {
    cancelAnimationFrame(id);
    document.removeEventListener("play", playback, true);
    button.removeEventListener("seeking", seek, true);
    button.removeEventListener("seeked", seek, true);
    collect(observer.takeRecords());
    observer.disconnect();
    if (seeking) errors.add("unfinished loop seek");
    return {
      initial,
      cls,
      mastShifts: shifts,
      wraps,
      errors: [...errors],
      frames,
      origin: performance.timeOrigin,
    };
  };
}
