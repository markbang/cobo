import type { AvatarMedia, BotProfile } from "@cobo/protocol";
import { BotAvatar } from "@cobo/ui";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useCobo } from "./connection";
import { statusAvatar } from "./team-model";
import "./member-avatar.css";

type Props = {
  bot: Pick<BotProfile, "slug" | "avatar" | "status" | "appearance">;
  size: number;
};

export function MemberAvatar({ bot, size }: Props) {
  const current = statusAvatar(bot, size);
  if (!bot.appearance?.still && !current) return <BotAvatar preset={bot.avatar} size={size} />;
  return <Portrait key={bot.slug} bot={bot} size={size} current={current} />;
}

function Portrait({ bot, size, current }: Props & { current?: AvatarMedia }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [intersecting, setIntersecting] = useState(false);
  const [mode, setMode] = useState<"hidden" | "still" | "motion">("hidden");
  const still = bot.appearance?.still;
  const animated = !!current;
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
      {still && <Layers media={still} size={size} hidden={mode === "hidden"} />}
      {mode === "motion" && current && (
        <Layers
          key={bot.status === "error" || bot.status === "waiting" ? bot.status : "active"}
          media={current}
          size={size}
        />
      )}
    </span>
  );
}

function Layers({ media, size, hidden }: { media: AvatarMedia; size: number; hidden?: boolean }) {
  const [shown, setShown] = useState<AvatarMedia>();
  const previous = shown && shown.id !== media.id ? shown : undefined;
  // Keep a decoded frame across quick switches, not for the duration of a slow request.
  useLayoutEffect(() => {
    if (!previous) return;
    const timeout = setTimeout(() => setShown(undefined), 300);
    return () => clearTimeout(timeout);
  }, [previous, media.id]);
  const layers = previous ? [previous] : [];
  if (!hidden || shown?.id === media.id) layers.push(media);
  return layers.map((item) => (
    <Layer key={item.id} media={item} size={size} retired={item === previous} show={setShown} />
  ));
}

function Layer({
  media: { id, mime },
  size,
  retired,
  show,
}: {
  media: AvatarMedia;
  size: number;
  retired: boolean;
  show: (media?: AvatarMedia) => void;
}) {
  const { api } = useCobo();
  const src = api.avatarUrl(id);
  const image = useRef<HTMLImageElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const failed = state === "failed";
  useLayoutEffect(() => {
    if (retired || failed) return;
    const player = video.current;
    const node = player ?? image.current!;
    let active = true;
    function fail() {
      if (!active) return;
      active = false;
      setState("failed");
      show();
    }
    const timeout = setTimeout(fail, 8000);
    node.addEventListener("error", fail);
    if (player) player.defaultMuted = true;
    const ready = player ? player.play() : image.current!.decode();
    ready.then(() => {
      if (!active) return;
      clearTimeout(timeout);
      setState("ready");
      show({ id, mime });
    }, fail);
    return () => {
      active = false;
      clearTimeout(timeout);
      node.removeEventListener("error", fail);
      player?.pause();
    };
  }, [id, mime, retired, failed, show]);
  if (failed) return null;
  const props = { src, width: size, height: size, "data-ready": state === "ready" };
  return mime.startsWith("video/") ? (
    <video {...props} ref={video} muted loop playsInline preload="auto" disablePictureInPicture />
  ) : (
    <img {...props} ref={image} alt="" decoding="async" draggable={false} />
  );
}
