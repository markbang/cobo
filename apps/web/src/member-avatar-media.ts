const stallLimit = 60_000;

export function watchMedia(
  node: HTMLImageElement | HTMLVideoElement,
  update: (state: "ready" | "failed") => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const timeout = setTimeout(fail, stallLimit);
  function fail() {
    if (!signal.aborted) update("failed");
    controller.abort();
    clearTimeout(timeout);
  }
  function ready() {
    if (!signal.aborted) update("ready");
    clearTimeout(timeout);
  }
  node.addEventListener("error", fail, { signal });
  node.addEventListener("abort", fail, { signal });
  if (node instanceof HTMLVideoElement) {
    node.defaultMuted = true;
    const check = () => {
      if (node.readyState >= node.HAVE_CURRENT_DATA && node.videoWidth) ready();
    };
    node.addEventListener("loadeddata", check, { signal });
    node.addEventListener("canplay", check, { signal });
    check();
  } else {
    const decode = () => node.decode().then(ready, fail);
    if (node.complete) void decode();
    else node.addEventListener("load", decode, { signal, once: true });
  }
  return () => {
    controller.abort();
    clearTimeout(timeout);
    queueMicrotask(() => {
      if (node.isConnected) return;
      node.removeAttribute("src");
      if (node instanceof HTMLVideoElement) node.load();
    });
  };
}

function play(video: HTMLVideoElement, fail: () => void) {
  const controller = new AbortController();
  const { signal } = controller;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const waiting = () => {
    timeout ??= setTimeout(fail, stallLimit);
  };
  const playing = () => {
    clearTimeout(timeout);
    timeout = undefined;
  };
  video.addEventListener("waiting", waiting, { signal });
  video.addEventListener(
    "stalled",
    () => {
      if (video.readyState < video.HAVE_FUTURE_DATA) waiting();
    },
    { signal },
  );
  video.addEventListener(
    "pause",
    () => {
      if (video.paused) waiting();
    },
    { signal },
  );
  video.addEventListener("playing", playing, { signal });
  waiting();
  video.play().then(playing, () => {
    if (!signal.aborted) fail();
  });
  return () => {
    controller.abort();
    clearTimeout(timeout);
    video.pause();
  };
}

// The mast precedes the welcome portrait. Other visible copies keep their first frame.
const candidates = new Map<HTMLVideoElement, () => void>();
let owner: { video: HTMLVideoElement; stop: () => void } | undefined;

function elect() {
  let first: HTMLVideoElement | undefined;
  for (const video of candidates.keys()) {
    if (!first || first.compareDocumentPosition(video) & video.DOCUMENT_POSITION_PRECEDING)
      first = video;
  }
  if (owner?.video === first) return;
  owner?.stop();
  owner = first ? { video: first, stop: play(first, candidates.get(first)!) } : undefined;
}

export function claimPlayback(video: HTMLVideoElement, fail: () => void) {
  candidates.set(video, fail);
  elect();
  return () => {
    candidates.delete(video);
    elect();
  };
}
