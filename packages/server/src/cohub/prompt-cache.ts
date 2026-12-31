import { isAgentTurn, type CohubClient } from "@neta-art/cohub";
import { z } from "zod";
import type { PromptCache } from "./types";

export async function readPromptCache(
  client: CohubClient,
  spaceId: string,
  sessionId: string,
): Promise<PromptCache | null> {
  const { session, turns } = await client
    .space(spaceId)
    .session(sessionId)
    .turns.index({ limit: 10 });
  if (turns.some((turn) => turn.sessionId !== sessionId))
    throw new Error("Unexpected cache history");
  if (session.activeTurn) return null;
  const last = turns
    .filter((turn) => isAgentTurn(turn) && turn.status !== "cancelled" && turn.status !== "merged")
    .sort((a, b) => b.sequence - a.sequence)[0];
  if (
    !last?.completedAt ||
    !["completed", "failed", "interrupted"].includes(last.status) ||
    last.intent === "compact" ||
    (last.harness && last.harness !== "cohub")
  )
    return null;
  const completedAtMs = Date.parse(last.completedAt);
  if (!Number.isFinite(completedAtMs)) return null;
  if (!last.model) return { completedAtMs };

  // Unlike the SDK's cost estimate, cache expiry needs neither usage nor a model price.
  const catalog = await client.models.list({ spaceId }).catch(() => null);
  const provider = last.provider ?? "cohub";
  const entry = Object.values(catalog ?? {})
    .flat()
    .find((row) => row.provider === provider && row.id === last.model);
  const slot = last.cacheTtl === "1h" ? "long" : "short";
  const ttl = z.object({ [slot]: z.number().positive() }).safeParse(entry?.model.promptCache);
  return { completedAtMs, ttlMs: ttl.success ? ttl.data[slot] * 1000 : undefined };
}
