import { z } from "zod";
import { memorySnapshot, refreshAgentMemory } from "../agent-memory";
import { fail, parse } from "../errors";
import { historySearch } from "../history";
import type { Workspace } from "../service";
import type { CliCall } from "./types";

const memoryQuery = z.strictObject({
  query: z
    .string()
    .max(8192)
    .refine((text) => !!text.trim() && text.isWellFormed() && !text.includes("\0")),
  scope: z.enum(["personal", "shared", "all"]).default("all"),
  limit: z.int().min(1).max(50).default(10),
});

async function memorySearch(ctx: Workspace, payload: unknown) {
  const { query, scope, limit } = parse(memoryQuery, payload);
  await refreshAgentMemory(ctx);
  const snapshot = memorySnapshot(ctx);
  const needle = query.toLowerCase();
  const entries = (scope === "all" ? ["personal", "shared"] : [scope]).flatMap((scope) => {
    const current = snapshot.get(scope === "personal" ? ctx.botId : undefined);
    if (!current) fail("unavailable");
    return current.entries
      .filter(({ text }) => text.toLowerCase().includes(needle))
      .map(({ id, botId, text, updatedAt }) => ({ id, scope, botId, text, updatedAt }));
  });
  entries.sort((a, b) => b.updatedAt - a.updatedAt);
  return { entries: entries.slice(0, limit) };
}

export async function searchCommand(ctx: Workspace, call: CliCall): Promise<object> {
  if (
    ctx.feed.integration !== "agent" ||
    call.source !== "turn" ||
    call.sessionId !== ctx.mainSessionId ||
    !call.turnId ||
    /^\s*(?:Memory pass:|\[cobo-worker\])/i.test(call.prompt)
  )
    fail("forbidden");
  switch (call.action) {
    case "memory-search":
      return memorySearch(ctx, call.payload);
    case "history-search":
      return historySearch(ctx, call.payload);
    default:
      fail("invalid_request");
  }
}
