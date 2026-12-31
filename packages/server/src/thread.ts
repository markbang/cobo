import {
  appendParts,
  InteractionParser,
  ThreadItem,
  type InteractionAction,
  type InteractionSpec,
  type MessagePart,
} from "@cobo/protocol";
import { and, eq } from "drizzle-orm";
import { readViewer } from "./auth";
import type { Prompt } from "./cohub";
import { decisions, messages } from "./db";
import { fail } from "./errors";
import type { Workspace } from "./service";

type Card = Extract<MessagePart, { type: "interaction" }>;
type Choice = Extract<InteractionSpec["component"], { kind: "decision" }>;

export function addMessage(
  ctx: Workspace,
  role: ThreadItem["role"],
  parts: MessagePart[],
  turnId?: string,
) {
  const item = ThreadItem.parse({
    id: crypto.randomUUID(),
    role,
    parts,
    createdAt: Date.now(),
    status: role === "assistant" && !turnId ? "streaming" : "complete",
  });
  ctx.db
    .insert(messages)
    .values({
      userId: ctx.userId,
      id: item.id,
      itemJson: item,
      createdAt: item.createdAt,
      cohubSessionId: ctx.mainSessionId,
      cohubTurnId: turnId,
    })
    .run();
  return item;
}

function decisionFor({ db, userId, mainSessionId }: Workspace, turnId: string, blockId: string) {
  return db
    .select()
    .from(decisions)
    .where(
      and(
        eq(decisions.userId, userId),
        eq(decisions.cohubSessionId, mainSessionId),
        eq(decisions.cohubTurnId, turnId),
        eq(decisions.blockId, blockId),
      ),
    )
    .get();
}

function saveDecision(
  { db, userId, mainSessionId }: Workspace,
  messageId: string,
  turnId: string,
  blockId: string,
  choice: Choice,
) {
  db.insert(decisions)
    .values({
      id: crypto.randomUUID(),
      userId,
      messageId,
      blockId,
      cohubSessionId: mainSessionId,
      cohubTurnId: turnId,
      kind: choice.kind,
      title: choice.title,
      optionsJson: choice.options,
    })
    .run();
}

export function registerDecision(ctx: Workspace, turnId: string, blockId: string, choice: Choice) {
  const existing = decisionFor(ctx, turnId, blockId);
  if (existing) {
    if (
      existing.title !== choice.title ||
      JSON.stringify(existing.optionsJson) !== JSON.stringify(choice.options)
    )
      fail("conflict");
    return;
  }
  const item = addMessage(
    ctx,
    "assistant",
    [
      {
        type: "interaction",
        blockId,
        spec: { version: 1, fallback: choice.title, component: choice },
      },
    ],
    turnId,
  );
  saveDecision(ctx, item.id, turnId, blockId, choice);
}

export function cardFor(
  { db, userId, mainSessionId }: Workspace,
  messageId: string,
  blockId: string,
) {
  const row = db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.userId, userId),
        eq(messages.id, messageId),
        eq(messages.cohubSessionId, mainSessionId),
      ),
    )
    .get();
  if (!row?.cohubTurnId || row.itemJson.role !== "assistant") fail("not_found");
  if (row.itemJson.status !== "complete") fail("conflict");
  const card = row.itemJson.parts.find(
    (part): part is Card => part.type === "interaction" && part.blockId === blockId,
  );
  if (!card) fail("not_found");
  return { component: card.spec.component, turnId: row.cohubTurnId };
}

function select(ctx: Workspace, action: InteractionAction) {
  const { messageId, blockId, optionId } = action;
  const { component, turnId } = cardFor(ctx, messageId, blockId);
  if (
    component.kind === "artifact" ||
    (component.kind === "decision") !== (action.type === "decision.resolve")
  )
    fail("invalid_request");
  const option = component.options.find((item) => item.id === optionId);
  if (!option) fail("invalid_request");
  if (component.kind === "decision") {
    const row = decisionFor(ctx, turnId, blockId);
    if (row?.messageId !== messageId || !row.optionsJson.some((item) => item.id === optionId))
      fail("not_found");
    const changed = ctx.db
      .update(decisions)
      .set({
        status: "resolved",
        resolutionJson: { optionId },
        resolvedAt: Date.now(),
        updatedAt: Date.now(),
      })
      .where(and(eq(decisions.id, row.id), eq(decisions.status, "pending")))
      .returning()
      .get();
    if (!changed) fail("conflict");
  }
  return option.label;
}

export function send(ctx: Workspace, input: string | InteractionAction) {
  const { prompt, reply } = ctx.db.transaction(() => {
    const text = typeof input === "string" ? input : select(ctx, input);
    const user = addMessage(ctx, "user", [{ type: "markdown", text }]);
    const reply = addMessage(ctx, "assistant", []);
    return {
      prompt: { text, clientMessageId: user.id, sessionId: ctx.mainSessionId, signal: ctx.signal },
      reply,
    };
  });
  const snapshot = ctx.feed.publish();
  ctx.background(stream(ctx, reply, prompt));
  return snapshot;
}

function write(ctx: Workspace, item: ThreadItem, turnId?: string) {
  ctx.db
    .update(messages)
    .set({ itemJson: ThreadItem.parse(item), updatedAt: Date.now(), cohubTurnId: turnId })
    .where(eq(messages.id, item.id))
    .run();
}

function present(ctx: Workspace, turnId: string, parts: MessagePart[]) {
  return parts.map((part): MessagePart => {
    if (part.type !== "interaction") return part;
    // Only CLI registrations can publish a file card, never model-supplied file IDs.
    if (part.spec.component.kind === "artifact" || decisionFor(ctx, turnId, part.blockId))
      return { type: "markdown", text: part.spec.fallback };
    return part;
  });
}

function finish(ctx: Workspace, item: ThreadItem, turnId: string) {
  const parts = present(ctx, turnId, item.parts);
  for (const part of parts) {
    if (part.type === "interaction" && part.spec.component.kind === "decision")
      saveDecision(ctx, item.id, turnId, part.blockId, part.spec.component);
  }
  write(ctx, { ...item, parts, status: "complete" }, turnId);
}

export function protect(ctx: Workspace, turnId: string, text: string) {
  for (const id of [ctx.mainSessionId, ctx.memorySessionId, turnId, ctx.space.id])
    text = text.replaceAll(id, "[private]");
  return text
    .replace(
      /(?:\/workspace\/|\/mods\/|\.(?:cohub|agents)\/|(?:memory|goals|deliverables)\/)[^\s"<>]*/gi,
      "[private]",
    )
    .replace(/\b(?:COHUB_[A-Z_]+|spaceId|sessionId|turnId)\b(?:[=: ]+[^\s"<>]+)?/gi, "[private]")
    .replace(/\bBearer\s+[\w.~-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+/gi, "[private]");
}

function parser(ctx: Workspace) {
  return new InteractionParser(readViewer(ctx.db, ctx.userId).preferences.locale);
}

export function importReply(ctx: Workspace, turnId: string, text: string) {
  const parse = parser(ctx);
  const parts = appendParts(parse.push(protect(ctx, turnId, text)), parse.finish());
  const item = addMessage(ctx, "assistant", parts, turnId);
  finish(ctx, item, turnId);
}

async function stream(ctx: Workspace, item: ThreadItem, prompt: Prompt) {
  let parse = parser(ctx);
  let previous = "";
  let turnId: string | undefined;
  function append(parts: MessagePart[]) {
    if (!parts.length) return;
    const next = { ...item, parts: appendParts(item.parts, parts) };
    write(ctx, next, turnId);
    item = next;
    ctx.feed.delta(item.id, parts);
  }
  try {
    const source = ctx.space.stream({
      ...prompt,
      onAccepted: (id) => {
        // Record the correlation before waiting for a first text chunk: hooks can arrive first.
        turnId = id;
        ctx.db
          .update(messages)
          .set({ cohubTurnId: id })
          .where(and(eq(messages.userId, ctx.userId), eq(messages.id, prompt.clientMessageId!)))
          .run();
        write(ctx, item, id);
      },
    });
    for await (const reply of source) {
      if (!reply.turnId || (turnId && turnId !== reply.turnId)) fail("unavailable");
      turnId = reply.turnId;
      const text = protect(ctx, turnId, reply.text);
      if (!text.startsWith(previous)) {
        parse = parser(ctx);
        previous = "";
        item = { ...item, parts: [] };
        write(ctx, item, turnId);
        ctx.feed.publish();
      }
      append(present(ctx, turnId, parse.push(text.slice(previous.length))));
      previous = text;
      if (reply.done) {
        append(parse.finish());
        ctx.db.transaction(() => finish(ctx, item, reply.turnId));
        ctx.feed.publish();
        return;
      }
    }
  } catch {
    // Keep any readable prefix, including the parser's localized fallback on interruption.
  }
  const parts = appendParts(item.parts, parse.finish()).map((part): MessagePart =>
    part.type === "interaction" ? { type: "markdown", text: part.spec.fallback } : part,
  );
  write(ctx, { ...item, status: "failed", parts }, turnId);
  ctx.feed.publish();
}
