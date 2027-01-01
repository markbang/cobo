import { setTimeout as delay } from "node:timers/promises";
import { ProductId } from "@cobo/protocol";
import {
  SETTLED_TURN_STATUSES,
  type CohubClient,
  type SessionTurnIndexResponse,
  type SessionTurnRecord,
  type SessionTurnResponse,
} from "@neta-art/cohub";
import { cacheFromIndex, recentTurnIndex } from "./prompt-cache";
import { compactionFailure, MainSessionFault, rejectedSession } from "./session-fault";
import { sourceText } from "./stream";
import type { Prompt, Reply, Steering } from "./types";

type Space = ReturnType<CohubClient["space"]>;
const steerWindow = 100;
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
  liveFollowup = false,
  observeFailure = false,
) {
  if (result.mode !== "immediate") throw new Error("Native prompt rejected");
  const { turn } = result;
  verifyNative(result, space, user, sessionId, turn.id);
  const linked =
    liveFollowup &&
    (turn.status === "merged" ||
      (turn.status === "interrupted" && turn.summary?.reason === "steer"));
  if (
    (liveFollowup && !ProductId.safeParse(turn.id).success) ||
    (!linked &&
      !["queued", "running", "completed"].includes(turn.status) &&
      !(observeFailure && compactionFailure(turn))) ||
    ((turn.userText != null || turn.userContent != null) && sourceText(turn) !== text)
  )
    throw new Error("Native prompt rejected");
  return result;
}

export function steeringTask(task: string) {
  const quote = JSON.stringify(task).replace(
    /[<>\u0085\u2028\u2029]|\[(?=cobo-)/gi,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return `<system-reminder>The user sent a new message while you were working: ${quote} Address it briefly if needed and fold it into your current work as you continue this turn.</system-reminder>`;
}

function steeringText({ text, task, outputDir }: Prompt) {
  const envelope = JSON.parse(text);
  if (
    !task ||
    envelope.delivery !== "cli" ||
    envelope.task !== task ||
    envelope.outputDir !== outputDir
  )
    throw new Error("Unexpected native envelope");
  return JSON.stringify({ ...envelope, task: steeringTask(task) });
}

export async function submitNative(
  client: CohubClient,
  space: Space,
  user: string,
  input: Prompt,
  observeFailure = false,
) {
  const { sessionId, clientMessageId, signal } = input;
  signal?.throwIfAborted();
  if (input.chatSystem !== undefined) throw new Error("Native agent required");
  const follow = input.liveFollowup && input.task && input.outputDir && input.isUserTurn;
  const index = await recentTurnIndex(space.session(sessionId), {
    limit: follow ? steerWindow : 10,
    owner: user,
    skipActive: !follow,
    signal,
  }).catch(rejectedSession);
  const cache = index && (await cacheFromIndex(client, index, true));
  signal?.throwIfAborted();
  // The queued turn's text is immutable. Use the cache snapshot, then recheck before steering.
  const activeId = follow && index ? activeUserTurn(index, user, input) : undefined;
  const text = activeId ? steeringText(input) : input.text;
  input.onSending?.(text);
  const request = space.prompt({
    ...agent,
    sessionId,
    clientMessageId,
    ...(input.liveFollowup && { intent: "followup" as const }),
    model: input.model ?? nativeDefaults.model,
    provider: input.provider,
    thinkingLevel: input.thinkingLevel ?? nativeDefaults.thinkingLevel,
    contextWindow: input.contextWindow ?? nativeDefaults.contextWindow,
    compactFirst:
      cache !== null && Date.now() - cache.completedAtMs >= (cache.ttlMs ?? 45 * 60_000),
    content: [{ type: "text", text }],
  });
  const result = await request.catch(rejectedSession);
  const { session, turn } = accepted(
    result,
    space,
    user,
    sessionId,
    text,
    input.liveFollowup,
    observeFailure,
  );
  const active = session.activeTurn;
  const steerFrom =
    active && (active.id !== activeId || (active.status && active.status !== "running"))
      ? undefined
      : activeId;
  return { turnId: turn.id, status: turn.status, text, steerFrom };
}

type ExpectedTurn = { text: string; status: SessionTurnRecord["status"] };

async function repeatedCorruption(
  space: Space,
  user: string,
  current: SessionTurnRecord,
  signal: AbortSignal,
) {
  const { sessionId, sequence } = current;
  if (!Number.isSafeInteger(sequence)) return false;
  const { session, turns } = await space
    .session(sessionId)
    .turns.listPaginated({ limit: 2, direction: "older" }, { signal });
  signal.throwIfAborted();
  if (session.activeTurn || turns.length !== 2) return false;
  const latest = turns.find((turn) => turn.sequence === sequence);
  const prior = turns.find((turn) => turn.sequence === sequence - 1);
  if (!latest || !prior || prior.id === current.id) return false;
  verifyNative({ session, turn: latest }, space, user, sessionId, current.id);
  verifyNative({ session, turn: prior }, space, user, sessionId, prior.id);
  return compactionFailure(latest) === "corrupt" && compactionFailure(prior) === "corrupt";
}

async function waitTurn(
  space: Space,
  user: string,
  sessionId: string,
  turnId: string,
  signal: AbortSignal,
  expected?: ExpectedTurn,
) {
  const target = space.session(sessionId);
  for (;;) {
    signal.throwIfAborted();
    const result = await target.turns.get(turnId, { signal });
    signal.throwIfAborted();
    verifyNative(result, space, user, sessionId, turnId);
    const { turn } = result;
    if (
      (expected?.status === "completed" || expected?.status === "failed") &&
      turn.status !== expected.status
    )
      throw new Error("Unexpected native status");
    if (SETTLED_TURN_STATUSES.some((status) => status === turn.status)) {
      if (expected && sourceText(turn) !== expected.text) throw new Error("Unexpected native task");
      if (expected && !result.session.activeTurn) {
        const fault = compactionFailure(turn);
        // Accepted turns can have effects even when no tool counter was persisted.
        if (
          fault === "overflow" ||
          (fault === "corrupt" && (await repeatedCorruption(space, user, turn, signal)))
        )
          throw new MainSessionFault(fault);
      }
      return turn;
    }
    if (!["queued", "running", "abort_requested", "suspended"].includes(turn.status))
      throw new Error("Unexpected native status");
    await delay(2000, undefined, { signal });
  }
}

export async function completedNativeTurn(
  space: Space,
  user: string,
  sessionId: string,
  turnId: string,
  signal: AbortSignal,
  allowMerge = false,
  expected?: ExpectedTurn,
): Promise<string | null> {
  const seen = new Set<string>();
  let current = turnId;
  for (;;) {
    if (seen.has(current)) throw new Error("Cyclic native continuation");
    seen.add(current);
    const first = current === turnId;
    const turn = await waitTurn(
      space,
      user,
      sessionId,
      current,
      signal,
      first ? expected : undefined,
    );
    const { status, summary } = turn;
    if (!allowMerge) return status === "completed" ? current : null;
    if (
      (turn.sourceTurnId != null && turn.sourceTurnId !== current) ||
      (turn.sourceSessionId != null && turn.sourceSessionId !== sessionId) ||
      (summary?.finishReason != null && summary.finishReason !== status) ||
      (summary?.mergedIntoTurnId != null && status !== "merged") ||
      (summary?.continuedByTurnId != null && status !== "interrupted") ||
      (summary?.interruptedByTurnId != null &&
        summary.interruptedByTurnId !== summary.continuedByTurnId) ||
      ((!first || status === "merged") && turn.intent !== "steer") ||
      !sourceText(turn)
    )
      throw new Error("Unverified native continuation");
    if (status === "completed") return current;
    if (status === "interrupted" && summary?.reason === "steer") {
      current = ProductId.parse(summary.continuedByTurnId);
    } else if (status === "merged" && (summary?.reason == null || summary.reason === "merge")) {
      current = ProductId.parse(summary?.mergedIntoTurnId);
    } else return null;
  }
}

function activeUserTurn(
  { session, turns }: SessionTurnIndexResponse,
  user: string,
  { sessionId, isUserTurn }: Prompt,
  turnId?: string,
) {
  // session.activeTurn may be absent even when the verified index shows running.
  const active = turns.filter((turn) => turn.status === "running");
  if (
    !user ||
    !isUserTurn ||
    active.length !== 1 ||
    active[0].id === turnId ||
    (session.activeTurn && session.activeTurn.id !== active[0].id) ||
    (session.activeTurn?.status && session.activeTurn.status !== "running") ||
    (turnId && !turns.some((turn) => turn.id === turnId && turn.status === "queued"))
  )
    return;
  const verified = turns.every((turn) => {
    if (turn.status !== "running" && turn.status !== "queued")
      return SETTLED_TURN_STATUSES.some((status) => status === turn.status);
    return (
      ProductId.safeParse(turn.id).success &&
      turn.sessionId === sessionId &&
      (turn.userUuid == null || turn.userUuid === user) &&
      (turn.executionKind == null || turn.executionKind === "agent") &&
      (turn.harness == null || turn.harness === agent.harness) &&
      (turn.sourceTurnId == null || turn.sourceTurnId === turn.id) &&
      (turn.sourceSessionId == null || turn.sourceSessionId === sessionId) &&
      turn.intent !== "compact" &&
      turn.mode !== "chat" &&
      (turn.id === turnId || isUserTurn(turn.id))
    );
  });
  return verified ? active[0].id : undefined;
}

async function steerUserFollowup(
  space: Space,
  user: string,
  input: Prompt,
  turnId: string,
  steerFrom: string,
) {
  const target = space.session(input.sessionId);
  const index = await recentTurnIndex(target, {
    limit: steerWindow,
    owner: user,
    signal: input.signal,
  });
  input.signal?.throwIfAborted();
  if (index && activeUserTurn(index, user, input, turnId) === steerFrom)
    await target.steerTurn(turnId);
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
  const request = { ...input, signal };
  const { turnId, status, text, steerFrom } = await submitNative(
    client,
    space,
    user,
    request,
    true,
  );
  input.onAccepted?.(turnId);
  if (steerFrom && status === "queued") {
    // Steering is best effort: the accepted prompt may already have become its own turn.
    await steerUserFollowup(space, user, request, turnId, steerFrom).catch(() => {});
  }
  const root = await completedNativeTurn(
    space,
    user,
    sessionId,
    turnId,
    signal,
    input.liveFollowup,
    { text, status },
  );
  if (!root) throw new Error("Native turn did not complete");
  yield { done: true, turnId, text: "", ...(root !== turnId && { mergedIntoTurnId: root }) };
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
