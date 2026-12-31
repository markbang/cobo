import {
  isAgentTurn,
  type CohubClient,
  type ContentBlock,
  type SessionTurnRecord,
} from "@neta-art/cohub";
import { imageProposal } from "./image-proposal";
import type { FileRecheck, Prompt, Reply } from "./types";

type Space = ReturnType<CohubClient["space"]>;

export function textOf(blocks: ContentBlock[]) {
  return blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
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
): Promise<{ reply: Reply; deliveryPath?: string }> {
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
  let deliveryPath: string | undefined;
  if ("pathFor" in input) {
    if (turn.executionKind !== "agent" || !turn.userText) throw new Error("Missing source task");
    deliveryPath = input.pathFor(turn.userText);
  } else if ((turn.userText ?? textOf(turn.userContent)) === input.text) {
    deliveryPath = input.deliveryPath;
  }
  if (!deliveryPath) throw new Error("Unverified delivery target");
  const reply = completed(turn)!;
  if (/^\[answer\]\s+\S/.test(reply.text))
    return {
      reply: { ...reply, text: reply.text.replace(/^\[answer\]\s+/, ""), delivered: false },
    };
  const calls = turn.intermediateSummary?.toolCallCount;
  const evidence = !!calls && Number.isSafeInteger(calls) && calls >= 1;
  if (reply.text.trim() === "[image]") {
    if ("pathFor" in input) throw new Error("Not a file delivery");
    const image = evidence ? await imageProposal(space, turn, signal).catch(() => null) : null;
    return { reply: { ...reply, text: "", image, delivered: false } };
  }
  if (!evidence) throw new Error("Missing tool evidence");
  // The SDK returns a bounded recent list, not a cursor. Never guess on a miss.
  const changes = await target.files({ signal });
  const files = changes.files.filter((file) => file.path === deliveryPath);
  if (
    changes.sessionId !== sessionId ||
    files.length !== 1 ||
    files[0].lastTurnId !== turnId ||
    !Number.isSafeInteger(turn.sequence) ||
    files[0].lastTurnSequence !== turn.sequence ||
    !Array.isArray(files[0].kinds) ||
    !files[0].kinds.includes("write")
  )
    throw new Error("Missing write evidence");
  const entry = await space.files.stat(deliveryPath, { signal });
  if (
    entry?.type !== "file" ||
    entry.path !== deliveryPath ||
    !Number.isSafeInteger(entry.size) ||
    entry.size <= 0 ||
    entry.size > 2 * 1024 * 1024
  )
    throw new Error("Missing or invalid file");
  return { reply: { ...reply, delivered: true }, deliveryPath };
}

export async function* streamReply(
  space: Space,
  input: Prompt,
  user: string,
): AsyncGenerator<Reply> {
  const { sessionId, clientMessageId, compactFirst, deliveryPath } = input;
  input.signal?.throwIfAborted();
  if (
    deliveryPath &&
    (input.chatSystem !== undefined ||
      (await space.files.stat(deliveryPath, { signal: input.signal })))
  )
    throw new Error("Invalid delivery target");
  const result = await space.prompt({
    sessionId,
    clientMessageId,
    compactFirst,
    ...(deliveryPath && { mode: "agent", accessMode: "full_access", harness: "cohub" }),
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
    (deliveryPath &&
      (result.session.userUuid !== user ||
        result.turn.userUuid !== user ||
        !nativeAgent(result.turn)))
  ) {
    throw new Error("Assistant prompt was not accepted in the requested session");
  }
  const turnId = result.turn.id;
  input.onAccepted?.(turnId);
  const session = space.session(sessionId);
  let final = completed(result.turn);
  if (final) {
    yield deliveryPath ? (await agentResult(space, input, user, turnId)).reply : final;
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
        if (input.deliveryPath || state.turnId !== turnId || state.sessionId !== sessionId) return;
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
    yield deliveryPath ? (await agentResult(space, input, user, turnId)).reply : final;
  } finally {
    unsubscribe();
  }
}
