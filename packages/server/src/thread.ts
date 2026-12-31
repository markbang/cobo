import { isDeepStrictEqual } from "node:util";
import {
  appendParts,
  InteractionParser,
  ThreadItem,
  type InteractionAction,
  type InteractionSpec,
  type MessagePart,
} from "@cobo/protocol";
import { and, eq } from "drizzle-orm";
import { coreMemory, memorySnapshot } from "./agent-memory";
import { afterAgentTurn } from "./agent-pass";
import { registerAgentArtifact } from "./artifacts";
import { readViewer } from "./auth";
import type { Prompt } from "./cohub";
import { agentText, assertInlineReply } from "./cohub/inline";
import { outputFilter } from "./cohub/output";
import { decisions, messages } from "./db";
import { fail } from "./errors";
import type { Workspace } from "./service";
import { agentTask, botPrompt, chatSystem, digest, forBot } from "./team";

type Card = Extract<MessagePart, { type: "interaction" }>;
type Choice = Exclude<InteractionSpec["component"], { kind: "options" | "artifact" }>;

function decisionOptions(choice: Choice) {
  return choice.kind === "brief"
    ? { time: choice.time, parameters: choice.parameters }
    : choice.options;
}

function sameDecision(row: typeof decisions.$inferSelect, choice: Choice) {
  return (
    row.kind === choice.kind &&
    row.title === choice.title &&
    isDeepStrictEqual(row.optionsJson, decisionOptions(choice))
  );
}

export function addMessage(
  ctx: Workspace,
  role: ThreadItem["role"],
  parts: MessagePart[],
  turnId?: string,
) {
  const binding = forBot(ctx, ctx.botId);
  if (
    binding.mainSessionId !== ctx.mainSessionId ||
    binding.memorySessionId !== ctx.memorySessionId
  )
    fail("forbidden");
  const item = ThreadItem.parse({
    id: crypto.randomUUID(),
    botId: ctx.botId,
    role,
    parts,
    createdAt: Date.now(),
    status: role === "assistant" && !turnId ? "streaming" : "complete",
  });
  ctx.db
    .insert(messages)
    .values({
      userId: ctx.userId,
      botId: ctx.botId,
      id: item.id,
      itemJson: item,
      createdAt: item.createdAt,
      cohubSessionId: ctx.mainSessionId,
      cohubTurnId: turnId,
    })
    .run();
  return item;
}

function decisionFor(
  { db, userId, botId, mainSessionId }: Workspace,
  turnId: string,
  blockId: string,
) {
  return db
    .select()
    .from(decisions)
    .where(
      and(
        eq(decisions.userId, userId),
        eq(decisions.botId, botId),
        eq(decisions.cohubSessionId, mainSessionId),
        eq(decisions.cohubTurnId, turnId),
        eq(decisions.blockId, blockId),
      ),
    )
    .get();
}

function saveDecision(
  { db, userId, botId, mainSessionId }: Workspace,
  messageId: string,
  turnId: string,
  blockId: string,
  choice: Choice,
) {
  db.insert(decisions)
    .values({
      id: crypto.randomUUID(),
      userId,
      botId,
      messageId,
      blockId,
      cohubSessionId: mainSessionId,
      cohubTurnId: turnId,
      kind: choice.kind,
      title: choice.title,
      optionsJson: decisionOptions(choice),
    })
    .run();
}

export function registerDecision(ctx: Workspace, turnId: string, blockId: string, choice: Choice) {
  const existing = decisionFor(ctx, turnId, blockId);
  if (existing) {
    if (!sameDecision(existing, choice)) fail("conflict");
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
  { db, userId, botId, mainSessionId }: Workspace,
  messageId: string,
  blockId: string,
) {
  const row = db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.userId, userId),
        eq(messages.botId, botId),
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

function resolve(choice: Choice, action: InteractionAction) {
  if (choice.kind === "brief" && action.type === "brief.confirm") {
    if (action.parameters.length !== choice.parameters.length) fail("invalid_request");
    const lines = [`${choice.title}: ${action.time}`];
    const parameters = choice.parameters.map((field) => {
      const value = action.parameters.find((item) => item.id === field.id);
      const option = field.options.find((item) => item.id === value?.optionId);
      if (!option) fail("invalid_request");
      lines.push(`${field.label}: ${option.label}`);
      return { id: field.id, optionId: option.id };
    });
    return { text: lines.join("\n"), resolutionJson: { time: action.time, parameters } };
  }
  if (choice.kind === "multi" && action.type === "multi.submit") {
    const selected = choice.options.filter((item) => action.optionIds.includes(item.id));
    if (selected.length !== action.optionIds.length) fail("invalid_request");
    return {
      text: `${choice.title}: ${selected.map((item) => item.label).join(", ")}`,
      resolutionJson: { optionIds: selected.map((item) => item.id) },
    };
  }
  if (
    (choice.kind === "decision" && action.type === "decision.resolve") ||
    (choice.kind === "comparison" && action.type === "comparison.choose")
  ) {
    const option = choice.options.find((item) => item.id === action.optionId);
    if (!option) fail("invalid_request");
    return {
      text: choice.kind === "decision" ? option.label : `${choice.title}: ${option.label}`,
      resolutionJson: { optionId: option.id },
    };
  }
  fail("invalid_request");
}

function select(ctx: Workspace, action: InteractionAction) {
  const { messageId, blockId } = action;
  const { component, turnId } = cardFor(ctx, messageId, blockId);
  if (component.kind === "artifact") fail("invalid_request");
  if (component.kind === "options") {
    if (action.type !== "option.send") fail("invalid_request");
    const option = component.options.find((item) => item.id === action.optionId);
    if (!option) fail("invalid_request");
    return option.label;
  }
  const row = decisionFor(ctx, turnId, blockId);
  if (row?.messageId !== messageId || !sameDecision(row, component)) fail("not_found");
  const { text, resolutionJson } = resolve(component, action);
  const changed = ctx.db
    .update(decisions)
    .set({ status: "resolved", resolutionJson, resolvedAt: Date.now(), updatedAt: Date.now() })
    .where(
      and(
        eq(decisions.userId, ctx.userId),
        eq(decisions.botId, ctx.botId),
        eq(decisions.id, row.id),
        eq(decisions.status, "pending"),
      ),
    )
    .returning()
    .get();
  if (!changed) fail("conflict");
  return text;
}

export function send(ctx: Workspace, input: string | InteractionAction) {
  const simulate = ctx.offline && ctx.simulate;
  if (simulate && typeof input === "string" && /\[cobo-|<\/?interaction-json/i.test(input))
    fail("invalid_request");
  const { prompt, reply } = ctx.db.transaction(() => {
    const text = typeof input === "string" ? input : select(ctx, input);
    const user = addMessage(ctx, "user", [{ type: "markdown", text: protect(ctx, "", text) }]);
    const reply = addMessage(ctx, "assistant", []);
    const task =
      ctx.feed.integration === "agent"
        ? agentTask(ctx, text, coreMemory(ctx))
        : ctx.feed.integration === "direct"
          ? { text, chatSystem: chatSystem(ctx) }
          : { text: ctx.offline ? text : botPrompt(ctx, `[cobo-user] ${JSON.stringify(text)}`) };
    return {
      prompt: {
        ...task,
        clientMessageId: user.id,
        ...(simulate && { simulate: (turnId: string) => simulate(ctx, turnId, input, text) }),
        sessionId: ctx.mainSessionId,
        signal: ctx.signal,
      },
      reply,
    };
  });
  const snapshot = ctx.feed.publish();
  ctx.background(stream(ctx, reply, prompt));
  return snapshot;
}

function write(ctx: Workspace, item: ThreadItem, turnId?: string, agentPromptHash?: string) {
  ctx.db
    .update(messages)
    .set({
      itemJson: ThreadItem.parse(item),
      updatedAt: Date.now(),
      cohubTurnId: turnId,
      agentPromptHash,
    })
    .where(
      and(eq(messages.userId, ctx.userId), eq(messages.botId, ctx.botId), eq(messages.id, item.id)),
    )
    .run();
}

function present(ctx: Workspace, turnId: string, parts: MessagePart[]) {
  const clean = outputFilter(ctx.db, ctx.userId, turnId);
  return parts.map((part): MessagePart => {
    if (part.type !== "interaction") return { ...part, text: clean(part.text) };
    // Check decoded fields too; JSON escapes can hide private paths until parsing.
    const spec = JSON.stringify(part.spec);
    if (
      part.spec.component.kind === "artifact" ||
      decisionFor(ctx, turnId, part.blockId) ||
      clean(spec) !== spec
    )
      return { type: "markdown", text: clean(part.spec.fallback) };
    return part;
  });
}

function finish(ctx: Workspace, item: ThreadItem, turnId: string) {
  const parts = present(ctx, turnId, item.parts);
  for (const part of parts) {
    if (
      part.type === "interaction" &&
      part.spec.component.kind !== "options" &&
      part.spec.component.kind !== "artifact"
    )
      saveDecision(ctx, item.id, turnId, part.blockId, part.spec.component);
  }
  write(ctx, { ...item, parts, status: "complete" }, turnId);
  return parts;
}

export function protect(ctx: Workspace, turnId: string, text: string) {
  return outputFilter(ctx.db, ctx.userId, turnId)(text);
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
  const before = prompt.outputDir ? memorySnapshot(ctx) : undefined;
  let parse = parser(ctx);
  let previous = "";
  let turnId: string | undefined;
  let filter: ReturnType<typeof outputFilter> | undefined;
  let draft: MessagePart[] = [];
  let fileAttempt = false;
  function append(parts: MessagePart[]) {
    const id = turnId;
    if (!parts.length || !id) return;
    draft = appendParts(draft, parts);
    // Until the final reply is committed a rewrite can invalidate any earlier block.
    const visible = parts.map((part): MessagePart => ({
      type: "markdown",
      text: filter!(part.type === "interaction" ? part.spec.fallback : part.text),
    }));
    const next = { ...item, parts: appendParts(item.parts, visible) };
    write(ctx, next, id);
    if (!item.parts.length) ctx.feed.publish();
    else ctx.feed.delta(item.id, visible);
    item = next;
  }
  try {
    const source = ctx.space.stream({
      ...prompt,
      onFile: () => {
        fileAttempt = true;
      },
      onAccepted: (id) => {
        // Record the correlation before waiting for a first text chunk: hooks can arrive first.
        if (
          prompt.outputDir &&
          ctx.db
            .select({ id: messages.id })
            .from(messages)
            .where(and(eq(messages.userId, ctx.userId), eq(messages.cohubTurnId, id)))
            .get()
        )
          fail("conflict");
        turnId = id;
        ctx.db
          .update(messages)
          .set({ cohubTurnId: id })
          .where(
            and(
              eq(messages.userId, ctx.userId),
              eq(messages.botId, ctx.botId),
              eq(messages.id, prompt.clientMessageId!),
            ),
          )
          .run();
        write(ctx, item, id, prompt.outputDir ? digest(prompt.text) : undefined);
      },
    });
    for await (const reply of source) {
      if (!reply.turnId || (turnId && turnId !== reply.turnId)) fail("unavailable");
      turnId = reply.turnId;
      filter ??= outputFilter(ctx.db, ctx.userId, turnId);
      const filtered = filter(reply.text, !reply.done);
      const text = prompt.outputDir ? agentText(filtered, !reply.done, prompt.task) : filtered;
      if (prompt.outputDir && reply.done) {
        // Rebuild from the verified final turn: a tool round can replace all earlier text.
        draft = [];
        if (reply.deliveryPath) {
          const register = await registerAgentArtifact(
            ctx,
            reply.turnId,
            reply.deliveryPath,
            (card) => {
              write(ctx, { ...item, status: "complete", parts: [card] }, reply.turnId);
            },
          );
          ctx.db.transaction(register);
        } else {
          const final = parser(ctx);
          const parts = appendParts(final.push(text), final.finish());
          assertInlineReply(parts, prompt.task);
          draft = ctx.db.transaction(() => finish(ctx, { ...item, parts }, reply.turnId));
        }
        ctx.feed.publish();
        try {
          await afterAgentTurn(
            ctx,
            reply.turnId,
            prompt.task!,
            draft.map((p) => (p.type === "markdown" ? p.text : p.spec.fallback)).join(""),
            !!reply.deliveryPath,
            before,
          );
        } catch {
          if (!ctx.signal.aborted) console.error("cobo.agent_memory_pass_failed");
        }
        return;
      }
      if (!text.startsWith(previous)) {
        parse = parser(ctx);
        previous = "";
        draft = [];
        item = { ...item, parts: [] };
        write(ctx, item, turnId);
        ctx.feed.publish();
      }
      append(parse.push(text.slice(previous.length)));
      previous = text;
      if (reply.done) {
        append(parse.finish());
        ctx.db.transaction(() => finish(ctx, { ...item, parts: draft }, reply.turnId));
        ctx.feed.publish();
        return;
      }
    }
  } catch {
    // Never present an unverified agent draft as the result of a failed turn.
  }
  if (prompt.outputDir) item = { ...item, parts: [], canRecheck: fileAttempt ? true : undefined };
  else append(parse.finish());
  write(ctx, { ...item, status: "failed" }, turnId);
  ctx.feed.publish();
}
