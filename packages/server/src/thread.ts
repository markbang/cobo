import { isDeepStrictEqual } from "node:util";
import {
  appendParts,
  InteractionParser,
  ThreadItem,
  type InteractionAction,
  type InteractionSpec,
  type MessagePart,
} from "@cobo/protocol";
import { and, eq, isNull, type SQL } from "drizzle-orm";
import { coreMemory } from "./agent-memory";
import { trackSubmission } from "./agent-submissions";
import { readViewer } from "./auth";
import { publicContent } from "./cli/content";
import type { Prompt } from "./cohub";
import { MainSessionFault } from "./cohub/session-fault";
import { decisions, messages } from "./db";
import { readMessage, storeMessage } from "./db/message";
import { rotateMain } from "./epoch";
import { acceptedBootstrap, ownsMain } from "./epoch-store";
import { fail } from "./errors";
import type { Workspace } from "./service";
import { agentTask, botPrompt, chatSystem, digest, forBot } from "./team";
import type { Receipt } from "./write-receipts";

type Card = Extract<MessagePart, { type: "interaction" }>;
type Choice = Exclude<InteractionSpec["component"], { kind: "options" | "artifact" | "work" }>;

function isChoice(component: InteractionSpec["component"]): component is Choice {
  return component.kind !== "options" && component.kind !== "artifact" && component.kind !== "work";
}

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
    status:
      !turnId && (role === "assistant" || ctx.feed.integration === "agent")
        ? "streaming"
        : "complete",
  });
  ctx.db
    .insert(messages)
    .values({
      userId: ctx.userId,
      botId: ctx.botId,
      id: item.id,
      ...storeMessage(item),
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
  origin = mainSessionId,
) {
  return db
    .select()
    .from(decisions)
    .where(
      and(
        eq(decisions.userId, userId),
        eq(decisions.botId, botId),
        eq(decisions.cohubSessionId, origin),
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
  if (!isChoice(choice)) fail("invalid_request");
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

function validFields(value: unknown): boolean {
  if (typeof value === "string") return publicContent(value);
  return !value || typeof value !== "object" || Object.values(value).every(validFields);
}

export function addAgentCard(
  ctx: Workspace,
  turnId: string,
  blockId: string,
  spec: InteractionSpec,
): void {
  if (ctx.feed.integration !== "agent" || !turnId) fail("forbidden");
  const { component } = spec;
  if (component.kind === "artifact" || component.kind === "work" || !validFields(spec))
    fail("invalid_request");
  ctx.db.transaction(() => {
    if (decisionFor(ctx, turnId, blockId)) fail("conflict");
    const item = addMessage(ctx, "assistant", [{ type: "interaction", blockId, spec }], turnId);
    if (component.kind !== "options") saveDecision(ctx, item.id, turnId, blockId, component);
  });
}

function lookupCard(ctx: Workspace, messageId: string, blockId: string) {
  const { db, userId, botId } = ctx;
  const row = db
    .select()
    .from(messages)
    .where(and(eq(messages.userId, userId), eq(messages.botId, botId), eq(messages.id, messageId)))
    .get();
  if (!row?.cohubTurnId || row.itemJson.role !== "assistant") fail("not_found");
  const origin = row.cohubSessionId;
  if (
    !origin ||
    (ctx.feed.integration === "agent" ? !ownsMain(ctx, origin) : origin !== ctx.mainSessionId)
  )
    fail("not_found");
  if (row.itemJson.status !== "complete") fail("conflict");
  const card = readMessage(row).parts.find(
    (part): part is Card => part.type === "interaction" && part.blockId === blockId,
  );
  if (!card) fail("not_found");
  return { component: card.spec.component, turnId: row.cohubTurnId, origin };
}

export function cardFor(ctx: Workspace, messageId: string, blockId: string) {
  const { component, turnId } = lookupCard(ctx, messageId, blockId);
  return { component, turnId };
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
  const { component, turnId, origin } = lookupCard(ctx, messageId, blockId);
  if (component.kind === "artifact" || component.kind === "work") fail("invalid_request");
  if (component.kind === "options") {
    if (action.type !== "option.send") fail("invalid_request");
    const option = component.options.find((item) => item.id === action.optionId);
    if (!option) fail("invalid_request");
    return option.label;
  }
  const row = decisionFor(ctx, turnId, blockId, origin);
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

export function send(ctx: Workspace, input: string | InteractionAction, receipt?: Receipt) {
  const simulate = ctx.offline && ctx.simulate;
  const delivery = ctx.db.transaction(() => {
    const text = typeof input === "string" ? input : select(ctx, input);
    if (!publicContent(text)) fail("invalid_request");
    const user = addMessage(ctx, "user", [{ type: "markdown", text }]);
    receipt?.message(user.id);
    if (ctx.feed.integration === "agent") return { user, text };
    const reply = addMessage(ctx, "assistant", []);
    const task =
      ctx.feed.integration === "direct"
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
  ctx.background(
    delivery.user
      ? runAgent(ctx, delivery.user, delivery.text)
      : stream(ctx, delivery.reply, delivery.prompt),
  );
  return snapshot;
}

function messageKey(ctx: Workspace, id: string) {
  return and(eq(messages.userId, ctx.userId), eq(messages.botId, ctx.botId), eq(messages.id, id));
}

function write(
  ctx: Workspace,
  item: ThreadItem,
  turnId?: string,
  guard?: SQL,
  agentPromptHash?: string,
) {
  const update = ctx.db
    .update(messages)
    .set({
      itemJson: ThreadItem.parse(item),
      updatedAt: Date.now(),
      cohubTurnId: turnId,
      agentPromptHash,
    })
    .where(and(messageKey(ctx, item.id), guard));
  if (guard) return update.returning({ id: messages.id }).get();
  update.run();
}

function markdown(part: MessagePart): MessagePart {
  const text = part.type === "interaction" ? part.spec.fallback : part.text;
  if (!publicContent(text)) fail("invalid_request");
  return { type: "markdown", text };
}

function present(ctx: Workspace, turnId: string, parts: MessagePart[]) {
  return parts.map((part): MessagePart => {
    if (
      part.type === "markdown" ||
      part.spec.component.kind === "artifact" ||
      part.spec.component.kind === "work" ||
      decisionFor(ctx, turnId, part.blockId) ||
      !validFields(part.spec)
    )
      return markdown(part);
    return part;
  });
}

function finish(ctx: Workspace, item: ThreadItem, turnId: string) {
  const parts = present(ctx, turnId, item.parts);
  for (const part of parts) {
    if (part.type === "interaction" && isChoice(part.spec.component))
      saveDecision(ctx, item.id, turnId, part.blockId, part.spec.component);
  }
  write(ctx, { ...item, parts, status: "complete" }, turnId);
  return parts;
}

function parser(ctx: Workspace) {
  return new InteractionParser(readViewer(ctx.db, ctx.userId).preferences.locale);
}

export function importReply(ctx: Workspace, turnId: string, text: string) {
  if (ctx.feed.integration === "agent") fail("forbidden");
  const parse = parser(ctx);
  const parts = appendParts(parse.push(text), parse.finish());
  ctx.db.transaction(() => {
    const item = addMessage(ctx, "assistant", parts, turnId);
    finish(ctx, item, turnId);
  });
}

// A verified CLI callback can arrive before the native prompt returns its turn ID.
const accepting = new WeakMap<Workspace["feed"], Map<string, Prompt>>();

export function acceptingMessage(ctx: Workspace, text: string) {
  const prompt = accepting.get(ctx.feed)?.get(ctx.mainSessionId);
  if (prompt?.text === text) return { id: prompt.clientMessageId, task: prompt.task };
}

export function isAcceptingPrompt(ctx: Workspace, text: string) {
  return !!acceptingMessage(ctx, text);
}

function streaming(ctx: Workspace, user: ThreadItem, turnId?: string) {
  return and(
    eq(messages.itemJson, user),
    eq(messages.cohubSessionId, ctx.mainSessionId),
    turnId ? eq(messages.cohubTurnId, turnId) : isNull(messages.cohubTurnId),
  );
}

async function recover(
  ctx: Workspace,
  user: ThreadItem,
  text: string,
  turnId: string | undefined,
  retry: () => boolean,
) {
  if (!ctx.exclusive || ctx.signal.aborted) return;
  return ctx.exclusive(async () => {
    const guard = and(messageKey(ctx, user.id), streaming(ctx, user, turnId));
    if (!ctx.db.select({ id: messages.id }).from(messages).where(guard).get()) return;
    const next = await rotateMain(ctx, user.id);
    if (ctx.signal.aborted || !retry()) return;
    const moved = ctx.db
      .update(messages)
      .set({ cohubSessionId: next.mainSessionId, cohubTurnId: null, updatedAt: Date.now() })
      .where(guard)
      .returning({ id: messages.id })
      .get();
    if (!moved) return;
    // Enqueue first, but release the request lock before observing the replacement turn.
    return { job: runAgent(next, user, text, false) };
  });
}

// The user item owns the turn lifecycle. Only explicit deliveries create assistant items.
async function runAgent(
  ctx: Workspace,
  user: ThreadItem,
  text: string,
  allowRecovery = true,
): Promise<void> {
  const submission = trackSubmission(ctx, user.id, text);
  const pending = accepting.get(ctx.feed) ?? new Map<string, Prompt>();
  accepting.set(ctx.feed, pending);
  let prompt: Prompt | undefined;
  let settleContext: ((accepted: boolean) => void) | undefined;
  let turnId: string | undefined;
  let root: string | undefined;
  let fault: MainSessionFault | undefined;
  try {
    // Only serialize native acceptance, never the HTTP response or model execution.
    if (submission.previous) await submission.previous;
    ctx.signal.throwIfAborted();
    const { delta, settle, ...task } = agentTask(ctx, text, coreMemory(ctx));
    settleContext = settle;
    prompt = {
      ...task,
      privateNotes: true,
      liveFollowup: true,
      clientMessageId: user.id,
      sessionId: ctx.mainSessionId,
      signal: ctx.signal,
    };
    pending.set(ctx.mainSessionId, prompt);
    const source = ctx.space.stream({
      ...prompt,
      isUserTurn: allowRecovery && submission.previous ? submission.isUserTurn : undefined,
      onSending(sent) {
        if (!prompt || pending.get(ctx.mainSessionId) !== prompt) fail("conflict");
        prompt.text = sent;
      },
      onAccepted(id) {
        const active = pending.get(ctx.mainSessionId);
        if (turnId || active?.clientMessageId !== user.id) fail("conflict");
        submission.verify(id);
        const hash = delta ? digest(active.text) : undefined;
        ctx.db.transaction(() => {
          if (!write(ctx, user, id, streaming(ctx, user), hash)) fail("conflict");
          acceptedBootstrap(ctx);
        });
        settle(true);
        pending.delete(ctx.mainSessionId);
        turnId = id;
        submission.accepted();
      },
    });
    for await (const reply of source) {
      if (!turnId || reply.turnId !== turnId) fail("unavailable");
      if (reply.done) {
        if (reply.mergedIntoTurnId !== undefined) {
          if (reply.mergedIntoTurnId === turnId) fail("unavailable");
          submission.verify(reply.mergedIntoTurnId, true);
        }
        root = reply.mergedIntoTurnId ?? turnId;
        break;
      }
    }
  } catch (error) {
    root = undefined;
    if (allowRecovery && error instanceof MainSessionFault) fault = error;
  } finally {
    if (!turnId) settleContext?.(false);
    if (pending.get(ctx.mainSessionId) === prompt) pending.delete(ctx.mainSessionId);
  }
  try {
    if (fault) {
      submission.accepted();
      const safe = fault.retrySafe && !turnId;
      const next = await recover(
        ctx,
        user,
        text,
        turnId,
        () => safe && submission.canRetry(),
      ).catch(() => undefined);
      if (next) return next.job;
    }
    // Shutdown stops the observer, not the accepted native turn. Startup resumes its binding.
    if (ctx.signal.aborted && turnId && !root) return;
    const item = { ...user, status: root ? "complete" : "failed" } as const;
    if (!write(ctx, item, root ?? turnId, streaming(ctx, user, turnId))) {
      root = undefined;
      return;
    }
    ctx.feed.publish();
  } finally {
    await submission.finish(root);
  }
}

async function stream(ctx: Workspace, item: ThreadItem, prompt: Prompt) {
  let parse = parser(ctx);
  let previous = "";
  let turnId: string | undefined;
  let draft: MessagePart[] = [];
  function append(parts: MessagePart[]) {
    const id = turnId;
    if (!parts.length || !id) return;
    draft = appendParts(draft, parts);
    // Until the final reply is committed a rewrite can invalidate any earlier block.
    const visible = parts.map(markdown);
    const next = { ...item, parts: appendParts(item.parts, visible) };
    write(ctx, next, id);
    if (!item.parts.length) ctx.feed.publish();
    else ctx.feed.delta(item.id, visible);
    item = next;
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
          .where(
            and(
              eq(messages.userId, ctx.userId),
              eq(messages.botId, ctx.botId),
              eq(messages.id, prompt.clientMessageId!),
            ),
          )
          .run();
        write(ctx, item, id);
      },
    });
    for await (const reply of source) {
      if (!reply.turnId || (turnId && turnId !== reply.turnId)) fail("unavailable");
      turnId = reply.turnId;
      const { text } = reply;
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
    // Preserve the partial reply in direct and full modes.
  }
  const tail = parse.finish();
  if (validFields(tail)) append(tail);
  write(ctx, { ...item, status: "failed" }, turnId);
  ctx.feed.publish();
}
