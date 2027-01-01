import { BotId, type ThreadItem } from "@cobo/protocol";
import { z } from "zod";
import { parse } from "./errors";
import type { Workspace } from "./service";

const historyQuery = z.strictObject({
  query: z
    .string()
    .max(32000)
    .refine((text) => !!text.trim() && text.isWellFormed() && !text.includes("\0")),
  bot: BotId.optional(),
  limit: z.int().min(1).max(20).default(10),
  context: z.int().min(0).max(3).default(0),
});

type Quote = { botId: string; role: ThreadItem["role"]; text: string; createdAt: number };
type Hit = Quote & { seq: number };
const fields = "m.bot_id AS botId, t.role, t.body AS text, m.created_at AS createdAt";
const hex = (value: string) => Buffer.from(value).toString("hex").toUpperCase();

function expression(userId: string, botId: string | null, query: string) {
  // Hex makes even two ASCII bytes a trigram phrase. For one byte include every
  // possible next nibble or the end marker. SQL rechecks the whole literal.
  const prefix = hex(query.replace(/[A-Z]/g, (c) => c.toLowerCase())).slice(0, 32);
  const body =
    prefix.length === 2
      ? [..."0123456789ABCDEF!"].map((next) => `"${prefix}${next}"`).join(" OR ")
      : `"${prefix}"`;
  // Short candidate phrases bound positional joins. Only messages determines ownership.
  const owner = `owner:"!${hex(userId).slice(0, 12)}"`;
  const member = botId === null ? "" : ` AND member:"!${hex(botId)}!"`;
  return `${owner}${member} AND body:(${body})`;
}

export function historySearch(
  { db, userId, botId }: Pick<Workspace, "db" | "userId" | "botId">,
  payload: unknown,
) {
  const { query, bot, limit, context } = parse(historyQuery, payload);
  const target = bot === "all" ? null : (bot ?? botId);
  const hits = db.$client
    .query<Hit, [string, string, string | null, string, number]>(
      `SELECT m.rowid AS seq, ${fields}
       FROM history_fts
       CROSS JOIN history_text t ON t.id = history_fts.rowid
       CROSS JOIN messages m ON m.id = t.message_id
       WHERE history_fts MATCH ? AND m.user_id = ? AND (?3 IS NULL OR m.bot_id = ?3)
         AND instr(lower(t.body), lower(?)) > 0
       ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
    )
    .all(expression(userId, target, query), userId, target, query, limit);

  function neighbors(hit: Hit, before: boolean): Quote[] {
    if (!context) return [];
    const order = before ? "DESC" : "ASC";
    const rows = db.$client
      .query<Quote, [string, string, number, number, number]>(
        `SELECT ${fields} FROM messages m
         CROSS JOIN history_text t ON t.message_id = m.id
         WHERE m.user_id = ? AND m.bot_id = ? AND (m.created_at, m.rowid) ${before ? "<" : ">"} (?, ?)
         ORDER BY m.created_at ${order}, m.rowid ${order} LIMIT ?`,
      )
      .all(userId, hit.botId, hit.createdAt, hit.seq, context);
    return before ? rows.reverse() : rows;
  }

  return {
    matches: hits.map((hit) => ({
      botId: hit.botId,
      role: hit.role,
      text: hit.text,
      createdAt: hit.createdAt,
      before: neighbors(hit, true),
      after: neighbors(hit, false),
    })),
  };
}
