import {
  HttpError,
  type CohubClient,
  type SessionTurnRecord,
  type SessionTurnResponse,
} from "@neta-art/cohub";
import { fail } from "../errors";

type Space = ReturnType<CohubClient["space"]>;

export class MainSessionFault extends Error {
  constructor(
    readonly reason: "missing" | "archived" | "corrupt" | "overflow",
    readonly retrySafe = false,
  ) {
    super("Native session unavailable");
  }
}

export function requireUnarchived(session: SessionTurnResponse["session"]) {
  if (session.archivedAt == null) return;
  if (session.activeTurn || !Number.isFinite(Date.parse(session.archivedAt))) fail("conflict");
  throw new MainSessionFault("archived", true);
}

// Only for session reads and prompt rejection, never for a space, turn or tool request.
// The SDK also uses 404 for session_context_mismatch; that is not a missing session.
export async function beforeAcceptance<T>(
  target: ReturnType<Space["session"]>,
  request: Promise<T>,
) {
  try {
    return await request;
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    if (error.status === 404 && error.code === "session_not_found")
      throw new MainSessionFault("missing", true);
    if (error.status === 409 && error.code === "session_archived")
      throw new MainSessionFault("archived", true);
    if (error.status === 409 && error.code === "session_corrupt") {
      // Confirm persistent corruption with a read, never a second prompt.
      try {
        await target.get();
      } catch (confirmation) {
        if (
          confirmation instanceof HttpError &&
          confirmation.status === 409 &&
          confirmation.code === error.code
        )
          throw new MainSessionFault("corrupt", true);
        throw confirmation;
      }
    }
    throw error;
  }
}

function unlinked(turn: SessionTurnRecord) {
  return (
    (turn.sourceTurnId == null || turn.sourceTurnId === turn.id) &&
    (turn.sourceSessionId == null || turn.sourceSessionId === turn.sessionId) &&
    turn.summary?.mergedIntoTurnId == null &&
    turn.summary?.continuedByTurnId == null &&
    turn.summary?.interruptedByTurnId == null
  );
}

// compactFirst is a request, not evidence that compaction actually happened.
export function overflowAfterCompaction(turn: SessionTurnRecord) {
  const count = turn.intermediateSummary?.compaction?.count ?? 0;
  return (
    turn.status === "failed" &&
    turn.summary?.finishReason === "failed" &&
    (turn.summary.reason === "context_overflow" ||
      turn.summary.reason === "context_length_exceeded") &&
    Number.isSafeInteger(count) &&
    count > 0 &&
    unlinked(turn)
  );
}

export function noObservedEffects(turn: SessionTurnRecord) {
  return (
    unlinked(turn) &&
    turn.intent !== "steer" &&
    ["queued", "running", "failed"].includes(turn.status) &&
    (turn.intermediateSummary?.toolCallCount ?? 0) === 0 &&
    !turn.intermediateIndex?.toolCallsBaseObjectKey &&
    !turn.summary?.text &&
    !turn.assistantText &&
    (turn.assistantContent == null ||
      (Array.isArray(turn.assistantContent) && turn.assistantContent.length === 0))
  );
}
