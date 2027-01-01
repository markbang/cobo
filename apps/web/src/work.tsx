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
import { useEffect, useRef, useState } from "react";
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

function WorkCover({ src, title }: { src: string; title: string }) {
  const { t } = useCobo();
  const cover = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"offscreen" | "loading" | "ready" | "failed">("offscreen");
  useEffect(() => {
    const observer = new IntersectionObserver((entries) => {
      setState(entries.at(-1)?.isIntersecting ? "loading" : "offscreen");
    });
    observer.observe(cover.current!);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (state !== "loading") return;
    const timeout = setTimeout(() => setState("failed"), 30_000);
    return () => clearTimeout(timeout);
  }, [state]);
  return (
    <div ref={cover} className="work-cover" data-state={state}>
      {(state === "loading" || state === "ready") && (
        <iframe
          title={`${t("封面", "Cover")} ${title}`}
          src={src}
          inert
          tabIndex={-1}
          referrerPolicy="no-referrer"
          allow="autoplay 'none'; microphone 'none'; camera 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; fullscreen 'none'; encrypted-media 'none'; web-share 'none'"
          onLoad={({ currentTarget }) => {
            // Frames also fire load for error pages. Check only the local shell, never the work.
            const shell = currentTarget.contentDocument;
            const loaded =
              shell?.querySelector("main > iframe[inert], main > article") ||
              shell?.querySelector<HTMLImageElement>("main > img")?.naturalWidth;
            setState(loaded ? "ready" : "failed");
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
  const [open, setOpen] = useState(false);
  const { title, subtitle, workType, visibility } = card;
  const [Icon, zh, en] = formats[workType];
  const path = workPath(card.workId);
  const embed = `${path}?embed=1&lang=${locale}`;
  const hasCover = ["web", "board", "image", "text"].includes(workType);
  const openLabel = t("打开作品", "Open work");
  return (
    <section className="work-card" data-type={workType}>
      {hasCover && <WorkCover key={embed} src={`${embed}&cover=1`} title={title} />}
      <button
        className="work-preview"
        type="button"
        aria-label={`${t("预览作品", "Preview work")} ${title}`}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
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
      {open && (
        <Drawer
          open
          title={title}
          closeLabel={t("关闭预览", "Close preview")}
          onClose={() => setOpen(false)}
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
