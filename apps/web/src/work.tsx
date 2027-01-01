import { workPath, type WorkCard } from "@cobo/protocol";
import { Drawer } from "@cobo/ui";
import {
  ArrowUpRight,
  Check,
  Copy,
  File,
  FileText,
  Image,
  Music,
  PanelsTopLeft,
  Presentation,
  Video,
} from "lucide-react";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { useCobo } from "./connection";
import "./work.css";

const formats = {
  web: [PanelsTopLeft, "网页", "Web"],
  board: [Presentation, "画板", "Board"],
  text: [FileText, "文档", "Document"],
  image: [Image, "图片", "Image"],
  audio: [Music, "音频", "Audio"],
  video: [Video, "视频", "Video"],
  file: [File, "文件", "File"],
} as const;

// Chat and deliverables can show the same work, but only the originating card owns the dialog.
let preview: { path: string; owner: string } | null = null;
const listeners = new Set<() => void>();

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

function setPreview(next: typeof preview) {
  preview = next;
  listeners.forEach((notify) => notify());
}

function coverLoaded(shell: Document | null) {
  if (!shell) return false;
  const frame = shell.querySelector<HTMLIFrameElement>("main > iframe[inert]");
  // Successful work frames redirect off-origin. Local content responses are errors, even when empty.
  if (frame) return frame.contentDocument === null;
  return !!(
    shell.querySelector("main > article") ||
    shell.querySelector<HTMLImageElement>("main > img")?.naturalWidth
  );
}

type CoverProps = { src: string; title: string; scripted: boolean; paused: boolean };

function WorkCover({ src, title, scripted, paused }: CoverProps) {
  const { t } = useCobo();
  const cover = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"offscreen" | "loading" | "ready" | "failed">("offscreen");
  const watching = !paused && state !== "failed";
  useEffect(() => {
    if (!watching) {
      setState((current) => (current === "failed" ? current : "offscreen"));
      return;
    }
    let timer: number | undefined;
    const observer = new IntersectionObserver((entries) => {
      const visible = entries.at(-1)?.isIntersecting;
      window.clearTimeout(timer);
      timer = window.setTimeout(
        () => {
          setState((current) => {
            if (current === "failed") return current;
            if (!visible) return "offscreen";
            return current === "offscreen" ? "loading" : current;
          });
        },
        visible ? 100 : 350,
      );
    });
    observer.observe(cover.current!);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, [watching]);
  useEffect(() => {
    if (!watching || state !== "loading") return;
    const timeout = setTimeout(() => setState("failed"), 30_000);
    return () => clearTimeout(timeout);
  }, [state, watching]);
  return (
    <div ref={cover} className="work-cover" data-state={state}>
      {watching && state !== "offscreen" && (
        <iframe
          title={`${t("封面", "Cover")} ${title}`}
          src={src}
          sandbox={scripted ? "allow-scripts allow-same-origin" : "allow-same-origin"}
          inert
          tabIndex={-1}
          referrerPolicy="no-referrer"
          allow="autoplay 'none'; microphone 'none'; camera 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; fullscreen 'none'; encrypted-media 'none'; web-share 'none'"
          onLoad={({ currentTarget }) => {
            setState(coverLoaded(currentTarget.contentDocument) ? "ready" : "failed");
          }}
        />
      )}
      {state === "failed" && <span className="muted">{t("封面不可用", "Cover unavailable")}</span>}
    </div>
  );
}

function CopyLink({ path, title }: { path: string; title: string }) {
  const { t } = useCobo();
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(null), 2500);
    return () => clearTimeout(timer);
  }, [result]);
  async function copy() {
    setResult(null);
    try {
      await navigator.clipboard.writeText(window.location.origin + path);
      setResult("copied");
    } catch {
      setResult("failed");
    }
  }
  const label = t("复制链接", "Copy link");
  const Icon = result === "copied" ? Check : Copy;
  return (
    <span className="work-copy">
      <button type="button" aria-label={`${label} ${title}`} title={label} onClick={copy}>
        <Icon size={18} aria-hidden="true" />
      </button>
      <span role="status">
        {result === "copied" && t("已复制", "Copied")}
        {result === "failed" && t("复制失败", "Copy failed")}
      </span>
    </span>
  );
}

export function Work({ card }: { card: WorkCard }) {
  const { t, locale } = useCobo();
  const owner = useId();
  const { title, subtitle, workType, visibility } = card;
  const [Icon, zh, en] = formats[workType];
  const path = workPath(card.workId);
  const active = useSyncExternalStore(
    subscribe,
    () => (preview?.path === path ? preview.owner : null),
    () => null,
  );
  useEffect(
    () => () => {
      if (preview?.owner === owner) setPreview(null);
    },
    [owner, path],
  );
  const embed = `${path}?embed=1&lang=${locale}`;
  const hasCover = ["web", "board", "image", "text"].includes(workType);
  const openLabel = t("打开作品", "Open work");
  return (
    <section className="work-card" data-type={workType}>
      {hasCover && (
        <WorkCover
          key={embed}
          src={`${embed}&cover=1`}
          title={title}
          scripted={workType === "web" || workType === "board"}
          paused={active !== null}
        />
      )}
      <button
        className="work-preview"
        type="button"
        aria-label={`${t("预览作品", "Preview work")} ${title}`}
        aria-haspopup="dialog"
        onClick={() => setPreview({ path, owner })}
      />
      <div className="work-info">
        <span className="work-badge">
          <Icon size={19} aria-hidden="true" />
        </span>
        <div className="work-label">
          <h2>
            <bdi>{title}</bdi>
          </h2>
          <p className="muted">
            {t(zh, en)} ·{" "}
            {visibility === "public" ? t("公开", "Public") : t("仅工作区可见", "Workspace only")}
          </p>
          {subtitle && (
            <p className="muted">
              <bdi>{subtitle}</bdi>
            </p>
          )}
        </div>
        <a
          href={path}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`${openLabel} ${title}`}
          title={openLabel}
        >
          <ArrowUpRight size={20} aria-hidden="true" />
        </a>
        <CopyLink path={path} title={title} />
      </div>
      {active === owner && (
        <Drawer
          open
          title={title}
          closeLabel={t("关闭预览", "Close preview")}
          onClose={() => setPreview(null)}
        >
          {subtitle && (
            <p className="work-subtitle muted" dir="auto">
              {subtitle}
            </p>
          )}
          <iframe
            title={title}
            src={embed}
            referrerPolicy="no-referrer"
            allow="fullscreen; clipboard-write; microphone; autoplay; encrypted-media; web-share"
          />
        </Drawer>
      )}
    </section>
  );
}
