import { ProductId } from "@cobo/protocol";
import { and, eq, ne, or, sql } from "drizzle-orm";
import { memorySnapshot } from "./agent-memory";
import { afterAgentTurn } from "./agent-pass";
import type { CliCall } from "./cli/types";
import { messages } from "./db";
import { turnDelivered } from "./delivery";
import { needsBootstrap } from "./epoch-store";
import { fail } from "./errors";
import type { Workspace } from "./service";

type Submission = {
  task?: string;
  before: ReturnType<typeof memorySnapshot>;
  accepted: Promise<void>;
  settled: Promise<void>;
  nativeId?: string;
  acted?: boolean;
  root?: string;
};
type Pending = Map<string, Submission>;
const sessions = new WeakMap<Workspace["feed"], Map<string, Pending>>();

// A CLI call can precede native acceptance. Never replay a task once it could have acted.
export function noteAgentAction(
  ctx: Workspace,
  call: Pick<CliCall, "source" | "sessionId" | "turnId">,
) {
  if (call.source !== "turn") return;
  const pending = sessions.get(ctx.feed)?.get(call.sessionId);
  if (!pending) return;
  for (const entry of pending.values()) {
    if (!entry.nativeId || entry.nativeId === call.turnId) entry.acted = true;
  }
}

export function waitForUserAcceptance(ctx: Workspace) {
  if (!needsBootstrap(ctx)) return;
  const pending = sessions.get(ctx.feed)?.get(ctx.mainSessionId);
  return pending && [...pending.values()].at(-1)?.accepted;
}

function turnRows(ctx: Workspace, turnId: string) {
  return ctx.db
    .select()
    .from(messages)
    .where(and(eq(messages.userId, ctx.userId), eq(messages.cohubTurnId, turnId)))
    .orderBy(messages.createdAt, sql`rowid`)
    .all();
}

export function trackSubmission(ctx: Workspace, messageId: string, task?: string) {
  const bySession = sessions.get(ctx.feed) ?? new Map<string, Pending>();
  sessions.set(ctx.feed, bySession);
  const pending = bySession.get(ctx.mainSessionId) ?? new Map<string, Submission>();
  bySession.set(ctx.mainSessionId, pending);
  const previous = [...pending.values()].at(-1);
  const accepted = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  const current: Submission = {
    task,
    before: memorySnapshot(ctx),
    accepted: accepted.promise,
    settled: settled.promise,
  };
  pending.set(messageId, current);
  const recovering = task === undefined;
  if (recovering) accepted.resolve();

  function isUserTurn(turnId: string) {
    return turnRows(ctx, turnId).some(
      (row) =>
        row.botId === ctx.botId &&
        row.cohubSessionId === ctx.mainSessionId &&
        row.itemJson.role === "user" &&
        row.itemJson.status === "streaming",
    );
  }

  function verify(turnId: string, merged = false) {
    if (!ProductId.safeParse(turnId).success) fail("unavailable");
    if (!merged && [...pending.values()].some((entry) => entry.nativeId === turnId))
      fail("conflict");
    // A CLI delivery or a verified continuation into this very prompt can race its acceptance.
    for (const row of turnRows(ctx, turnId)) {
      if (row.botId !== ctx.botId || row.cohubSessionId !== ctx.mainSessionId) fail("conflict");
      if (row.itemJson.role === "assistant" && row.itemJson.status === "complete") continue;
      if (row.itemJson.role !== "user") fail("conflict");
      const entry = pending.get(row.id);
      if (merged && (entry || (recovering && row.itemJson.status === "complete"))) continue;
      if (!merged && entry?.root === turnId && entry.nativeId && entry.nativeId !== turnId)
        continue;
      fail("conflict");
    }
    if (!merged) current.nativeId = turnId;
  }

  function canRetry() {
    const { nativeId, acted } = current;
    if (acted || previous || pending.size !== 1 || pending.get(messageId) !== current) return false;
    if (nativeId && turnDelivered(ctx, nativeId)) return false;
    // No racing delivery, merged continuation or later user input, even if already settled.
    return !ctx.db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.userId, ctx.userId),
          eq(messages.botId, ctx.botId),
          eq(messages.cohubSessionId, ctx.mainSessionId),
          ne(messages.id, messageId),
          or(
            nativeId ? eq(messages.cohubTurnId, nativeId) : undefined,
            sql`rowid > (select rowid from ${messages} where ${messages.id} = ${messageId})`,
          ),
        ),
      )
      .get();
  }

  function remove(id: string) {
    pending.delete(id);
    if (!pending.size && bySession.get(ctx.mainSessionId) === pending)
      bySession.delete(ctx.mainSessionId);
  }

  async function finish(root?: string) {
    accepted.resolve();
    settled.resolve();
    if (!root) return remove(messageId);
    // The first observer of a completed root waits for all overlapping outcomes, not future submits.
    const active = [...pending.values()];
    const alreadyTracked = active.some((entry) => entry.root === root);
    current.root = root;
    if (alreadyTracked) return;
    await Promise.all(active.map((entry) => entry.settled));
    const users = turnRows(ctx, root).filter((row) => row.itemJson.role === "user");
    const group = users.map((row) => pending.get(row.id));
    for (const row of users) remove(row.id);
    const first = group.find((entry) => entry !== undefined);
    if (!first || ctx.signal.aborted || (users.length === 1 && first.task === undefined)) return;
    const tasks = users.map(({ itemJson: item }, index) => {
      const raw = group[index]?.task;
      if (raw !== undefined) return raw;
      const [part] = item.parts;
      if (item.parts.length === 1 && part.type === "markdown") return part.text;
    });
    if (!tasks.every((text) => text !== undefined)) return;
    try {
      await afterAgentTurn(ctx, root, tasks.length === 1 ? tasks[0] : tasks, first.before);
    } catch {
      if (!ctx.signal.aborted) console.error("cobo.agent_memory_pass_failed");
    }
  }

  return {
    previous: previous?.accepted,
    verify,
    isUserTurn,
    accepted: accepted.resolve,
    canRetry,
    finish,
  };
}
