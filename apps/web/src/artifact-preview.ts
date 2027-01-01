import type { ArtifactRef } from "@cobo/protocol";
import type { htmlPreview } from "./artifact-html";

const MiB = 1024 * 1024;
const previewText = new Set([
  "text/plain",
  "text/markdown",
  "text/x-markdown",
  "text/html",
  "text/csv",
  "application/json",
  "text/javascript",
  "application/javascript",
  "text/typescript",
  "application/typescript",
  "text/css",
  "text/x-python",
  "text/x-shellscript",
  "application/yaml",
  "text/yaml",
  "application/toml",
  "application/sql",
]);

export function canPreview({ mime, size = 0 }: ArtifactRef) {
  if (/^image\/(png|jpeg|gif|webp)$/i.test(mime)) return size <= 12 * MiB;
  return previewText.has(mime.toLowerCase()) && size <= 2 * MiB;
}

function formatBytes(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < MiB) return `${Number((size / 1024).toFixed(1))} KiB`;
  return `${Number((size / MiB).toFixed(1))} MiB`;
}

export function fileLabel({ name, mime, size }: ArtifactRef) {
  const ext = /\.(tar\.gz|[a-z0-9]+)$/i.exec(name)?.[1];
  const label = /^text\/(x-)?markdown$/i.test(mime)
    ? "Markdown"
    : (ext ?? mime.split("/").at(-1)!.replace(/^x-/, "")).toUpperCase();
  return size === undefined ? label : `${label} · ${formatBytes(size)}`;
}

export type Preview =
  | { kind: "image"; blob: Blob }
  | { kind: "markdown" | "code"; text: string }
  | { kind: "html"; render: ReturnType<typeof htmlPreview> };

export async function readPreview(response: Response, signal: AbortSignal): Promise<Preview> {
  const kind = response.headers.get("X-Cobo-Preview");
  const type = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (kind === "image" && type && /^image\/(png|jpeg|gif|webp)$/.test(type))
    return { kind, blob: await response.blob() };
  if (type === "text/plain") {
    if (kind === "markdown" || kind === "code") return { kind, text: await response.text() };
    if (kind === "html") {
      const [text, { htmlPreview }] = await Promise.all([
        response.text(),
        import("./artifact-html"),
      ]);
      signal.throwIfAborted();
      return { kind, render: htmlPreview(text) };
    }
  }
  await response.body?.cancel();
  throw new Error("Unsupported preview format");
}
