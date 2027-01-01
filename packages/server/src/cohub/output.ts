import { isWorkPath } from "@cobo/protocol";
import { eq } from "drizzle-orm";
import {
  assistants,
  bots,
  decisions,
  handoffs,
  loops,
  messages,
  workers,
  type CoboDatabase,
} from "../db";
import { fail, type ContentReason } from "../errors";

const runtimeEnvelope =
  /\\?"(?:outputDir|deliveryPath|antiJobs|agentPromptHash)\\?"\s*:|\\?"memory\\?"\s*:\s*\{\s*\\?"(?:shared|personal)\\?"\s*:\s*\[|\bMemory pass:/i;
const uuid = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
const link =
  /(?<![\w@./+%\\-])(?<!javascript:|data:|vbscript:)(?:https?:\/\/|\/w\/)(?:[^\s<>"`(){}“”‘’，。；：！？、（）【】]|\([^\s()]*\))+/gi;
export const privateData =
  /\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{6,}|\b(?:akia|asia)[a-z0-9]{16}\b|:\/\/[^\s/?#]+@|(?:password|passwd|passphrase|secret|token|api[ _-]?key|access[ _-]?key|private[ _-]?key|cookie|密码|密钥|口令|令牌|验证码)["']?\s*[:=：]\s*\S|-----BEGIN [A-Z ]*PRIVATE KEY-----/iu;
const command =
  /\b(?:cohub|cobo)\s*(?:空间|命令行)|\b(?:cohub|cobo)\s+(?:--?\w+|cli|publish|upload|help|version)\b|\bcohub\s+(?:public(?:-files)?|apps|files?|tasks?|cron-jobs|search|generate|models|decision|prompt|run|auth|login|whoami)\b|\bcobo\s+(?:say|tell|report|steer|spawn|wake|notify|card|work|inbox|loop|worker|preferences)\b/gi;
const localPath =
  /(?:file:\/\/|\/(?:workspace|mods|configs)\b|(?<![\w./-])\/(?:tmp|home|root|var\/tmp)\/|\.(?:cohub|agents)\b|(?<!\/api\/)bots\/|(?<!\/api\/bots\/[a-z0-9-]{2,32}\/)memory\/|(?:goals|deliverables)\/)[^\s"<>]*|\b(?:AGENTS\.md|bot\.json|memory\/entries\.json)\b/gi;
const privateEnvelope =
  /(?:\[cobo-|(?:<!--\s*)?\bcobo:profile\b|\/mods\/cobo\/bin\/cobo|\bcobo\s+(?:bot|memory|artifact|decision|notification|hook)\b|\bbot\s+(?:list|tell|report)\b|"(?:deliveryKey|payload|toBotId|handoffId|worktree(?:[_-]?(?:Path|Dir))?|\w*(?:space|session|turn|cohub[_-]?user|cohub[_-]?cron[_-]?job)[_-]?ids?|CO(?:BO|HUB)_\w+)"\s*:)[\s\S]*/i;
const privatePath =
  /(?:\b(?:https?:\/\/)?(?:api\.)?cohub\.live\b|@neta-art\/cohub\b|(?<!\.)\bcohub(?::\/\/|\/)|\/api\/(?:spaces|sessions|turns|mods|internal)\b)[^\s"<>]*/gi;
const privateField =
  /\b(?:CO(?:BO|HUB)_\w+|(?:cohub\s+)?(?:(?:cohub|main|memory|source|target|report|mod|owner|origin|worker|wake)[_-]?)?(?:space|session|turn|cohub[_-]?user|cohub[_-]?cron[_-]?job)[_ -]?ids?|deliveryKey|deliveryPath|output[_-]?Dir|agentPromptHash|cobo-(?:delivery|memory)-v\d+|worktree[_-]?(?:Path|Dir))\b(?:[=:： ]+(?:"[^"\n]*"?|[^\s"<>]*))?/gi;
const platformHierarchy =
  /\b(?:Cohub\s+)?(?:Space|Session|Turn|Mod)(?:\s*[/→|]\s*(?:Space|Session|Turn|Mod)\b)+/g;

// Do not emit a trailing token that may still be part of an ID, path or command.
function stablePrefix(text: string) {
  let end = text.length;
  while (end > 0 && /[\w@./:%["~=?&#$+;-]/.test(text[end - 1])) end--;
  const head = text.slice(0, end);
  return head
    .replace(
      /\b(?:bot|cobo|bearer|cohub|platform|space|session|turn|mod|memory)\s+$|<(?:!(?:--?)?)?\s*$/i,
      "",
    )
    .replace(/(?:\b(?:Space|Session|Turn|Mod)\s*[/→|]\s*){1,4}$/, "")
    .replace(/\b(?:cohub|cobo)\s*(?:空|命|命令)$/i, "")
    .replace(/\bcohub\s+$/i, "");
}

// Inspect decoded text without rewriting the link that the user will receive.
export function normalizedContent(text: string) {
  let value = text.normalize("NFKC");
  if (value.includes("+")) value = value.replace(link, (url) => url.replaceAll("+", " "));
  for (let i = 0; i < 3 && /%[\da-f]{2}/i.test(value); i++) {
    value = value
      .replace(/(?:%[\da-f]{2})+/gi, (part) => {
        try {
          return decodeURIComponent(part);
        } catch {
          return part.replace(/%([0-7][\da-f])/gi, (_, hex) =>
            String.fromCharCode(parseInt(hex, 16)),
          );
        }
      })
      .normalize("NFKC");
  }
  return value.replace(/[\p{Cf}\u034f]/gu, "");
}

const trailingPunctuation = /[.,!?:;'}\]]+$/;

function workPathname(raw: string) {
  const path = raw.replace(trailingPunctuation, "").split(/[?#]/, 1)[0];
  if (!isWorkPath(path) || /%(?![\da-f]{2})/i.test(raw)) return;
  if (/[\\\p{Cc}]|(?:javascript|data|vbscript):|\/\/|\/api\//iu.test(normalizedContent(raw)))
    return;
  return path;
}

export function normalizeWorkLinks(text: string, origin: string) {
  return text.replace(link, (raw) => {
    const url = URL.parse(raw);
    if (!url || url.origin !== origin) return raw;
    const path = raw.slice(origin.length);
    if (raw.slice(0, origin.length) === origin && workPathname(path)) return path;
    if (path.startsWith("/w/") || url.pathname.startsWith("/w/")) fail("invalid_request");
    return raw;
  });
}

function external(raw: string) {
  if (/^https?:\/\/\/|\\|%(?![\da-f]{2})/i.test(raw)) return false;
  const url = URL.parse(raw);
  if (!url || url.username || url.password) return false;
  const host = url.hostname.replace(/\.$/, "");
  return (
    (host.startsWith("[")
      ? /^\[[23][\da-f]{3}:/i.test(host)
      : /^(?:[\w-]+\.)+[\w-]+$/.test(host)) &&
    !/(?:^|\.)(?:localhost|local|internal|cohub\.live)$/.test(host) &&
    !/^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168)\./.test(host) &&
    !/^\/api\/(?:internal|spaces|sessions|turns|mods)\b/i.test(url.pathname)
  );
}

function maskUnknownIds(text: string) {
  function plain(part: string) {
    const masked = part.replace(uuid, "[private]");
    return normalizedContent(masked).search(uuid) < 0 ? masked : "[private]";
  }
  let index = 0;
  let result = "";
  for (const match of text.matchAll(link)) {
    const raw = match[0];
    // Only the durable identity is public. Inspect query, fragment and surrounding text as usual.
    const allowed = raw.startsWith("/w/") ? workPathname(raw) : external(raw) ? raw : undefined;
    if (!allowed || (allowed.startsWith("/w/") && allowed.includes("/", 3))) continue;
    result += plain(text.slice(index, match.index)) + allowed;
    index = match.index + allowed.length;
  }
  return result + plain(text.slice(index));
}

export function outputFilter(db: CoboDatabase, userId: string, turnId?: string) {
  const ids = new Set<string>();
  const opaque = new Set<string>();
  function add(...values: (string | null | undefined)[]) {
    for (const value of values) {
      if (!value) continue;
      if ((value.length === 36 && value.search(uuid) === 0) || /^[\da-f]{32}$/i.test(value))
        ids.add(value.toLowerCase().replaceAll("-", ""));
      else opaque.add(value);
    }
  }
  add(turnId);
  const owner = db.select().from(assistants).where(eq(assistants.userId, userId)).get();
  add(owner?.cohubSpaceId, owner?.mainSessionId, owner?.memorySessionId);
  for (const row of db
    .select({ main: bots.mainSessionId, memory: bots.memorySessionId })
    .from(bots)
    .where(eq(bots.userId, userId))
    .all())
    add(row.main, row.memory);
  for (const row of db
    .select({
      id: handoffs.id,
      source: handoffs.sourceTurnId,
      target: handoffs.targetTurnId,
      report: handoffs.reportTurnId,
    })
    .from(handoffs)
    .where(eq(handoffs.userId, userId))
    .all())
    add(row.id, row.source, row.target, row.report);
  for (const row of db
    .select({
      id: workers.id,
      space: workers.cohubSpaceId,
      owner: workers.ownerSessionId,
      session: workers.sessionId,
      turn: workers.turnId,
      wake: workers.wakeTurnId,
    })
    .from(workers)
    .where(eq(workers.userId, userId))
    .all())
    add(row.id, row.space, row.owner, row.session, row.turn, row.wake);
  for (const table of [messages, decisions]) {
    for (const row of db
      .select({ session: table.cohubSessionId, turn: table.cohubTurnId })
      .from(table)
      .where(eq(table.userId, userId))
      .all())
      add(row.session, row.turn);
  }
  for (const row of db
    .select({ cron: loops.cohubCronJobId, run: loops.runJson })
    .from(loops)
    .where(eq(loops.userId, userId))
    .all())
    add(row.cron, row.run?.turnId);

  const otherIds = [...opaque].sort((a, b) => b.length - a.length);
  function inspect(text: string, decoded = false) {
    let reason: ContentReason | undefined;
    function mask(kind: ContentReason) {
      reason ??= kind;
      return "[private]";
    }
    text = text.replace(uuid, (id) =>
      ids.has(id.toLowerCase().replaceAll("-", "")) ? mask("internal_id") : id,
    );
    text = text.replace(/[0-9a-f]{32,}/gi, (run) => {
      const hex = run.toLowerCase();
      for (let i = 0; i <= hex.length - 32; i++) {
        if (ids.has(hex.slice(i, i + 32))) return mask("internal_id");
      }
      return run;
    });
    for (const id of otherIds) {
      if (text.includes(id)) text = text.replaceAll(id, mask("internal_id"));
    }
    const envelope = text.search(runtimeEnvelope);
    if (envelope >= 0) {
      const start = text.indexOf("{");
      text =
        text.slice(0, start >= 0 && start < envelope ? start : envelope) + mask("infrastructure");
    }
    text = text
      .replace(link, (value) => {
        if (privateData.test(value)) return mask("credential");
        // Validate literal link boundaries only once: NFKC also changes surrounding punctuation.
        if (decoded) return value;
        if (value.startsWith("/w/")) return workPathname(value) ? value : mask("unsafe_content");
        const url = URL.parse(value.replace(trailingPunctuation, ""));
        if (url && isWorkPath(url.pathname)) return mask("unsafe_content");
        return value;
      })
      .replace(privateEnvelope, () => mask("infrastructure"))
      .replace(privatePath, () => mask("infrastructure"))
      .replace(localPath, () => mask("local_path"))
      .replace(privateField, () => mask("infrastructure"))
      .replace(platformHierarchy, () => mask("infrastructure"))
      .replace(command, () => mask("infrastructure"))
      .replace(/\b(?:Cohub\s+)?(?:Space|Session|Turn|Mod)\s*[:：=]\s*[^\s"<>]*/g, () =>
        mask("infrastructure"),
      )
      .replace(
        /\b(?:Cohub(?:\s+(?:Space|Session|Turn|Mod)s?|-[\w-]+)|platform\s+Mod|SpaceFS|worktrees?|session\.turn\.finalized|space\.fs\.changed)\b/gi,
        () => mask("infrastructure"),
      )
      .replace(/\bBearer\s+[\w.~-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+/gi, () => mask("credential"));
    return { text, reason };
  }
  function filter(text: string, partial: boolean | "product-id" = false) {
    const result = inspect(partial === true ? stablePrefix(text) : text);
    const normalized = normalizedContent(result.text);
    if (normalized !== result.text) {
      const checked = inspect(normalized, true);
      if (checked.reason) return { text: "[private]", reason: checked.reason };
    }
    if (
      partial !== "product-id" &&
      (result.text.search(uuid) >= 0 || normalized.search(uuid) >= 0)
    ) {
      const masked = maskUnknownIds(result.text);
      if (masked !== result.text)
        return { text: masked, reason: result.reason ?? ("internal_id" as const) };
    }
    return result;
  }
  return Object.assign(
    (text: string, partial?: boolean | "product-id") => filter(text, partial).text,
    { reason: (text: string) => filter(text).reason },
  );
}
