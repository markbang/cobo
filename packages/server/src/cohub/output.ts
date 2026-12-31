import { eq } from "drizzle-orm";
import { assistants, bots, handoffs, messages, type CoboDatabase } from "../db";

const runtimeEnvelope =
  /\\?"(?:outputDir|deliveryPath|antiJobs|agentPromptHash)\\?"\s*:|\\?"memory\\?"\s*:\s*\{\s*\\?"(?:shared|personal)\\?"\s*:\s*\[|\bMemory pass:/i;
const uuid = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
const privateEnvelope =
  /(?:\[cobo-|(?:<!--\s*)?\bcobo:profile\b|\/mods\/cobo\/bin\/cobo|\bcobo\s+(?:bot|memory|artifact|decision|notification|hook)\b|\bbot\s+(?:list|tell|report)\b|"(?:deliveryKey|payload|toBotId|handoffId|worktree(?:[_-]?(?:Path|Dir))?|\w*(?:space|session|turn|cohub[_-]?user|cohub[_-]?cron[_-]?job)[_-]?ids?|CO(?:BO|HUB)_\w+)"\s*:)[\s\S]*/i;
const privatePath =
  /(?:\b(?:https?:\/\/)?(?:api\.)?cohub\.live\b|@neta-art\/cohub\b|\bcohub(?::\/\/|\/)|\/(?:workspace|mods|configs)\b|(?<![\w./-])\/(?:tmp|home|root)\/|\/api\/(?:spaces|sessions|turns|mods|internal\/agent)\b|\.(?:cohub|agents)\b|(?<!\/api\/)bots\/|(?<!\/api\/bots\/[a-z0-9-]{2,32}\/)memory\/|(?:goals|deliverables)\/)[^\s"<>]*|\b(?:AGENTS\.md|bot\.json|memory\/entries\.json)\b/gi;
const privateField =
  /\b(?:CO(?:BO|HUB)_\w+|(?:cohub\s+)?(?:(?:cohub|main|memory|source|target|report|mod)[_-]?)?(?:space|session|turn|cohub[_-]?user|cohub[_-]?cron[_-]?job)[_ -]?ids?|deliveryKey|deliveryPath|output[_-]?Dir|agentPromptHash|cobo-(?:delivery|memory)-v\d+|worktree[_-]?(?:Path|Dir))\b(?:[=:： ]+(?:"[^"\n]*"?|[^\s"<>]*))?/gi;
const platformHierarchy =
  /\b(?:Cohub\s+)?(?:Space|Session|Turn|Mod)(?:\s*[/→|]\s*(?:Space|Session|Turn|Mod)\b)+/g;

// Do not emit a trailing token that may still be part of an ID, path or command.
function stablePrefix(text: string) {
  let end = text.length;
  while (end > 0 && /[\w@./:%["~=-]/.test(text[end - 1])) end--;
  const head = text.slice(0, end);
  return head
    .replace(
      /\b(?:bot|cobo|bearer|cohub|platform|space|session|turn|mod|memory)\s+$|<(?:!(?:--?)?)?\s*$/i,
      "",
    )
    .replace(/(?:\b(?:Space|Session|Turn|Mod)\s*[/→|]\s*){1,4}$/, "")
    .replace(/\bcohub\s+$/i, "");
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
  return (text: string, partial: boolean | "product-id" = false) => {
    if (partial === true) text = stablePrefix(text);
    text = text.replace(/[\w-]+/g, (token) => (turns.has(token) ? "[private]" : token));
    for (const id of privateIds) text = text.replaceAll(id, "[private]");
    const envelope = text.search(runtimeEnvelope);
    if (envelope >= 0) {
      const start = text.indexOf("{");
      text = text.slice(0, start >= 0 && start < envelope ? start : envelope) + "[private]";
    }
    if (partial !== "product-id") text = text.replace(uuid, "[private]");
    return text
      .replace(privateEnvelope, "[private]")
      .replace(privatePath, "[private]")
      .replace(privateField, "[private]")
      .replace(platformHierarchy, "[private]")
      .replace(/\b(?:Cohub\s+)?(?:Space|Session|Turn|Mod)\s*[:：=]\s*[^\s"<>]*/g, "[private]")
      .replace(
        /\b(?:Cohub(?:\s+(?:Space|Session|Turn|Mod)s?|-[\w-]+)|platform\s+Mod|SpaceFS|worktrees?|session\.turn\.finalized|space\.fs\.changed)\b/gi,
        "[private]",
      )
      .replace(/\bBearer\s+[\w.~-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+/gi, "[private]");
  };
}
