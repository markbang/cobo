import {
  isAgentTurn,
  SETTLED_TURN_STATUSES,
  type CohubClient,
  type SessionTurnIndexResponse,
  type SessionTurnsPaginatedResponse,
} from "@neta-art/cohub";
import { z } from "zod";
import { requireUnarchived } from "./session-fault";
import type { PromptCache } from "./types";

type Space = ReturnType<CohubClient["space"]>;

export async function recentTurnIndex(
  target: ReturnType<Space["session"]>,
  {
    limit,
    owner,
    skipActive,
    signal,
  }: { limit: number; owner?: string; skipActive?: boolean; signal?: AbortSignal },
) {
  let activeId: string | undefined;
  function usable({ session, turns }: SessionTurnIndexResponse | SessionTurnsPaginatedResponse) {
    if (session.id !== target.id || session.spaceId !== target.spaceId)
      throw new Error("Unexpected native session");
    if (owner && session.userUuid !== owner) throw new Error("Unexpected native session owner");
    if (turns.some((turn) => turn.sessionId !== target.id))
      throw new Error("Unexpected cache history");
    if (owner) requireUnarchived(session);
    const active = session.activeTurn;
    if (!active) return true;
    if (skipActive || !active.id || (active.status && active.status !== "running")) return false;
    activeId ??= active.id;
    return active.id === activeId;
  }

  const first = await target.turns.index({ limit });
  if (!usable(first)) return null;
  if (first.hasMore !== true) return first;

  // Index pages run oldest first. Read one full turn only to locate the newest index window.
  const probe = await target.turns.listPaginated({ limit: 1, direction: "older" });
  if (!usable(probe)) return null;
  const [tip] = probe.turns;
  if (!tip || !Number.isSafeInteger(tip.sequence) || tip.sequence <= limit) return null;
  const cursor = tip.sequence - limit;
  const settled = (turn: SessionTurnIndexResponse["turns"][number]) =>
    SETTLED_TURN_STATUSES.some((status) => status === turn.status);
  if (first.turns.some((turn) => turn.sequence <= cursor && !settled(turn))) return null;

  // Only overlapping submissions check the gap. Read the live tail last to catch a moving tip.
  if (!skipActive) {
    let covered = first.turns.at(-1)?.sequence ?? 0;
    if (!Number.isSafeInteger(covered) || covered < 1) return null;
    while (covered < cursor) {
      signal?.throwIfAborted();
      const size = Math.min(limit, cursor - covered);
      const page = await target.turns.index({ cursor: covered, limit: size });
      if (
        !usable(page) ||
        page.turns.length !== size ||
        page.turns.some((turn, i) => turn.sequence !== covered + i + 1 || !settled(turn))
      )
        return null;
      covered += size;
    }
  }
  signal?.throwIfAborted();
  const recent = await target.turns.index({ cursor, limit });
  if (!usable(recent) || recent.hasMore) return null;
  if (!recent.turns.some((turn) => turn.id === tip.id && turn.sequence === tip.sequence))
    return null;
  const running = recent.turns.find((turn) => turn.status === "running");
  if (activeId && activeId !== running?.id) return null;
  return recent;
}

export async function readPromptCache(client: CohubClient, spaceId: string, sessionId: string) {
  const target = client.space(spaceId).session(sessionId);
  const index = await recentTurnIndex(target, { limit: 10, skipActive: true });
  return index && cacheFromIndex(client, index);
}

export async function cacheFromIndex(
  client: CohubClient,
  { session, turns }: SessionTurnIndexResponse,
  native = false,
): Promise<PromptCache | null> {
  if (native && (session.activeTurn || turns.some((turn) => turn.status === "running")))
    return null;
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
  const catalog = await client.models.list({ spaceId: session.spaceId }).catch(() => null);
  const provider = last.provider ?? "cohub";
  const entry = Object.values(catalog ?? {})
    .flat()
    .find((row) => row.provider === provider && row.id === last.model);
  const slot = last.cacheTtl === "1h" ? "long" : "short";
  const seconds = z.number().positive();
  const ttl = z.object({ [slot]: seconds }).safeParse(entry?.model.promptCache);
  if (ttl.success) return { completedAtMs, ttlMs: ttl.data[slot] * 1000 };
  if (native && slot === "long") {
    const fallback = z.object({ short: seconds }).safeParse(entry?.model.promptCache);
    if (fallback.success) return { completedAtMs, ttlMs: fallback.data.short * 1000 };
  }
  return { completedAtMs };
}
