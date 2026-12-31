import { eq } from "drizzle-orm";
import { assistants, bots, handoffs, messages, type CoboDatabase } from "../db";

// Do not emit a trailing token that may still be part of an ID, path or command.
function stablePrefix(text: string) {
  let end = text.length;
  while (end > 0 && /[\w./:%["~-]/.test(text[end - 1])) end--;
  const head = text.slice(0, end);
  return head.replace(/\b(?:bot|cobo|bearer)\s+$|\b(?:spaceId|sessionId|turnId)[=: ]+$/i, "");
}

export function outputFilter(db: CoboDatabase, userId: string, turnId?: string) {
  const ids = new Set<string | null | undefined>([turnId]);
  ids.add(
    db
      .select({ id: assistants.cohubSpaceId })
      .from(assistants)
      .where(eq(assistants.userId, userId))
      .get()?.id,
  );
  for (const row of db
    .select({ main: bots.mainSessionId, memory: bots.memorySessionId })
    .from(bots)
    .where(eq(bots.userId, userId))
    .all()) {
    ids.add(row.main);
    ids.add(row.memory);
  }
  for (const row of db
    .select({
      source: handoffs.sourceTurnId,
      target: handoffs.targetTurnId,
      report: handoffs.reportTurnId,
    })
    .from(handoffs)
    .where(eq(handoffs.userId, userId))
    .all()) {
    ids.add(row.source);
    ids.add(row.target);
    ids.add(row.report);
  }
  const turns = new Set(
    db
      .select({ id: messages.cohubTurnId })
      .from(messages)
      .where(eq(messages.userId, userId))
      .all()
      .map((row) => row.id),
  );
  const privateIds = [...ids]
    .filter((id): id is string => !!id)
    .sort((a, b) => b.length - a.length);
  return (text: string, partial = false) => {
    if (partial) text = stablePrefix(text);
    text = text.replace(/[\w-]+/g, (token) => (turns.has(token) ? "[private]" : token));
    for (const id of privateIds) text = text.replaceAll(id, "[private]");
    return text
      .replace(
        /(?:\[cobo-|\/mods\/cobo\/bin\/cobo|\bcobo\s+(?:bot|memory|artifact|decision|notification|hook)\b|\bbot\s+(?:list|tell|report)\b|"(?:deliveryKey|payload|toBotId|handoffId|\w*(?:spaceId|sessionId|turnId)|CO(?:BO|HUB)_\w+)"\s*:)[\s\S]*/gi,
        "[private]",
      )
      .replace(
        /(?:\/workspace\/|\/mods\/|\.(?:cohub|agents)\/|(?:bots|memory|goals|deliverables)\/)[^\s"<>]*|\b(?:AGENTS\.md|bot\.json)\b/gi,
        "[private]",
      )
      .replace(
        /\b(?:CO(?:BO|HUB)_[A-Z_]+|(?:cohub|main|memory|source|target|report)?(?:spaceId|sessionId|turnId))\b(?:[=: ]+[^\s"<>]+)?/gi,
        "[private]",
      )
      .replace(/\bBearer\s+[\w.~-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+/gi, "[private]");
  };
}
