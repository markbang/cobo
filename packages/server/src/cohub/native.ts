import { setTimeout as delay } from "node:timers/promises";
import {
  SETTLED_TURN_STATUSES,
  type CohubClient,
  type SessionTurnRecord,
  type SessionTurnResponse,
} from "@neta-art/cohub";
import { readPromptCache } from "./prompt-cache";
import { sourceText } from "./stream";
import type { Prompt, Reply, Steering } from "./types";

type Space = ReturnType<CohubClient["space"]>;
const agent = { mode: "agent", harness: "cohub", accessMode: "full_access" } as const;
export const nativeDefaults = {
  ...agent,
  model: "gpt-6.3-astra",
  thinkingLevel: "high",
  contextWindow: 400_000,
} as const;

function verifyTurn(turn: SessionTurnRecord, user: string, sessionId: string, turnId: string) {
  if (
    !turnId ||
    turn.id !== turnId ||
    turn.sessionId !== sessionId ||
    turn.userUuid !== user ||
    turn.executionKind !== "agent" ||
    turn.intent === "compact" ||
    (turn.meta?.mode != null && turn.meta.mode !== agent.mode) ||
    (turn.meta?.accessMode != null && turn.meta.accessMode !== agent.accessMode) ||
    (turn.meta?.harness != null && turn.meta.harness !== agent.harness)
  )
    throw new Error("Unverified native turn");
}

export function verifyNative(
  { session, turn }: SessionTurnResponse,
  space: Space,
  user: string,
  sessionId: string,
  turnId: string,
) {
  if (
    session.spaceId !== space.id ||
    session.id !== sessionId ||
    session.userUuid !== user ||
    session.archivedAt
  )
    throw new Error("Unverified native session");
  verifyTurn(turn, user, sessionId, turnId);
}

function accepted(
  result: Awaited<ReturnType<Space["prompt"]>>,
  space: Space,
  user: string,
  sessionId: string,
  text: string,
) {
  if (result.mode !== "immediate") throw new Error("Native prompt rejected");
  const { turn } = result;
  verifyNative(result, space, user, sessionId, turn.id);
  if (
    !["queued", "running", "completed"].includes(turn.status) ||
    ((turn.userText != null || turn.userContent != null) && sourceText(turn) !== text)
  )
    throw new Error("Native prompt rejected");
  return result;
}

export async function submitNative(client: CohubClient, space: Space, user: string, input: Prompt) {
  const { sessionId, text, clientMessageId, signal } = input;
  signal?.throwIfAborted();
  if (input.chatSystem !== undefined) throw new Error("Native agent required");
  const cache = await readPromptCache(client, space.id, sessionId, user);
  signal?.throwIfAborted();
  const result = await space.prompt({
    ...agent,
    sessionId,
    clientMessageId,
    model: input.model ?? nativeDefaults.model,
    provider: input.provider,
    thinkingLevel: input.thinkingLevel ?? nativeDefaults.thinkingLevel,
    contextWindow: input.contextWindow ?? nativeDefaults.contextWindow,
    compactFirst:
      cache !== null && Date.now() - cache.completedAtMs >= (cache.ttlMs ?? 45 * 60_000),
    content: [{ type: "text", text }],
  });
  const { turn } = accepted(result, space, user, sessionId, text);
  return { turnId: turn.id, completed: turn.status === "completed" };
}

export async function waitNative(
  space: Space,
  user: string,
  sessionId: string,
  turnId: string,
  signal: AbortSignal,
  expected?: { text: string; completed: boolean },
): Promise<"completed" | "failed"> {
  const target = space.session(sessionId);
  for (;;) {
    signal.throwIfAborted();
    const result = await target.turns.get(turnId, { signal });
    verifyNative(result, space, user, sessionId, turnId);
    const { turn } = result;
    if (turn.status === "completed") {
      if (expected && sourceText(turn) !== expected.text) throw new Error("Unexpected native task");
      return "completed";
    }
    if (SETTLED_TURN_STATUSES.some((status) => status === turn.status)) return "failed";
    if (
      expected?.completed ||
      !["queued", "running", "abort_requested", "suspended"].includes(turn.status)
    )
      throw new Error("Unexpected native status");
    await delay(2000, undefined, { signal });
  }
}

export async function* privateStream(
  client: CohubClient,
  space: Space,
  user: string,
  input: Prompt,
): AsyncGenerator<Reply> {
  const { sessionId, outputDir } = input;
  const timeout = AbortSignal.timeout(10 * 60_000);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  signal.throwIfAborted();
  if (outputDir !== undefined && (!outputDir || (await space.files.stat(outputDir, { signal }))))
    throw new Error("Invalid delivery target");
  const { turnId, completed } = await submitNative(client, space, user, { ...input, signal });
  input.onAccepted?.(turnId);
  // Never subscribe to model output. Only the canonical turn can settle a private stream.
  const status = await waitNative(space, user, sessionId, turnId, signal, {
    text: input.text,
    completed,
  });
  if (status !== "completed") throw new Error("Native turn did not complete");
  yield { done: true, turnId, text: "" };
}

export async function steer(
  space: Space,
  user: string,
  { sessionId, turnId, text, clientMessageId }: Steering,
) {
  const target = space.session(sessionId);
  const current = await target.turns.get(turnId);
  verifyNative(current, space, user, sessionId, turnId);
  if (current.turn.status !== "running" || current.session.activeTurn?.id !== turnId)
    throw new Error("Native task is no longer active");

  // steerTurn takes the queued message's ID, not the running task's. Inherit its session model.
  const response = await space.prompt({
    ...agent,
    sessionId,
    clientMessageId,
    intent: "followup",
    content: [{ type: "text", text }],
  });
  const { session, turn } = accepted(response, space, user, sessionId, text);
  if (turn.id === turnId || turn.status !== "queued") throw new Error("Steer message not queued");
  if (session.activeTurn?.id !== turnId) {
    await target.cancelTurn(turn.id);
    throw new Error("Native task changed before steering");
  }
  const delivery = await target.steerTurn(turn.id);
  verifyTurn(delivery.turn, user, sessionId, turn.id);
  if (!delivery.ok || !["queued", "running", "merged", "completed"].includes(delivery.turn.status))
    throw new Error("Steer rejected");
}
