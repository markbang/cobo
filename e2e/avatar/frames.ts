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
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const shift = entry as PerformanceEntry & { value: number; sources: { node: Node | null }[] };
      if (shift.sources.some(({ node }) => button.contains(node))) cls += shift.value;
    }
  });
  observer.observe({ type: "layout-shift" });
  const frames: { time: number; state: string; visible: string[]; playing: string[] }[] = [];
  const mediaId = (el: HTMLImageElement | HTMLVideoElement) => el.src.split("/").at(-1)!;
  function playback() {
    const playing = [...document.querySelectorAll("video")].filter((video) => !video.paused);
    if (playing.length > 1) errors.add("concurrent videos");
    return playing.map(mediaId);
  }
  document.addEventListener("play", playback, true);
  function sample(time: number) {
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
      else if (el instanceof HTMLVideoElement && el.readyState >= 2 && el.videoWidth > 0)
        visible.push(mediaId(el));
      else if (el instanceof HTMLVideoElement)
        errors.add(
          `unready video: ${el.readyState}, time ${el.currentTime}, seeking ${el.seeking}`,
        );
      else errors.add(`unready or preset: ${el.tagName}`);
    }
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
    observer.disconnect();
    return { initial, cls, errors: [...errors], frames };
  };
}
