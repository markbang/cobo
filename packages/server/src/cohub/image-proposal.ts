import { ImageCard } from "@cobo/protocol";
import type { CohubClient, SessionTurnRecord } from "@neta-art/cohub";
import { z } from "zod";
import { fail } from "../errors";

type Space = ReturnType<CohubClient["space"]>;
const proposal = ImageCard.pick({ model: true, prompt: true }).strict();
const receipt = proposal.extend({
  ok: z.literal(true),
  version: z.literal(1),
  kind: z.literal("image"),
  amountUsd: z.number().nonnegative(),
});
const command = /^node \/mods\/cobo\/tools\/cobo image propose <<'COBO'\n(\{[^\r\n]*\})\nCOBO\n?$/;

export async function imageProposal(space: Space, turn: SessionTurnRecord, signal?: AbortSignal) {
  const { sessionId, id, intermediateIndex } = turn;
  const key = intermediateIndex?.messagesObjectKey;
  if (turn.executionKind !== "agent" || !key) fail("unavailable");
  const archive = space.session(sessionId).turns.intermediate;
  const history = await archive.get(id, key, { signal });
  const matches = (entry: { spaceId: string; sessionId: string; turnId: string }) =>
    entry.spaceId === space.id && entry.sessionId === sessionId && entry.turnId === id;
  if (!history || !matches(history)) fail("unavailable");
  const messages = history.messages.filter(
    (m) => m.role === "assistant" && m.sessionId === sessionId,
  );
  const files = await archive.listToolCalls(id, messages, { signal });
  let found;
  for (const message of messages) {
    const file = files.get(message.id);
    if (!file) continue;
    if (!matches(file) || file.messageId !== message.id) fail("unavailable");
    for (const { name, input, result } of file.toolCalls) {
      if (
        name !== "bash" ||
        result?.isError !== false ||
        typeof input.command !== "string" ||
        Object.keys(input).length !== 1
      )
        continue;
      const match = command.exec(input.command);
      if (!match) continue;
      if (found || typeof result.content !== "string") fail("unavailable");
      const request = proposal.parse(JSON.parse(match[1]));
      const output = receipt.parse(JSON.parse(result.content));
      if (
        request.model !== output.model ||
        request.prompt !== output.prompt ||
        !request.prompt.trim() ||
        request.prompt.trimStart().startsWith("-") ||
        !request.prompt.isWellFormed() ||
        /[\p{Bidi_Control}\0]/u.test(request.prompt)
      )
        fail("unavailable");
      found = request;
    }
  }
  return found ?? fail("unavailable");
}
