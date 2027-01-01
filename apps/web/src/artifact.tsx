import type { ArtifactOpen, ArtifactRef } from "@cobo/protocol";
import { Drawer } from "@cobo/ui";
import {
  ChevronDown,
  Download,
  File,
  FileCode,
  FileImage,
  FileText,
  LoaderCircle,
  PanelsTopLeft,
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
import { canPreview, fileLabel, readPreview, type Preview } from "./artifact-preview";
import { useCobo } from "./connection";
import { Prose } from "./prose";
import "./artifact.css";

export const PreviewResized = createContext<() => void>(() => {});

function fileIcon(mime: string) {
  const type = mime.toLowerCase();
  if (type === "text/html") return PanelsTopLeft;
  if (type === "text/markdown" || type === "text/x-markdown") return FileText;
  return type.startsWith("image/") ? FileImage : FileCode;
}

function Unavailable() {
  const { t, snapshot } = useCobo();
  return (
    <p className="muted" role="status">
      {snapshot!.agent
        ? t(
            "文件可能已更改或无法读取。请让成员重新交付。",
            "The file may have changed or become unavailable. Ask the teammate for a fresh copy.",
          )
        : t(
            "无法预览，请下载原文件查看。",
            "Preview unavailable. Download the original to view it.",
          )}
    </p>
  );
}

class PreviewBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <Unavailable /> : this.props.children;
  }
}

function Picture({ blob, name }: { blob: Blob; name: string }) {
  const image = useRef<HTMLImageElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (failed) return;
    const url = URL.createObjectURL(blob);
    image.current!.src = url;
    return () => URL.revokeObjectURL(url);
  }, [blob, failed]);
  if (failed) return <Unavailable />;
  return <img ref={image} alt={name} onError={() => setFailed(true)} />;
}

function usePreview(input: ArtifactOpen, active: boolean) {
  const { api, locale, snapshot } = useCobo();
  const { theme } = snapshot!.viewer.preferences;
  const { messageId, blockId, artifactId } = input;
  const [preview, setPreview] = useState<Preview | null>();
  useEffect(() => {
    if (!active) {
      setPreview(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const response = await api.previewArtifact(
          { type: "artifact.open", messageId, blockId, artifactId },
          signal,
        );
        const result = await readPreview(response, signal, { locale, theme });
        if (!signal.aborted) setPreview(result);
      } catch {
        if (!signal.aborted) setPreview(null);
      }
    }
    void load();
    return () => controller.abort();
  }, [active, api, messageId, blockId, artifactId, locale, theme]);
  return preview;
}

function Contents({ preview, name }: { preview: Preview | null | undefined; name: string }) {
  const { t } = useCobo();
  if (preview === undefined)
    return (
      <LoaderCircle
        className="spin muted"
        size={20}
        aria-label={t("正在预览", "Loading preview")}
      />
    );
  if (!preview) return <Unavailable />;
  switch (preview.kind) {
    case "markdown":
      return <Prose text={preview.text} preview />;
    case "code":
      return (
        <pre>
          <code>{preview.text}</code>
        </pre>
      );
    case "image":
      return <Picture blob={preview.blob} name={name} />;
    case "html":
      return <iframe title={name} sandbox="" referrerPolicy="no-referrer" srcDoc={preview.text} />;
  }
}

export function Artifact({
  file,
  messageId,
  blockId,
  inlineOnly = false,
}: {
  file: ArtifactRef;
  messageId: string;
  blockId: string;
  inlineOnly?: boolean;
}) {
  const { api, t } = useCobo();
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const resized = useContext(PreviewResized);
  const card = useRef<HTMLDivElement>(null);
  const wasExpanded = useRef(false);
  useLayoutEffect(() => {
    if (expanded === wasExpanded.current) return;
    wasExpanded.current = expanded;
    if (expanded) card.current?.scrollIntoView({ block: "nearest" });
    resized();
  }, [expanded, resized]);
  const input: ArtifactOpen = { type: "artifact.open", messageId, blockId, artifactId: file.id };
  const href = api.artifactUrl(input);
  const previewable = canPreview(file);
  const content = usePreview(input, previewable && (open || expanded));
  const Icon = previewable ? fileIcon(file.mime) : File;
  const label = fileLabel(file);
  const info = (
    <>
      <Icon size={23} aria-hidden="true" />
      <span className="artifact-info">
        <bdi>{file.name}</bdi>
        <span className="muted">{label}</span>
      </span>
    </>
  );
  const download = t("下载", "Download");
  if (!previewable)
    return (
      <div className="artifact">
        <a
          className="artifact-download"
          href={href}
          download
          aria-label={`${download} ${file.name}`}
          aria-description={label}
        >
          {info}
          <span>
            <Download size={17} aria-hidden="true" />
            {download}
          </span>
        </a>
      </div>
    );
  const preview = t("预览", "Preview");
  const toggle = expanded ? t("收起", "Hide") : preview;
  const contents = (
    <PreviewBoundary key={href}>
      <Contents preview={content} name={file.name} />
    </PreviewBoundary>
  );
  return (
    <div ref={card} className="artifact">
      <button
        type="button"
        aria-haspopup={inlineOnly ? undefined : "dialog"}
        aria-expanded={inlineOnly ? expanded : undefined}
        aria-label={`${inlineOnly ? toggle : t("打开", "Open")} ${file.name}`}
        onClick={() => (inlineOnly ? setExpanded(!expanded) : setOpen(true))}
      >
        {info}
        {inlineOnly && <ChevronDown size={17} aria-hidden="true" />}
      </button>
      {!inlineOnly && (
        <button
          type="button"
          className="artifact-toggle"
          aria-expanded={expanded}
          aria-label={`${toggle} ${file.name}`}
          onClick={() => setExpanded(!expanded)}
        >
          {toggle}
          <ChevronDown size={15} aria-hidden="true" />
        </button>
      )}
      <a href={href} download aria-label={`${download} ${file.name}`} title={download}>
        <Download size={18} aria-hidden="true" />
      </a>
      {expanded && (
        <section
          className="artifact-contents artifact-inline"
          aria-label={`${preview} ${file.name}`}
          tabIndex={0}
        >
          {contents}
        </section>
      )}
      {open && (
        <Drawer
          open
          title={file.name}
          closeLabel={t("关闭", "Close")}
          onClose={() => setOpen(false)}
        >
          <div className="row">
            <span className="muted">{label}</span>
            <a href={href} download>
              <Download size={16} aria-hidden="true" />
              {download}
            </a>
          </div>
          <section className="artifact-contents" aria-label={preview} tabIndex={0}>
            {contents}
          </section>
        </Drawer>
      )}
    </div>
  );
}
