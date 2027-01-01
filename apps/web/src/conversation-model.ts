import type { BotHandoff, ThreadItem, WorkbenchSnapshot } from "@cobo/protocol";
import type { Locale } from "./model";
import { timeline } from "./team-model";

const gap = 5 * 60_000;

type Row = {
  item: ThreadItem | BotHandoff;
  time?: Date;
  continued: boolean;
};

export function conversationRows(snapshot: WorkbenchSnapshot, slug: string) {
  const rows: Row[] = [];
  for (const item of timeline(snapshot, slug)) {
    if ("role" in item) {
      if (
        item.role === "assistant" &&
        !item.parts.length &&
        (item.status === "complete" || (snapshot.agent && item.status === "streaming"))
      )
        continue;
    } else {
      const other = item.fromBotId === slug ? item.toBotId : item.fromBotId;
      if (!snapshot.bots?.some((bot) => bot.slug === other)) continue;
    }
    const previous = rows.at(-1)?.item;
    const date = new Date(item.createdAt);
    const separate =
      !previous ||
      item.createdAt < previous.createdAt ||
      item.createdAt - previous.createdAt >= gap ||
      date.toDateString() !== new Date(previous.createdAt).toDateString();
    rows.push({
      item,
      time: separate && Number.isFinite(date.getTime()) ? date : undefined,
      continued: !separate && "role" in previous && "role" in item && item.role === previous.role,
    });
  }
  return rows;
}

export function timeLabel(date: Date, locale: Locale, today = new Date()) {
  return date.toLocaleString(locale, {
    ...(date.toDateString() !== today.toDateString() && { month: "short", day: "numeric" }),
    ...(date.getFullYear() !== today.getFullYear() && { year: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}
