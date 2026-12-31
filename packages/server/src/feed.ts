import {
  Cursor,
  WorkbenchSnapshot,
  type MemoryEntry,
  type MessagePart,
  type WorkbenchEvent,
} from "@cobo/protocol";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { readViewer } from "./auth";
import { artifacts, decisions, loops, messages, notifications, type CoboDatabase } from "./db";
import { fail } from "./errors";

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
        eq(notifications.collapseKey, collapseKey),
        isNull(notifications.readAt),
        sql`${notifications.id} <> ${id}`,
      ),
    )
    .run();
}

type Frame = { id: number; bytes: Uint8Array };
const encoder = new TextEncoder();
function frame(id: number, event: WorkbenchEvent): Frame {
  return { id, bytes: encoder.encode(`id: ${id}\ndata: ${JSON.stringify(event)}\n\n`) };
}

export class Feed {
  private cursor = Date.now() * 1000;
  private memory: MemoryEntry[] = [];
  private history: Frame[] = [];
  private size = 0;
  private listeners = new Map<(frame: Frame) => void, () => void>();

  constructor(
    readonly db: CoboDatabase,
    readonly userId: string,
  ) {}

  snapshot(cursor = this.cursor) {
    const { db, userId } = this;
    const viewer = readViewer(db, userId);
    return WorkbenchSnapshot.parse({
      cursor,
      viewer,
      memory: this.memory,
      thread: db
        .select()
        .from(messages)
        .where(eq(messages.userId, userId))
        .orderBy(messages.createdAt, sql`rowid`)
        .all()
        .map((row) => row.itemJson),
      decisions: db
        .select()
        .from(decisions)
        .where(eq(decisions.userId, userId))
        .orderBy(desc(decisions.createdAt))
        .all()
        .map(({ id, messageId, blockId, kind, title, optionsJson, status, resolutionJson }) => {
          const card = { id, messageId, blockId, title, status, optionId: null };
          if (!Array.isArray(optionsJson))
            return { ...card, kind, ...optionsJson, options: [], confirmation: resolutionJson };
          return {
            ...card,
            ...(kind === "decision" ? {} : { kind }),
            options: optionsJson,
            ...(kind === "multi" ? { optionIds: null } : {}),
            ...resolutionJson,
          };
        }),
      notifications: db
        .select()
        .from(notifications)
        .where(eq(notifications.userId, userId))
        .orderBy(desc(notifications.createdAt), sql`rowid desc`)
        .all()
        .map(({ id, title, delivery, createdAt, readAt }) => ({
          id,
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
        .map(({ id, title, enabled, triggerJson, lastTriggeredAt, runJson }) => ({
          id,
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
        .map(({ id, path, mime }) => ({ id, name: path.split("/").at(-1), mime })),
    });
  }

  setMemory(entries: MemoryEntry[]) {
    if (JSON.stringify(entries) === JSON.stringify(this.memory)) return;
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
