import type { ArtifactOpen, ArtifactRef } from "@cobo/protocol";
import { Button, Drawer } from "@cobo/ui";
import {
  ChevronRight,
  Download,
  FileCode,
  FileText,
  LoaderCircle,
  PanelsTopLeft,
  Paperclip,
} from "lucide-react";
import {
  Component,
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ArtifactDocument } from "./artifact-document";
import { canPreview, fileLabel, readPreview, type Preview } from "./artifact-preview";
import { useCobo } from "./connection";
import "./artifact.css";

export const PreviewResized = createContext<() => void>(() => {});

function fileIcon(mime: string) {
  const type = mime.toLowerCase();
  if (type === "text/html") return PanelsTopLeft;
  if (type === "text/markdown" || type === "text/x-markdown") return FileText;
  return FileCode;
}

function Unavailable({ excerpt }: { excerpt: boolean }) {
  const { t } = useCobo();
  return (
    <div className="artifact-error">
      <p role="alert">{t("无法预览", "Preview unavailable")}</p>
      {excerpt && (
        <span>
          {t("打开", "Open")}
          <ChevronRight size={16} aria-hidden="true" />
        </span>
      )}
    </div>
  );
}

class PreviewBoundary extends Component<{ children: ReactNode; onFailure: () => void }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.onFailure();
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

function Picture({ blob, name, onFailure }: { blob: Blob; name: string; onFailure: () => void }) {
  const image = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    const url = URL.createObjectURL(blob);
    image.current!.src = url;
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return (
    <img
      ref={image}
      alt={name}
      onLoad={({ currentTarget }) => {
        if (!currentTarget.naturalWidth || !currentTarget.naturalHeight) return onFailure();
        const ratio = currentTarget.naturalWidth / currentTarget.naturalHeight;
        currentTarget.style.setProperty("--image-ratio", String(ratio));
      }}
      onError={onFailure}
    />
  );
}

function usePreview(input: ArtifactOpen, active: boolean) {
  const { api } = useCobo();
  const { messageId, blockId, artifactId } = input;
  const [preview, setPreview] = useState<Preview | null>();
  useEffect(() => {
    if (preview !== undefined) {
      if (active) return;
      const timer = setTimeout(() => setPreview(undefined), 400);
      return () => clearTimeout(timer);
    }
    if (!active) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const response = await api.previewArtifact(
          { type: "artifact.open", messageId, blockId, artifactId },
          signal,
        );
        const result = await readPreview(response, signal);
        if (!signal.aborted) setPreview(result);
      } catch {
        if (!signal.aborted) setPreview(null);
      }
    }
    void load();
    return () => controller.abort();
  }, [active, preview, api, messageId, blockId, artifactId]);
  return { preview, fail: () => setPreview(null), retry: () => setPreview(undefined) };
}

function Contents({
  preview,
  name,
  onFailure,
  excerpt = false,
}: {
  preview: Preview | null | undefined;
  name: string;
  onFailure: () => void;
  excerpt?: boolean;
}) {
  const { t, snapshot } = useCobo();
  if (preview === undefined)
    return (
      <LoaderCircle
        className="spin muted"
        size={20}
        aria-label={t("正在预览", "Loading preview")}
      />
    );
  if (!preview) return <Unavailable excerpt={excerpt} />;
  return (
    <PreviewBoundary onFailure={onFailure}>
      {preview.kind === "image" ? (
        <Picture blob={preview.blob} name={name} onFailure={onFailure} />
      ) : (
        <ArtifactDocument
          preview={preview}
          name={name}
          excerpt={excerpt}
          preferences={snapshot!.viewer.preferences}
        />
      )}
    </PreviewBoundary>
  );
}

export function Artifact({
  file,
  messageId,
  blockId,
}: {
  file: ArtifactRef;
  messageId: string;
  blockId: string;
  inlineOnly?: boolean;
}) {
  const { api, t } = useCobo();
  const input: ArtifactOpen = { type: "artifact.open", messageId, blockId, artifactId: file.id };
  const href = api.artifactUrl(input);
  if (canPreview(file)) return <PreviewCard key={href} file={file} input={input} href={href} />;

  const label = fileLabel(file);
  return (
    <a
      className="artifact artifact-download"
      href={href}
      download
      aria-label={`${t("下载", "Download")} ${file.name}`}
      aria-description={label}
    >
      <Paperclip size={18} aria-hidden="true" />
      <bdi>{file.name}</bdi>
      <span className="muted">{label}</span>
      <Download size={17} aria-hidden="true" />
    </a>
  );
}

function PreviewCard({
  file,
  input,
  href,
}: {
  file: ArtifactRef;
  input: ArtifactOpen;
  href: string;
}) {
  const { t } = useCobo();
  const [open, setOpen] = useState(false);
  const [visible, setVisible] = useState(false);
  const wasOpen = useRef(false);
  const resized = useContext(PreviewResized);
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const observer = new IntersectionObserver((entries) =>
      setVisible(entries.at(-1)!.isIntersecting),
    );
    observer.observe(card.current!);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (open === wasOpen.current) return;
    wasOpen.current = open;
    resized();
  }, [open, resized]);
  const { preview: content, fail, retry } = usePreview(input, visible || open);
  const image = file.mime.toLowerCase().startsWith("image/");
  const Icon = fileIcon(file.mime);
  const preview = t("预览", "Preview");
  const download = t("下载", "Download");
  return (
    <div ref={card} className="artifact">
      <section
        className={image ? "artifact-picture" : "artifact-document"}
        aria-label={`${preview} ${file.name}`}
      >
        <div className="artifact-excerpt">
          {visible && !open && (
            <Contents preview={content} name={file.name} onFailure={fail} excerpt />
          )}
        </div>
        {!image && (
          <div className="artifact-title">
            <Icon size={18} aria-hidden="true" />
            <bdi>{file.name}</bdi>
            <ChevronRight size={16} aria-hidden="true" />
          </div>
        )}
      </section>
      <button
        type="button"
        className="artifact-open"
        aria-haspopup="dialog"
        aria-label={`${t("打开", "Open")} ${file.name}`}
        onClick={() => setOpen(true)}
      />
      {open && (
        <Drawer
          open
          title={file.name}
          closeLabel={t("关闭", "Close")}
          onClose={() => setOpen(false)}
        >
          <div className="row artifact-toolbar">
            <span className="muted">{fileLabel(file)}</span>
            <a href={href} download aria-label={download} title={download}>
              <Download size={18} aria-hidden="true" />
            </a>
          </div>
          <section className="artifact-contents" aria-label={preview} tabIndex={0}>
            <Contents preview={content} name={file.name} onFailure={fail} />
            {content === null && (
              <Button type="button" tone="soft" onClick={retry}>
                {t("重试", "Retry")}
              </Button>
            )}
          </section>
        </Drawer>
      )}
    </div>
  );
}
