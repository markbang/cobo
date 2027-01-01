import { isAgentTurn, type CohubClient } from "@neta-art/cohub";
import { z } from "zod";
import { beforeAcceptance, requireUnarchived } from "./session-fault";
import type { PromptCache } from "./types";

export async function readPromptCache(
  client: CohubClient,
  spaceId: string,
  sessionId: string,
  nativeOwner?: string,
): Promise<PromptCache | null> {
  const target = client.space(spaceId).session(sessionId);
  const index = target.turns.index({ limit: 10 });
  const { session, turns } = await (nativeOwner ? beforeAcceptance(target, index) : index);
  if (nativeOwner && session.userUuid !== nativeOwner)
    throw new Error("Unexpected native session owner");
  if (turns.some((turn) => turn.sessionId !== sessionId))
    throw new Error("Unexpected cache history");
  if (nativeOwner) requireUnarchived(session);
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
  const seconds = z.number().positive();
  const ttl = z.object({ [slot]: seconds }).safeParse(entry?.model.promptCache);
  if (ttl.success) return { completedAtMs, ttlMs: ttl.data[slot] * 1000 };
  if (nativeOwner && slot === "long") {
    const fallback = z.object({ short: seconds }).safeParse(entry?.model.promptCache);
    if (fallback.success) return { completedAtMs, ttlMs: fallback.data.short * 1000 };
  }
  return { completedAtMs };
}
