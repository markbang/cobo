import { workPath, type WorkCard } from "@cobo/protocol";
import { Button, Drawer } from "@cobo/ui";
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
import { useEffect, useState } from "react";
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
      <button type="button" aria-label={`${label} ${title}`} onClick={copy}>
        <Icon size={16} aria-hidden="true" />
        {label}
      </button>
      <span role="status">
        {result === "copied" && t("已复制", "Copied")}
        {result === "failed" &&
          t("复制失败，请允许访问剪贴板。", "Allow clipboard access and try again.")}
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
  const openLabel = t("打开作品", "Open work");
  return (
    <section className="work-card">
      <div className="work-format muted">
        <Icon size={18} aria-hidden="true" />
        {t(zh, en)} ·{" "}
        {visibility === "public" ? t("公开", "Public") : t("仅工作区可见", "Workspace only")}
      </div>
      <h2>
        <bdi>{title}</bdi>
      </h2>
      {subtitle && (
        <p>
          <bdi>{subtitle}</bdi>
        </p>
      )}
      <div className="actions">
        <Button
          type="button"
          tone="primary"
          aria-label={`${t("预览作品", "Preview work")} ${title}`}
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
        >
          {t("预览", "Preview")}
        </Button>
        <a
          href={path}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`${openLabel} ${title}`}
        >
          {openLabel}
          <ArrowUpRight size={16} aria-hidden="true" />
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
          <iframe
            title={title}
            src={`${path}?embed=1&lang=${locale}`}
            referrerPolicy="no-referrer"
            allow="fullscreen; clipboard-write; microphone; autoplay; encrypted-media; web-share"
          />
        </Drawer>
      )}
    </section>
  );
}
