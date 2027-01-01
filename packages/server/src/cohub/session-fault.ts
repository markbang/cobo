import { ProductId } from "@cobo/protocol";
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

// Only GET /sessions/:id has this untagged 404. It can also mean the workspace is gone.
export async function getMainSession(space: Space, user: string, sessionId: string) {
  if (!ProductId.safeParse(sessionId).success) fail("forbidden");
  try {
    return await space.session(sessionId).get();
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    const body = error.body;
    if (
      error.status === 404 &&
      (error.code === "session_not_found" ||
        (body != null &&
          typeof body === "object" &&
          Object.keys(body).length === 1 &&
          "message" in body &&
          body.message === "session not found"))
    ) {
      const owner = await space.get();
      if (owner.id !== space.id || owner.userUuid !== user) fail("forbidden");
      throw new MainSessionFault("missing", true);
    }
    rejectedSession(error);
  }
}

// Reject only explicit session codes before acceptance, never a generic 404 or a turn read.
export function rejectedSession(error: unknown): never {
  if (error instanceof HttpError) {
    if (error.status === 404 && error.code === "session_not_found")
      throw new MainSessionFault("missing", true);
    if (error.status === 409 && error.code === "session_archived")
      throw new MainSessionFault("archived", true);
  }
  throw error;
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

// The runtime persists these failures in both fields, not in a compaction counter.
export function compactionFailure(turn: SessionTurnRecord) {
  if (
    turn.status !== "failed" ||
    turn.summary?.finishReason !== "failed" ||
    turn.summary.text !== turn.errorMessage ||
    !unlinked(turn)
  )
    return;
  switch (turn.errorMessage) {
    case "Context overflow recovery failed: compaction_no_effect":
    case "Context overflow recovery failed: compaction_still_over_budget":
      return "overflow";
    case `Compaction state recovery failed for session ${turn.sessionId}`:
      return "corrupt";
  }
}
