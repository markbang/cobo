import { AvatarSlot, type AvatarMedia, type AvatarSet, type BotProfile } from "@cobo/protocol";
import { BotAvatar } from "@cobo/ui";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useCobo } from "./connection";
import { claimPlayback, watchMedia } from "./member-avatar-media";
import { statusAvatar } from "./team-model";
import "./member-avatar.css";

type Props = {
  bot: Pick<BotProfile, "slug" | "avatar" | "status" | "appearance">;
  size: number;
};

const motionSlots = AvatarSlot.options.filter((slot) => slot !== "still");

export function MemberAvatar({ bot, size }: Props) {
  const viewer = useCobo()?.snapshot?.viewer.id;
  const animated = size >= 40 && motionSlots.some((slot) => bot.appearance?.[slot]);
  if (!bot.appearance?.still && !animated) return <BotAvatar preset={bot.avatar} size={size} />;
  return <Portrait key={`${viewer}:${bot.slug}`} bot={bot} size={size} animated={animated} />;
}

function Portrait({ bot, size, animated }: Props & { animated: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [intersecting, setIntersecting] = useState(false);
  const [mode, setMode] = useState<"hidden" | "still" | "motion">("hidden");
  const still = bot.appearance?.still;
  useEffect(() => {
    const viewport = new IntersectionObserver((entries) => {
      setIntersecting(entries.at(-1)!.isIntersecting);
    });
    viewport.observe(ref.current!);
    return () => viewport.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!intersecting) return setMode("hidden");
    const node = ref.current!;
    const motion = animated ? matchMedia("(prefers-reduced-motion: no-preference)") : null;
    function update() {
      if (document.hidden || node.closest("[inert], dialog:not([open])")) return setMode("hidden");
      if (!motion?.matches) return setMode("still");
      const covered = !node.closest("dialog:modal") && document.querySelector("dialog:modal");
      setMode(covered ? "still" : "motion");
    }
    const panels = new MutationObserver(update);
    const attributeFilter = ["open", "inert"];
    if (animated) {
      panels.observe(document.body, { subtree: true, attributeFilter });
    } else {
      for (let parent = node.parentElement; parent; parent = parent.parentElement)
        panels.observe(parent, { attributeFilter });
    }
    document.addEventListener("visibilitychange", update);
    motion?.addEventListener("change", update);
    update();
    return () => {
      panels.disconnect();
      document.removeEventListener("visibilitychange", update);
      motion?.removeEventListener("change", update);
    };
  }, [intersecting, animated]);
  return (
    <span ref={ref} className="member-avatar" aria-hidden="true">
      <BotAvatar preset={bot.avatar} size={size} />
      {mode !== "hidden" && still && (
        <Layer key={still.id} media={still} size={size} selected visible retryOn={bot.status} />
      )}
      {mode === "motion" && animated && (
        <Motion appearance={bot.appearance!} current={statusAvatar(bot, size)} size={size} />
      )}
    </span>
  );
}

function Motion({
  appearance,
  current,
  size,
}: {
  appearance: AvatarSet;
  current?: AvatarMedia;
  size: number;
}) {
  const [shown, setShown] = useState<string>();
  useLayoutEffect(() => {
    if (!current) setShown(undefined);
  }, [current]);
  return motionSlots.map((slot) => {
    const media = appearance[slot];
    return (
      media && (
        <Layer
          key={`${slot}:${media.id}`}
          media={media}
          size={size}
          selected={media === current}
          visible={media.id === shown}
          show={setShown}
        />
      )
    );
  });
}

function Layer({
  media: { id, mime },
  size,
  selected,
  visible,
  retryOn,
  show,
}: {
  media: AvatarMedia;
  size: number;
  selected: boolean;
  visible: boolean;
  retryOn?: BotProfile["status"];
  show?: (id?: string) => void;
}) {
  const { api } = useCobo();
  const src = api.avatarUrl(id);
  const image = useRef<HTMLImageElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<"cold" | "loading" | "ready" | "failed">("cold");
  const mounted = state === "loading" || state === "ready" || (state === "cold" && selected);
  useLayoutEffect(() => {
    if (!mounted) return;
    setState("loading");
    return watchMedia(video.current ?? image.current!, setState);
  }, [mounted]);
  useLayoutEffect(() => {
    if (retryOn) setState((current) => (current === "failed" ? "cold" : current));
  }, [retryOn]);
  useLayoutEffect(() => {
    if (state === "ready" && selected) show?.(id);
    if (state !== "failed") return;
    if (!selected) return setState("cold");
    show?.(undefined);
    const retry = () => setState("cold");
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [state, selected, id, show]);
  useLayoutEffect(() => {
    if (mounted && selected && video.current)
      return claimPlayback(video.current, () => setState("failed"));
  }, [mounted, selected]);
  if (!mounted) return null;
  const props = { src, width: size, height: size, "data-ready": visible && state === "ready" };
  return mime.startsWith("video/") ? (
    <video {...props} ref={video} muted loop playsInline preload="auto" disablePictureInPicture />
  ) : (
    <img {...props} ref={image} alt="" decoding="async" draggable={false} />
  );
}
