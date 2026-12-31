import type { MessagePart, WorkbenchEvent, WorkbenchSnapshot } from "./contracts";

export function appendParts(previous: MessagePart[], added: MessagePart[]): MessagePart[] {
  const parts = [...previous];
  for (const part of added) {
    const last = parts.at(-1);
    if (last?.type === "markdown" && part.type === "markdown") {
      parts[parts.length - 1] = { type: "markdown", text: last.text + part.text };
    } else {
      if (
        part.type === "interaction" &&
        parts.some((other) => other.type === "interaction" && other.blockId === part.blockId)
      ) {
        throw new Error("Duplicate block");
      }
      parts.push(part);
    }
  }
  return parts;
}

/** SSE id is the per-viewer cursor. Replay gaps are repaired by a newer snapshot. */
export function applyEvent(
  current: WorkbenchSnapshot,
  cursor: number,
  event: WorkbenchEvent,
): WorkbenchSnapshot {
  if (cursor <= current.cursor) return current;
  if (event.type === "snapshot") {
    if (event.snapshot.cursor !== cursor) throw new Error("Snapshot cursor mismatch");
    if (event.snapshot.viewer.id !== current.viewer.id) throw new Error("Snapshot viewer mismatch");
    return event.snapshot;
  }
  const index = current.thread.findIndex((item) => item.id === event.messageId);
  const item = current.thread[index];
  if (item?.role !== "assistant" || item.status !== "streaming")
    throw new Error("Missing active reply");
  const updated = { ...item, parts: appendParts(item.parts, event.parts) };
  return { ...current, cursor, thread: current.thread.with(index, updated) };
}
