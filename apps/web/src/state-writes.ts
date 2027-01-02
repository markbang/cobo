import type { Preferences, WorkbenchSnapshot } from "@cobo/protocol";
import { CoboError } from "@cobo/sdk";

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

export class ViewerWrites {
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly changes = new Map<string, Change | "failed">();
  private closed = false;

  constructor(
    readonly viewerId: string,
    private publish: (changes: Changes) => void,
  ) {}

  close() {
    this.closed = true;
    this.changes.clear();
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
    this.changes.set(target, change);
    this.publish(new Map(this.changes));
    let failed = false;
    try {
      await this.serial(target, async () => {
        if (this.changes.get(target) === change) await request();
      });
    } catch {
      failed = true;
    }
    if (this.changes.get(target) !== change) return;
    if (failed) this.changes.set(target, "failed");
    else this.changes.delete(target);
    this.publish(new Map(this.changes));
  }
}
