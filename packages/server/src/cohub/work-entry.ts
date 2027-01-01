import { isWorkPath, workSlug, type WorkCard } from "@cobo/protocol";
import {
  isTextMime,
  mimeTypeForPath,
  type AppContent,
  type AppDetailResponse,
} from "@neta-art/cohub";
import { z } from "zod";

const id = z.uuid().lowercase();

type WorkEntry = {
  url: string;
  workType: WorkCard["workType"];
  mime?: string;
  size?: number;
};

function entryUrl({ app, content }: AppDetailResponse): string | null {
  if (app.targetType === "port") {
    const port = app.targetRef;
    if (
      (port !== "3000" && port !== "5173") ||
      content?.kind !== "port" ||
      content.port !== port ||
      app.assetKey != null
    )
      return null;
    return `https://s-${app.spaceId}-${port}.cohub.live/`;
  }
  if (app.targetType !== "file" && app.targetType !== "directory") return null;
  const key = app.assetKey;
  if (typeof key !== "string") return null;
  // Older versions placed the entry directly under the revision, without content/.
  const match = /^(?:dev\/)?w\/([^/]+)\/([^/]+)\/[\w-]+\/(?:content\/)?[\w-][\w.-]*$/.exec(key);
  if (!match || match[1] !== app.spaceId || match[2] !== app.slug) return null;
  return `https://works.cohub.live/${key}`;
}

function fileEntry(content: Extract<AppContent, { kind: "file" }>, url: string): WorkEntry | null {
  const size = content.sizeBytes;
  if (!Number.isSafeInteger(size) || size < 0) return null;
  if (content.mimeType !== null && typeof content.mimeType !== "string") return null;
  const mime =
    content.mimeType?.split(";", 1)[0].trim().toLowerCase() || mimeTypeForPath(content.path);
  if (!mime) return { url, workType: "file", size };
  if (mime === "text/html") return { url, workType: "web", mime, size };
  if (isTextMime(mime)) return { url, workType: "text", mime, size };
  const type = mime.split("/", 1)[0];
  const workType = type === "image" || type === "video" || type === "audio" ? type : "file";
  return { url, workType, mime, size };
}

function boardEntry({ owner, space, app, publicUrl }: AppDetailResponse): WorkEntry | null {
  const username = owner?.username;
  if (
    typeof username !== "string" ||
    typeof space.slug !== "string" ||
    !isWorkPath(`/w/${username}/${space.slug}/${app.slug}`)
  )
    return null;
  const page = `https://cohub.live/${username}/${space.slug}/w/${app.slug}`;
  if (publicUrl != null && publicUrl !== page) return null;
  return { url: `${page}?embed=1`, workType: "board" };
}

function resolveEntry(detail: AppDetailResponse): WorkEntry | null {
  const { app, content, space, version } = detail;
  if (
    app?.status !== "published" ||
    !id.safeParse(app.id).success ||
    !id.safeParse(app.spaceId).success ||
    !workSlug.safeParse(app.slug).success ||
    app.spaceId !== space?.id ||
    (content && content.targetType !== app.targetType) ||
    (version && version.id !== app.currentVersionId)
  )
    return null;

  const url = entryUrl(detail);
  if (!url || (content && (!app.currentVersionId || content.url !== url))) return null;
  if (!content || content.kind === "web")
    return /\.html?$/i.test(url) ? { url, workType: "web" } : null;
  if (content.kind === "port") return app.targetType === "port" ? { url, workType: "web" } : null;
  if (app.targetType !== "file" || typeof content.path !== "string") return null;
  if (content.kind === "board") {
    if (content.versionId !== app.currentVersionId || !url.endsWith("/board.json")) return null;
    return boardEntry(detail);
  }
  if (content.kind === "file") return fileEntry(content, url);
  return null;
}

export function workEntry(detail: AppDetailResponse): WorkEntry | null {
  const entry = resolveEntry(detail);
  if (!entry || new URL(entry.url).origin === URL.parse(process.env.COBO_ORIGIN ?? "")?.origin)
    return null;
  return entry;
}
