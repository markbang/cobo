import type { BotHandoff, ThreadItem, WorkbenchSnapshot } from "@cobo/protocol";
import type { Locale } from "./model";
import { unconfirmed, type Outgoing } from "./outbox";
import { timeline } from "./team-model";

const gap = 5 * 60_000;

type Row = {
  item: ThreadItem | BotHandoff;
  time?: Date;
  continued: boolean;
  outgoing?: Outgoing;
};

export function conversationRows(
  snapshot: WorkbenchSnapshot,
  slug: string,
  pending: Outgoing[] = [],
) {
  const rows: Row[] = [];
  const messages: Pick<Row, "item" | "outgoing">[] = timeline(snapshot, slug).map((item) => ({
    item,
  }));
  for (const entry of unconfirmed(snapshot, pending)) {
    if (entry.botId !== slug) continue;
    const item: ThreadItem = {
      id: entry.clientRequestId,
      clientRequestId: entry.clientRequestId,
      botId: slug,
      role: "user",
      status: "streaming",
      createdAt: entry.createdAt,
      parts: [{ type: "markdown", text: entry.text }],
    };
    const anchor = entry.before
      ? messages.findIndex(({ item }) => "role" in item && item.clientRequestId === entry.before)
      : -1;
    messages.splice(anchor === -1 ? messages.length : anchor, 0, { item, outgoing: entry });
  }
  for (const { item, outgoing } of messages) {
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
      outgoing,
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
