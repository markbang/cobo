import { useLayoutEffect, useRef, useSyncExternalStore } from "react";

const phone = "(width < 840px)";

function subscribe(notify: () => void) {
  const query = matchMedia(phone);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}

export function usePhone() {
  return useSyncExternalStore(
    subscribe,
    () => matchMedia(phone).matches,
    () => false,
  );
}

export function usePages(index: number, mobile: boolean) {
  const desk = useRef<HTMLDivElement>(null);
  const previous = useRef(index);
  const sliding = useRef(new Map<number, Animation>());
  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = index;
    const root = desk.current!;
    const pages = root.querySelectorAll<HTMLElement>(":scope > :is(.chat-page, .work-panel)");
    const positions = new Map<number, number>();
    const motion = matchMedia("(prefers-reduced-motion: no-preference) and (forced-colors: none)");
    const animate = mobile && !!pages[from] && from !== index && motion.matches;
    const slides = sliding.current;
    if (animate) {
      for (const [i, slide] of slides) {
        if (pages[i] && slide.playState === "running")
          positions.set(i, pages[i].getBoundingClientRect().left / root.clientWidth);
      }
    }
    function stop() {
      for (const slide of slides.values()) slide.cancel();
      slides.clear();
    }
    stop();
    if (!animate) return;
    if (!positions.has(from)) positions.set(from, 0);
    // Enter behind visible pages. When reversing into a skipped tab, start at
    // its moving neighbour so a gap never opens between the departing pages.
    if (!positions.has(index)) {
      let start = Math.sign(index - from);
      for (const [i, x] of positions) {
        start = i < index ? Math.max(start, x) : Math.min(start, x);
      }
      positions.set(index, start);
    }
    let zIndex = positions.size;
    for (const [i, x] of positions) {
      const frame = (offset: number) => ({
        transform: `translateX(${100 * offset}%)`,
        visibility: "visible",
        contentVisibility: "visible",
        // Only redirected slides can put a still-visible layer over the new page.
        pointerEvents: i === index && positions.size === 2 ? "auto" : "none",
        zIndex,
      });
      const slide = pages[i].animate([frame(x), frame(Math.sign(i - index))], {
        duration: 250,
        easing: "cubic-bezier(0.22, 0.72, 0.22, 1)",
      });
      slides.set(i, slide);
      zIndex--;
    }
    motion.addEventListener("change", stop);
    return () => motion.removeEventListener("change", stop);
  }, [index, mobile]);
  return desk;
}
