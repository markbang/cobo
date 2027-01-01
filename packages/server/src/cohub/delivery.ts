import type { SessionFileRecord, SessionTurnRecord } from "@neta-art/cohub";
import type { DeliveryTarget } from "./types";

const legacyFormats = new Map([
  ["md", "text/markdown"],
  ["txt", "text/plain"],
  ["csv", "text/csv"],
  ["json", "application/json"],
  ["html", "text/html"],
]);

const textFormats = new Map([
  ...legacyFormats,
  ["markdown", "text/markdown"],
  ["htm", "text/html"],
  ["js", "text/javascript"],
  ["mjs", "text/javascript"],
  ["cjs", "text/javascript"],
  ["jsx", "text/javascript"],
  ["ts", "text/typescript"],
  ["tsx", "text/typescript"],
  ["css", "text/css"],
  ["py", "text/x-python"],
  ["sh", "text/x-shellscript"],
  ["yaml", "application/yaml"],
  ["yml", "application/yaml"],
  ["toml", "application/toml"],
  ["sql", "application/sql"],
]);

export const textMimes: ReadonlySet<string> = new Set(textFormats.values());

const formats = new Map([
  ...textFormats,
  ["apk", "application/vnd.android.package-archive"],
  ["zip", "application/zip"],
  ["tar.gz", "application/gzip"],
  ["tgz", "application/gzip"],
  ["dmg", "application/x-apple-diskimage"],
  ["exe", "application/vnd.microsoft.portable-executable"],
  ["msi", "application/x-msi"],
  ["deb", "application/vnd.debian.binary-package"],
  ["appimage", "application/x-appimage"],
  ["pdf", "application/pdf"],
  ["doc", "application/msword"],
  ["xls", "application/vnd.ms-excel"],
  ["ppt", "application/vnd.ms-powerpoint"],
  ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["webp", "image/webp"],
  ["gif", "image/gif"],
]);

export function deliveryMime(name: string) {
  const suffix = /\.(tar\.gz|[a-z]+)$/i.exec(name);
  if (!suffix) throw new Error("Invalid output filename");
  const mime = formats.get(suffix[1].toLowerCase());
  const stem = name.slice(0, suffix.index);
  const previous = stem.lastIndexOf(".");
  if (
    !mime ||
    Buffer.byteLength(name) > 255 ||
    !/^[\p{L}\p{N}_()+. -]+$/u.test(stem) ||
    !/[\p{L}\p{N}]/u.test(stem) ||
    /^[. ]|[. ]$|\.\.|\. | \./.test(stem) ||
    /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(stem) ||
    (previous >= 0 && formats.has(stem.slice(previous + 1).toLowerCase()))
  )
    throw new Error("Invalid output filename");
  return mime;
}

export function writtenFile(
  { outputDir, legacyPath }: DeliveryTarget,
  turn: SessionTurnRecord,
  changes: SessionFileRecord[],
) {
  const prefix = `${outputDir}/`;
  const files = changes.filter((file) => file.path.startsWith(prefix));
  if (!files.length) {
    // Ignore ordinary scratch work, not attempts to deliver into another task or bot.
    if (
      changes.some(
        (file) => file.lastTurnId === turn.id && /(?:^|\/)deliverables\//.test(file.path),
      )
    )
      throw new Error("Unexpected delivery directory");
    return;
  }
  const [file] = files;
  if (
    files.length !== 1 ||
    (legacyPath && file.path !== legacyPath) ||
    file.lastTurnId !== turn.id ||
    !Number.isSafeInteger(turn.sequence) ||
    file.lastTurnSequence !== turn.sequence ||
    !Array.isArray(file.kinds) ||
    !file.kinds.includes("write")
  )
    throw new Error("Missing write evidence");
  const name = file.path.slice(prefix.length);
  const match = /^[\p{Script=Han}a-zA-Z0-9_-]{1,80}\.([a-zA-Z]+)$/u.exec(name);
  if (!match || !legacyFormats.has(match[1].toLowerCase()))
    throw new Error("Invalid output filename");
  return file.path;
}
