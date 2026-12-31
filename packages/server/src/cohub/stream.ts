import {
  isAgentTurn,
  type CohubClient,
  type ContentBlock,
  type SessionTurnRecord,
} from "@neta-art/cohub";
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

function nativeAgent(turn: SessionTurnRecord) {
  return isAgentTurn(turn) && turn.meta?.mode !== "chat" && turn.intent !== "compact";
}

export async function agentResult(
  space: Space,
  input: Prompt | FileRecheck,
  user: string,
  turnId: string,
): Promise<Reply> {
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
    !nativeAgent(turn) ||
    turn.status !== "completed"
  )
    throw new Error("Unverified agent turn");
  const source = sourceText(turn);
  if (!source) throw new Error("Missing source task");
  const recheck = "targetFor" in input;
  let delivery;
  if (recheck) {
    if (turn.executionKind !== "agent") throw new Error("Missing source task");
    delivery = input.targetFor(source);
  } else {
    if (!input.outputDir || source !== input.text) throw new Error("Unverified delivery target");
    delivery = { outputDir: input.outputDir, legacyPath: undefined };
  }
  const reply = completed(turn)!;
  const marked = /\[file\]/i.test(reply.text);
  if (recheck && delivery.legacyPath && /^\s*\[answer\]/i.test(reply.text))
    throw new Error("No file requested");
  if (marked && !recheck) input.onFile?.();
  let deliveryPath: string | undefined;
  const calls = turn.intermediateSummary?.toolCallCount;
  if (calls && Number.isSafeInteger(calls) && calls > 0) {
    const changes = await target.files({ signal });
    if (changes.sessionId !== sessionId) throw new Error("Unexpected file owner");
    deliveryPath = writtenFile(delivery, turn, changes.files);
  }
  if (!deliveryPath) {
    if (marked || recheck) throw new Error("Missing write evidence");
    return reply;
  }
  if (!recheck && !marked) input.onFile?.();
  const entry = await space.files.stat(deliveryPath, { signal });
  if (
    entry?.type !== "file" ||
    entry.path !== deliveryPath ||
    !Number.isSafeInteger(entry.size) ||
    entry.size <= 0 ||
    entry.size > 2 * 1024 * 1024
  )
    throw new Error("Missing or invalid file");
  return { ...reply, text: "", deliveryPath };
}

export async function* streamReply(
  space: Space,
  input: Prompt,
  user: string,
): AsyncGenerator<Reply> {
  const { sessionId, clientMessageId, compactFirst, outputDir } = input;
  input.signal?.throwIfAborted();
  if (
    outputDir &&
    (input.chatSystem !== undefined ||
      (await space.files.stat(outputDir, { signal: input.signal })))
  )
    throw new Error("Invalid delivery target");
  const result = await space.prompt({
    sessionId,
    clientMessageId,
    compactFirst,
    ...(outputDir && { mode: "agent", accessMode: "full_access", harness: "cohub" }),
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
    result.session.spaceId !== space.id ||
    (outputDir &&
      (result.session.userUuid !== user ||
        result.turn.userUuid !== user ||
        ((result.turn.userText != null || result.turn.userContent != null) &&
          sourceText(result.turn) !== input.text) ||
        !nativeAgent(result.turn)))
  ) {
    throw new Error("Assistant prompt was not accepted in the requested session");
  }
  const turnId = result.turn.id;
  input.onAccepted?.(turnId);
  const session = space.session(sessionId);
  let final = completed(result.turn);
  if (final) {
    yield outputDir ? await agentResult(space, input, user, turnId) : final;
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
    yield outputDir ? await agentResult(space, input, user, turnId) : final;
  } finally {
    unsubscribe();
  }
}
