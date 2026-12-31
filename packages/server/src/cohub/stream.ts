import type { CohubClient, ContentBlock, SessionTurnRecord } from "@neta-art/cohub";
import { writtenFile } from "./delivery";
import type { FileRecheck, Prompt, Reply } from "./types";

type Space = ReturnType<CohubClient["space"]>;

export function textOf(blocks: ContentBlock[]) {
  return blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

// userText can be the platform's whitespace-collapsed display copy. Never use it
// to reconstruct a request when the original blocks are available.
export function sourceText({ userContent, userText }: SessionTurnRecord) {
  if (userContent == null) return userText;
  if (
    !Array.isArray(userContent) ||
    !userContent.length ||
    userContent.some((block) => block.type !== "text" || typeof block.text !== "string")
  )
    throw new Error("Unexpected source blocks");
  const source = textOf(userContent);
  if (userText != null && userText !== source && userText !== source.replace(/\s+/g, " ").trim())
    throw new Error("Conflicting source text");
  return source;
}

function completed(turn: SessionTurnRecord): Reply | null {
  switch (turn.status) {
    case "running":
    case "queued":
    case "abort_requested":
      return null;
    case "completed":
      return {
        turnId: turn.id,
        text: turn.assistantContent?.length
          ? textOf(turn.assistantContent)
          : (turn.assistantText ?? ""),
        done: true,
      };
    default:
      throw new Error(`Assistant turn did not complete (${turn.status})`);
  }
}

export async function recheckDelivery(
  space: Space,
  input: FileRecheck,
  user: string,
  turnId: string,
): Promise<string> {
  const { sessionId, signal } = input;
  const target = space.session(sessionId);
  const { session, turn } = await target.turns.get(turnId, { signal });
  if (
    session.id !== sessionId ||
    session.spaceId !== space.id ||
    session.userUuid !== user ||
    turn.userUuid !== user ||
    turn.sessionId !== sessionId ||
    turn.id !== turnId ||
    turn.executionKind !== "agent" ||
    turn.meta?.mode === "chat" ||
    turn.intent === "compact" ||
    turn.status !== "completed"
  )
    throw new Error("Unverified agent turn");
  const source = sourceText(turn);
  if (!source) throw new Error("Missing source task");
  const delivery = input.targetFor(source);
  if (delivery.legacyPath && /^\s*\[answer\]/i.test(completed(turn)!.text))
    throw new Error("No file requested");
  const calls = turn.intermediateSummary?.toolCallCount;
  if (!calls || !Number.isSafeInteger(calls) || calls < 1)
    throw new Error("Missing write evidence");
  const changes = await target.files({ signal });
  if (changes.sessionId !== sessionId) throw new Error("Unexpected file owner");
  const deliveryPath = writtenFile(delivery, turn, changes.files);
  if (!deliveryPath) throw new Error("Missing write evidence");
  const entry = await space.files.stat(deliveryPath, { signal });
  if (
    entry?.type !== "file" ||
    entry.path !== deliveryPath ||
    !Number.isSafeInteger(entry.size) ||
    entry.size <= 0 ||
    entry.size > 2 * 1024 * 1024
  )
    throw new Error("Missing or invalid file");
  return deliveryPath;
}

export async function* streamReply(space: Space, input: Prompt): AsyncGenerator<Reply> {
  const { sessionId, clientMessageId, compactFirst } = input;
  input.signal?.throwIfAborted();
  if (input.privateNotes || input.native || input.outputDir !== undefined)
    throw new Error("Native agent replies are private");
  const result = await space.prompt({
    sessionId,
    clientMessageId,
    compactFirst,
    ...(input.chatSystem !== undefined && {
      mode: "chat",
      accessMode: "read_only",
      systemPrompt: { text: input.chatSystem },
    }),
    content: [{ type: "text", text: input.text }],
  });
  if (
    result.mode !== "immediate" ||
    !result.turn.id ||
    result.turn.sessionId !== sessionId ||
    result.session.id !== sessionId ||
    result.session.spaceId !== space.id
  ) {
    throw new Error("Assistant prompt was not accepted in the requested session");
  }
  const turnId = result.turn.id;
  input.onAccepted?.(turnId);
  const session = space.session(sessionId);
  let final = completed(result.turn);
  if (final) {
    yield final;
    return;
  }

  const timeout = AbortSignal.timeout(10 * 60_000);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  let latest = "";
  let emitted = "";
  let wake: (() => void) | undefined;
  let terminal: SessionTurnRecord | undefined;
  const unsubscribe = session.generation.subscribe(
    {
      state({ state }) {
        if (state.turnId !== turnId || state.sessionId !== sessionId || state.spaceId !== space.id)
          return;
        latest = textOf(state.contentBlocks);
        wake?.();
      },
      finalized({ turn }) {
        if (turn.id !== turnId || turn.sessionId !== sessionId) return;
        terminal = turn;
        wake?.();
      },
    },
    { recover: true },
  );
  try {
    // A missed final event (including a completion before subscribe) must not hang the thread.
    let checkAt = Date.now() + 5_000;
    while (!final) {
      signal.throwIfAborted();
      if (terminal) {
        final = completed(terminal);
        if (!final) throw new Error("Invalid final turn status");
      } else if (Date.now() >= checkAt) {
        const { session: owner, turn } = await session.turns.get(turnId, { signal });
        if (
          owner.spaceId !== space.id ||
          owner.id !== sessionId ||
          turn.id !== turnId ||
          turn.sessionId !== sessionId
        )
          throw new Error("Unexpected turn");
        final = completed(turn);
        checkAt = Date.now() + 5_000;
      } else if (latest !== emitted) {
        emitted = latest;
        yield { turnId, text: emitted, done: false };
      } else {
        await new Promise<void>((resolve) => {
          const resume = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", resume);
            wake = undefined;
            resolve();
          };
          const timer = setTimeout(resume, checkAt - Date.now());
          wake = resume;
          signal.addEventListener("abort", resume, { once: true });
        });
      }
    }
    yield final;
  } finally {
    unsubscribe();
  }
}
