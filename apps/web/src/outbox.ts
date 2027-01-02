import { Cursor, ProductId, SendMessage, type WorkbenchSnapshot } from "@cobo/protocol";
import { CoboError, type WriteKey } from "@cobo/sdk";
import type { Member } from "./team-model";

const lifetime = 15 * 60_000;
const record = SendMessage.required().extend({ clientRequestId: ProductId, createdAt: Cursor });
export type Outgoing = ReturnType<typeof record.parse> & {
  failure?: "uncertain" | "rejected";
  accepted?: boolean;
  before?: string;
};
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Connection = {
  snapshot: WorkbenchSnapshot;
  team: Member[];
  approved(): boolean;
  sendMessage(
    input: SendMessage,
    allow: string | undefined,
    key: WriteKey,
  ): Promise<WorkbenchSnapshot>;
  apply(request: Promise<WorkbenchSnapshot>): Promise<void>;
};

function fresh(createdAt: number, now: number) {
  return createdAt <= now && now - createdAt < lifetime;
}

function restore(storage: () => Store, key: string, snapshot: WorkbenchSnapshot): Outgoing[] {
  try {
    const raw: unknown = JSON.parse(storage().getItem(key) ?? "[]");
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const now = Date.now();
    const team = new Set(snapshot.bots?.length ? snapshot.bots.map((bot) => bot.slug) : ["cos"]);
    const items: Outgoing[] = [];
    for (const value of raw) {
      const { data } = record.safeParse(value);
      if (
        !data ||
        !fresh(data.createdAt, now) ||
        !team.has(data.botId) ||
        seen.has(data.clientRequestId)
      )
        continue;
      seen.add(data.clientRequestId);
      items.push(data);
    }
    return items;
  } catch {
    return [];
  }
}

function pending(item: Outgoing) {
  return !item.accepted && item.failure !== "rejected";
}

export function laneHead(items: Outgoing[], slug: string, receipts?: ReadonlySet<string>) {
  // An uncertain head still occupies its lane until receipt or original-key retry.
  const head = items.find(
    (item) => item.botId === slug && pending(item) && !receipts?.has(item.clientRequestId),
  );
  return head?.failure ? undefined : head;
}

export function userReceipts(snapshot: WorkbenchSnapshot) {
  const receipts = new Set<string>();
  for (const item of snapshot.thread) {
    if (item.role === "user" && item.clientRequestId) receipts.add(item.clientRequestId);
  }
  return receipts;
}

export function unconfirmed(snapshot: WorkbenchSnapshot, items: Outgoing[]) {
  if (!items.length) return items;
  const receipts = userReceipts(snapshot);
  // Keep local bubbles in place as later submissions become server rows.
  const next = new Map<string, string>();
  const remaining: Outgoing[] = [];
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (receipts.has(item.clientRequestId)) next.set(item.botId, item.clientRequestId);
    else if (!item.before && !pending(item) && next.has(item.botId)) {
      remaining.push({ ...item, before: next.get(item.botId) });
    } else remaining.push(item);
  }
  return remaining.reverse();
}

function rejected(error: unknown) {
  return (
    error instanceof CoboError &&
    ["invalid_request", "not_found", "forbidden", "conflict"].includes(error.code)
  );
}

export function restoreQueue(
  snapshot: WorkbenchSnapshot,
  approved: boolean,
  storage?: () => Store,
) {
  const outbox = new Outbox(snapshot, storage);
  // Only project the first frame. Dispatch rechecks consent against the original queue.
  const pending =
    snapshot.agent && !approved
      ? outbox.items.map((item): Outgoing => ({ ...item, failure: "rejected" }))
      : outbox.items;
  return { outbox, pending };
}

export class Outbox {
  items: Outgoing[];
  private readonly key: string;
  private readonly viewerId: string;
  private readonly sending = new WeakSet<Outgoing>();
  private changed?: (items: Outgoing[]) => void;
  private restored = false;

  constructor(
    snapshot: WorkbenchSnapshot,
    private readonly storage: () => Store = () => sessionStorage,
  ) {
    this.viewerId = snapshot.viewer.id;
    this.key = `cobo-outbox:${this.viewerId}`;
    this.items = restore(storage, this.key, snapshot);
  }

  private save(items: Outgoing[]) {
    this.items = items;
    const now = Date.now();
    const records = items
      .filter((entry) => pending(entry) && fresh(entry.createdAt, now))
      .map(({ clientRequestId, botId, text, createdAt }) => ({
        clientRequestId,
        botId,
        text,
        createdAt,
      }));
    try {
      if (records.length) this.storage().setItem(this.key, JSON.stringify(records));
      else this.storage().removeItem(this.key);
    } catch {
      // Storage is optional; a full or disabled store must not lose the in-memory queue.
    }
    this.changed?.(items);
  }

  enqueue(botId: string, text: string) {
    const item = { botId, text, createdAt: Date.now(), clientRequestId: crypto.randomUUID() };
    this.save([...this.items, item]);
    return item.clientRequestId;
  }

  retry(item: Outgoing) {
    if (!item.failure || !this.items.includes(item)) return;
    const next = { ...item, failure: undefined, before: undefined, createdAt: Date.now() };
    this.save(
      item.failure === "uncertain"
        ? this.items.map((current) => (current === item ? next : current))
        : [...this.items.filter((current) => current !== item), next],
    );
  }

  takeDraft(item: Outgoing) {
    if (item.failure !== "rejected" || !this.items.includes(item)) return;
    this.save(this.items.filter((current) => current !== item));
    return item.text;
  }

  sync(connection: Connection, changed: (items: Outgoing[]) => void) {
    const { snapshot, team, approved } = connection;
    if (snapshot.viewer.id !== this.viewerId) return;
    this.changed = changed;
    const remaining = unconfirmed(snapshot, this.items);
    let dirty = !this.restored || remaining.length !== this.items.length;
    this.restored = true;
    const allowed = !snapshot.agent || !remaining.length || approved();
    const now = Date.now();
    const queue = remaining.map((item): Outgoing => {
      if (item.accepted || item.failure || this.sending.has(item)) return item;
      if (allowed && fresh(item.createdAt, now) && team.some((bot) => bot.slug === item.botId))
        return item;
      dirty = true;
      return { ...item, failure: "rejected" };
    });
    if (dirty) this.save(queue);
    if (allowed) {
      for (const bot of team) {
        if (!snapshot.agent && (bot.status === "thinking" || bot.status === "working")) continue;
        const head = laneHead(queue, bot.slug);
        if (head && !this.sending.has(head)) void this.deliver(connection, head);
      }
    }
    return () => {
      this.changed = undefined;
    };
  }

  private async deliver(connection: Connection, item: Outgoing) {
    const { text, botId, clientRequestId } = item;
    const viewerId = this.viewerId;
    this.sending.add(item);
    try {
      const request = connection.sendMessage(
        { text, botId },
        connection.snapshot.agent ? viewerId : undefined,
        { viewerId, clientRequestId },
      );
      await connection.apply(
        request.then((ack) => {
          const receipt = ack.thread.find(
            (row) => row.role === "user" && row.clientRequestId === clientRequestId,
          );
          if (
            ack.viewer.id !== viewerId ||
            !receipt ||
            (receipt.botId ?? "cos") !== botId ||
            receipt.parts.length !== 1 ||
            receipt.parts[0].type !== "markdown" ||
            receipt.parts[0].text !== text
          )
            throw new CoboError("invalid_response");
          return ack;
        }),
      );
      if (!this.changed || !this.items.includes(item)) return;
      // An HTTP receipt releases the lane even if a newer cursor wins. Keep the bubble until rendered.
      this.save(
        this.items.map((current) => (current === item ? { ...item, accepted: true } : current)),
      );
    } catch (error) {
      if (!this.changed || !this.items.includes(item)) return;
      if (error instanceof CoboError && (error.status === 401 || error.code === "unauthorized")) {
        this.save(
          this.items.map((current) =>
            pending(current) ? { ...current, failure: "rejected" } : current,
          ),
        );
        return;
      }
      const failure = rejected(error) ? "rejected" : "uncertain";
      this.save(this.items.map((current) => (current === item ? { ...item, failure } : current)));
    } finally {
      this.sending.delete(item);
    }
  }
}
