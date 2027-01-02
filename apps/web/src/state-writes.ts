import type { Preferences, WorkbenchSnapshot } from "@cobo/protocol";
import { CoboError } from "@cobo/sdk";
import { newer } from "./model";

export function unauthorized(error: unknown) {
  return error instanceof CoboError && (error.status === 401 || error.code === "unauthorized");
}

export type Change =
  | { kind: "preference"; patch: Partial<Preferences> }
  | { kind: "loop"; id: string; enabled: boolean }
  | { kind: "read"; id: string; createdAt: number; readAt: number };

export type Changes = ReadonlyMap<string, Change | "failed">;

export function optimistic(confirmed: WorkbenchSnapshot, changes: Changes) {
  let snapshot = confirmed;
  for (const change of changes.values()) {
    if (change === "failed") continue;
    if (change.kind === "preference") {
      const { viewer } = snapshot;
      snapshot = {
        ...snapshot,
        viewer: { ...viewer, preferences: { ...viewer.preferences, ...change.patch } },
      };
    } else if (change.kind === "loop") {
      snapshot = {
        ...snapshot,
        loops: snapshot.loops.map((loop) =>
          loop.id === change.id ? { ...loop, enabled: change.enabled } : loop,
        ),
      };
    } else {
      snapshot = {
        ...snapshot,
        notifications: snapshot.notifications.map((item) =>
          item.id === change.id && item.createdAt === change.createdAt && item.readAt === null
            ? { ...item, readAt: change.readAt }
            : item,
        ),
      };
    }
  }
  return snapshot;
}

type Intent = { change: Change; status: "queued" | "sent" | "failed" };

function settled(change: Change, before: WorkbenchSnapshot, after: WorkbenchSnapshot) {
  if (change.kind === "read") {
    return !after.notifications.some(
      (item) =>
        item.id === change.id && item.createdAt === change.createdAt && item.readAt === null,
    );
  }
  if (change.kind === "loop") {
    const enabled = (snapshot: WorkbenchSnapshot) =>
      snapshot.loops.find((loop) => loop.id === change.id)?.enabled;
    return enabled(before) !== change.enabled && enabled(after) === change.enabled;
  }
  const fields = Object.keys(change.patch) as (keyof Preferences)[];
  return (
    fields.some((field) => before.viewer.preferences[field] !== change.patch[field]) &&
    fields.every((field) => after.viewer.preferences[field] === change.patch[field])
  );
}

export class ViewerWrites {
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly intents = new Map<string, Intent>();
  private closed = false;

  constructor(
    private confirmed: WorkbenchSnapshot,
    private publish: (changes: Changes) => void,
  ) {}

  get viewerId() {
    return this.confirmed.viewer.id;
  }

  private emit() {
    const changes = new Map<string, Change | "failed">();
    for (const [target, { change, status }] of this.intents) {
      changes.set(target, status === "failed" ? "failed" : change);
    }
    this.publish(changes);
  }

  accept(next: WorkbenchSnapshot) {
    const before = this.confirmed;
    if (this.closed || newer(before, next) === before) return before;
    this.confirmed = next;
    const size = this.intents.size;
    for (const [target, { change, status }] of this.intents) {
      if (status !== "queued" && settled(change, before, next)) this.intents.delete(target);
    }
    if (this.intents.size !== size) this.emit();
    return next;
  }

  close() {
    this.closed = true;
    this.intents.clear();
  }

  async serial<T>(target: string, request: () => Promise<T>) {
    const previous = this.tails.get(target);
    const execute = async () => {
      if (this.closed) throw new Error("Viewer changed");
      try {
        return await request();
      } catch (error) {
        if (unauthorized(error)) this.close();
        throw error;
      }
    };
    const next = previous ? previous.then(execute, execute) : execute();
    this.tails.set(target, next);
    try {
      return await next;
    } finally {
      if (this.tails.get(target) === next) this.tails.delete(target);
    }
  }

  async save(target: string, change: Change, request: () => Promise<void>) {
    if (this.closed) return;
    const intent: Intent = { change, status: "queued" };
    this.intents.set(target, intent);
    this.emit();
    try {
      await this.serial(target, async () => {
        if (this.intents.get(target) !== intent) return;
        intent.status = "sent";
        await request();
      });
    } catch {
      intent.status = "failed";
    }
    if (this.intents.get(target) !== intent) return;
    if (intent.status !== "failed") this.intents.delete(target);
    this.emit();
  }
}
