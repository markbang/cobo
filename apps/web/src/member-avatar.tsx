import { AvatarSlot, type AvatarMedia, type BotProfile } from "@cobo/protocol";
import { BotAvatar } from "@cobo/ui";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useCobo } from "./connection";
import { avatarMotion, claimPlayback, watchMedia } from "./member-avatar-media";
import { statusAvatar } from "./team-model";
import "./member-avatar.css";

type Props = {
  bot: Pick<BotProfile, "slug" | "avatar" | "status" | "appearance">;
  size: number;
  preview?: boolean;
};

const motionSlots = AvatarSlot.options.filter((slot) => slot !== "still");

export function MemberAvatar(props: Props) {
  const { bot, size } = props;
  const viewer = useCobo()?.snapshot?.viewer.id;
  const animated = size >= 40 && motionSlots.some((slot) => bot.appearance?.[slot]);
  if (!bot.appearance?.still && !animated) return <BotAvatar preset={bot.avatar} size={size} />;
  return <Portrait key={`${viewer}:${bot.slug}`} {...props} animated={animated} />;
}

function containsDialog(nodes: NodeList) {
  for (const node of nodes) {
    if (node instanceof HTMLDialogElement) return true;
    if (node instanceof Element && node.childElementCount && node.querySelector("dialog"))
      return true;
  }
  return false;
}

function Portrait({ bot, size, animated, preview }: Props & { animated: boolean }) {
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
    const motion = animated ? avatarMotion : null;
    function update() {
      if (document.hidden || node.closest("[inert], dialog:not([open])")) return setMode("hidden");
      if (!motion?.matches) return setMode("still");
      const covered = !node.closest("dialog:modal") && document.querySelector("dialog:modal");
      setMode(covered ? "still" : "motion");
    }
    const panels = new MutationObserver((records) => {
      if (
        records.some(
          (record) =>
            record.type === "attributes" ||
            containsDialog(record.addedNodes) ||
            containsDialog(record.removedNodes),
        )
      )
        update();
    });
    const attributeFilter = ["open", "inert"];
    if (animated) {
      panels.observe(document.body, { subtree: true, childList: true, attributeFilter });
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
      {mode === "motion" && animated && <Motion bot={bot} size={size} preview={preview} />}
    </span>
  );
}

function Motion({ bot, size, preview }: Props) {
  const current = statusAvatar(bot, size);
  const [shown, setShown] = useState<string>();
  useLayoutEffect(() => {
    if (!current) setShown(undefined);
  }, [current]);
  return motionSlots.map((slot) => {
    const media = bot.appearance?.[slot];
    return (
      media && (
        <Layer
          key={`${slot}:${media.id}`}
          media={media}
          size={size}
          selected={media === current}
          preview={preview}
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
  preview,
  retryOn,
  show,
}: {
  media: AvatarMedia;
  size: number;
  selected: boolean;
  visible: boolean;
  preview?: boolean;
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
      return claimPlayback(video.current, () => setState("failed"), preview);
  }, [mounted, selected, preview]);
  if (!mounted) return null;
  const props = { src, width: size, height: size, "data-ready": visible && state === "ready" };
  return mime.startsWith("video/") ? (
    <video {...props} ref={video} muted loop playsInline preload="auto" disablePictureInPicture />
  ) : (
    <img {...props} ref={image} alt="" decoding="async" draggable={false} />
  );
}
