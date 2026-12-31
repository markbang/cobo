import type { SessionFileRecord, SessionTurnRecord } from "@neta-art/cohub";
import type { DeliveryTarget } from "./types";

const formats = new Map([
  ["md", "text/markdown"],
  ["txt", "text/plain"],
  ["csv", "text/csv"],
  ["json", "application/json"],
  ["html", "text/html"],
]);

export function deliveryMime(name: string) {
  const match = /^[\p{Script=Han}a-zA-Z0-9_-]{1,80}\.([a-zA-Z]+)$/u.exec(name);
  const mime = match && formats.get(match[1].toLowerCase());
  if (!mime) throw new Error("Invalid output filename");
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
  deliveryMime(file.path.slice(prefix.length));
  return file.path;
}
