import {
  Cursor,
  WorkbenchSnapshot,
  type MemoryEntry,
  type MessagePart,
  type WorkbenchEvent,
} from "@cobo/protocol";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { readViewer, type Auth } from "./auth";
import { avatarSets } from "./avatar-store";
import {
  artifacts,
  assistants,
  decisions,
  handoffs,
  hookDeliveries,
  loops,
  messages,
  notifications,
  workers,
  writeReceipts,
  type CoboDatabase,
} from "./db";
import { readMessage } from "./db/message";
import { deliveryId } from "./delivery";
import { fail } from "./errors";
import { pendingLoopRuns } from "./loop-runs";
import { botProfiles } from "./team";

export function notify(db: CoboDatabase, input: Omit<typeof notifications.$inferInsert, "id">) {
  const { userId, collapseKey } = input;
  const id = crypto.randomUUID();
  const inserted = db
    .insert(notifications)
    .values({ ...input, id })
    .onConflictDoNothing()
    .returning()
    .get();
  if (!inserted || !collapseKey) return;
  db.delete(notifications)
    .where(
      and(
        eq(notifications.userId, userId),
        eq(notifications.botId, inserted.botId),
        eq(notifications.collapseKey, collapseKey),
        isNull(notifications.readAt),
        sql`${notifications.id} <> ${id}`,
      ),
    )
    .run();
}

function workload(state: WorkbenchSnapshot) {
  const profiles = new Map(state.bots?.map((bot) => [bot.slug, bot]));
  const last = new Map<string, number>();
  function record(slug: string, at: number, failed: boolean, active?: "thinking" | "working") {
    const bot = profiles.get(slug);
    if (!bot || bot.status === "working") return;
    if (active) bot.status = active;
    else if (bot.status !== "thinking" && at >= (last.get(slug) ?? 0)) {
      bot.status = failed ? "error" : "done";
      last.set(slug, at);
    }
  }
  for (const item of state.thread) {
    if (item.role === "user" && !state.agent) continue;
    let active: "thinking" | "working" | undefined;
    if (item.status === "streaming")
      active = item.role === "assistant" && item.parts.length ? "working" : "thinking";
    else if (
      state.agent &&
      item.role === "assistant" &&
      profiles.get(item.botId!)?.status === "thinking"
    )
      active = "working";
    record(item.botId!, item.createdAt, item.status === "failed", active);
  }
  for (const transfer of state.handoffs ?? []) {
    for (const slug of [transfer.fromBotId, transfer.toBotId])
      record(
        slug,
        transfer.updatedAt,
        transfer.status === "failed",
        transfer.status === "running" ? "working" : undefined,
      );
  }
  for (const loop of state.loops) {
    const status = loop.lastRun?.status;
    if (status)
      record(
        loop.botId!,
        loop.lastTriggeredAt ?? 0,
        status === "failed",
        status === "received" || status === "submitted" ? "working" : undefined,
      );
  }
  for (const decision of state.decisions) {
    const bot = profiles.get(decision.botId!);
    if (bot && decision.status === "pending") {
      bot.pendingCount++;
      if (bot.status === "done") bot.status = "waiting";
    }
  }
  return state;
}

type Frame = { id: number; bytes: Uint8Array };
const encoder = new TextEncoder();
function frame(id: number, event: WorkbenchEvent): Frame {
  return { id, bytes: encoder.encode(`id: ${id}\ndata: ${JSON.stringify(event)}\n\n`) };
}

export class Feed {
  private cursor = Date.now() * 1000;
  memoryLoaded = false;
  private memory: MemoryEntry[] = [];
  private memoryUnavailable: string[] = [];
  private history: Frame[] = [];
  private size = 0;
  private listeners = new Map<(frame: Frame) => void, () => void>();

  constructor(
    readonly db: CoboDatabase,
    readonly userId: string,
    readonly integration: Auth["integration"] = "full",
  ) {}

  resetBlocked() {
    const { db, userId } = this;
    const blocked = new Set<string>();
    if (this.integration !== "agent") return blocked;
    const reports = db
      .select({ botId: handoffs.fromBotId })
      .from(handoffs)
      .where(
        and(
          eq(handoffs.userId, userId),
          eq(handoffs.status, "running"),
          isNotNull(handoffs.reportTurnId),
        ),
      )
      .all();
    const runs = db
      .select({ botId: loops.botId })
      .from(loops)
      .where(pendingLoopRuns(userId, "live"))
      .all();
    for (const { botId } of [...reports, ...runs]) blocked.add(botId);
    const pending = db
      .select({
        id: workers.id,
        botId: workers.botId,
        status: workers.status,
        space: workers.cohubSpaceId,
      })
      .from(workers)
      .innerJoin(
        assistants,
        and(
          eq(assistants.userId, workers.userId),
          eq(assistants.cohubSpaceId, workers.cohubSpaceId),
        ),
      )
      .where(and(eq(workers.userId, userId), inArray(workers.status, ["running", "reported"])))
      .all();
    for (const { id, botId, status, space } of pending) {
      if (blocked.has(botId)) continue;
      // A lost wake receipt leaves a running worker whose retry must use the same destination.
      if (
        status === "reported" ||
        db
          .select({ key: hookDeliveries.deliveryKey })
          .from(hookDeliveries)
          .where(
            and(
              eq(hookDeliveries.userId, userId),
              eq(hookDeliveries.cohubSpaceId, space),
              sql`${hookDeliveries.deliveryKey} GLOB ${`claim:${deliveryId("worker-report", id)}:*`}`,
            ),
          )
          .get()
      )
        blocked.add(botId);
    }
    return blocked;
  }

  snapshot(cursor = this.cursor) {
    const { db, userId } = this;
    const viewer = readViewer(db, userId);
    const resetBlocked = [...this.resetBlocked()];
    const appearances = avatarSets(db, userId);
    const state = WorkbenchSnapshot.parse({
      cursor,
      viewer,
      ...(this.integration === "direct" && { chatOnly: true }),
      ...(this.integration === "agent" && { agent: true }),
      ...(resetBlocked.length && { resetBlocked }),
      bots: botProfiles(db, userId, this.integration).map((bot) => {
        const appearance = appearances.get(bot.slug);
        return appearance ? { ...bot, appearance } : bot;
      }),
      handoffs: db
        .select({
          id: handoffs.id,
          fromBotId: handoffs.fromBotId,
          toBotId: handoffs.toBotId,
          goal: handoffs.goal,
          status: handoffs.status,
          report: handoffs.report,
          artifactIds: handoffs.artifactIds,
          createdAt: handoffs.createdAt,
          updatedAt: handoffs.updatedAt,
        })
        .from(handoffs)
        .where(eq(handoffs.userId, userId))
        .orderBy(handoffs.createdAt, sql`rowid`)
        .all(),
      memory: this.memory,
      ...(this.memoryUnavailable.length && { memoryUnavailable: this.memoryUnavailable }),
      thread: db
        .select({ message: messages, clientRequestId: writeReceipts.clientRequestId })
        .from(messages)
        .leftJoin(
          writeReceipts,
          and(eq(writeReceipts.userId, messages.userId), eq(writeReceipts.messageId, messages.id)),
        )
        .where(eq(messages.userId, userId))
        .orderBy(messages.createdAt, sql`messages.rowid`)
        .all()
        .map(
          ({
            message: { itemJson, workJson, id, botId, cohubTurnId, agentPromptHash },
            clientRequestId,
          }) => ({
            ...readMessage({ itemJson, workJson, id, botId }),
            ...(itemJson.role === "user" && clientRequestId && { clientRequestId }),
            id,
            botId,
            canRecheck:
              this.integration === "agent" &&
              cohubTurnId &&
              itemJson.role === "assistant" &&
              itemJson.status === "failed" &&
              !itemJson.parts.length &&
              (agentPromptHash === null || itemJson.canRecheck)
                ? true
                : undefined,
          }),
        ),
      decisions: db
        .select()
        .from(decisions)
        .where(eq(decisions.userId, userId))
        .orderBy(desc(decisions.createdAt))
        .all()
        .map(
          ({ id, botId, messageId, blockId, kind, title, optionsJson, status, resolutionJson }) => {
            const card = { id, botId, messageId, blockId, title, status, optionId: null };
            if (!Array.isArray(optionsJson))
              return { ...card, kind, ...optionsJson, options: [], confirmation: resolutionJson };
            return {
              ...card,
              ...(kind === "decision" ? {} : { kind }),
              options: optionsJson,
              ...(kind === "multi" ? { optionIds: null } : {}),
              ...resolutionJson,
            };
          },
        ),
      notifications: db
        .select()
        .from(notifications)
        .where(eq(notifications.userId, userId))
        .orderBy(desc(notifications.createdAt), sql`rowid desc`)
        .all()
        .map(({ id, botId, title, delivery, createdAt, readAt }) => ({
          id,
          botId,
          title,
          delivery: viewer.preferences.notifications ? delivery : "silent",
          createdAt,
          readAt,
        })),
      loops: db
        .select()
        .from(loops)
        .where(eq(loops.userId, userId))
        .orderBy(desc(loops.createdAt), sql`rowid desc`)
        .all()
        .map(({ id, botId, title, enabled, triggerJson, lastTriggeredAt, runJson }) => ({
          id,
          botId,
          title,
          enabled,
          trigger: triggerJson,
          lastTriggeredAt,
          lastRun: runJson && { status: runJson.status, summary: runJson.summary },
        })),
      artifacts: db
        .select()
        .from(artifacts)
        .where(eq(artifacts.userId, userId))
        .all()
        .map(({ id, botId, path, mime, size }) => ({
          id,
          botId,
          name: path.split("/").at(-1),
          mime,
          ...(size !== null && { size }),
        })),
    });
    return workload(state);
  }

  get memoryEntries(): readonly MemoryEntry[] {
    return this.memory;
  }

  setMemoryScope(botId: string | undefined, entries: MemoryEntry[] | null) {
    const scopes = [undefined, ...botProfiles(this.db, this.userId).map((bot) => bot.slug)];
    this.setMemory(
      scopes.flatMap((scope) =>
        scope === botId
          ? (entries ?? []).map((entry) => (botId ? { ...entry, botId } : entry))
          : this.memory.filter((entry) => entry.botId === scope),
      ),
      scopes
        .filter((scope) =>
          scope === botId ? entries === null : this.memoryUnavailable.includes(scope ?? "shared"),
        )
        .map((scope) => scope ?? "shared"),
    );
  }

  setMemory(entries: MemoryEntry[], unavailable: string[] = []) {
    if (!WorkbenchSnapshot.shape.memory.safeParse(entries).success) fail("unavailable");
    this.memoryLoaded = true;
    if (
      JSON.stringify(entries) === JSON.stringify(this.memory) &&
      JSON.stringify(unavailable) === JSON.stringify(this.memoryUnavailable)
    )
      return;
    this.memoryUnavailable = unavailable;
    this.memory = entries;
    this.publish();
  }

  publish() {
    const snapshot = this.snapshot(this.cursor + 1);
    this.emit({ type: "snapshot", snapshot });
    return snapshot;
  }

  delta(messageId: string, parts: MessagePart[]) {
    this.emit({ type: "message.delta", messageId, parts });
  }

  private emit(event: WorkbenchEvent) {
    const next = frame(++this.cursor, event);
    this.history.push(next);
    this.size += next.bytes.length;
    while (this.history.length > 96 || this.size > 2 * 1024 * 1024)
      this.size -= this.history.shift()!.bytes.length;
    for (const send of this.listeners.keys()) send(next);
  }

  close() {
    for (const stop of this.listeners.values()) stop();
  }

  subscribe(req: Request, active: () => boolean) {
    const raw = req.headers.get("last-event-id");
    const last = raw === null ? null : Number(raw);
    if (last !== null && (!Cursor.safeParse(last).success || String(last) !== raw))
      fail("invalid_request");
    let stop: (cancelled?: boolean | Event) => void;
    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          const write = (bytes: Uint8Array) => {
            if (!active() || (controller.desiredSize ?? 0) <= 0) return stop();
            controller.enqueue(bytes);
          };
          const send = ({ bytes }: Frame) => write(bytes);
          const heartbeat = setInterval(() => write(encoder.encode(": ping\n\n")), 15_000);
          stop = (cancelled) => {
            if (!this.listeners.delete(send)) return;
            clearInterval(heartbeat);
            req.signal.removeEventListener("abort", stop);
            if (cancelled !== true) controller.close();
          };
          this.listeners.set(send, stop);
          if (req.signal.aborted) return stop();
          req.signal.addEventListener("abort", stop, { once: true });
          write(encoder.encode(": connected\n\n"));
          if (last === this.cursor) return;
          if (last !== null && this.history.some((item) => item.id === last + 1)) {
            for (const item of this.history)
              if (item.id > last && this.listeners.has(send)) send(item);
          } else if (this.listeners.has(send))
            send(frame(this.cursor, { type: "snapshot", snapshot: this.snapshot() }));
        },
        cancel: () => stop(true),
      },
      new ByteLengthQueuingStrategy({ highWaterMark: 4 * 1024 * 1024 }),
    );
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store, no-transform",
        "x-accel-buffering": "no",
      },
    });
  }
}
