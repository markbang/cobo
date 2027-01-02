import type { CoboClient } from "@cobo/sdk";
import { useSyncExternalStore } from "react";
import { useCobo, type useWriteKey } from "./connection";

type Keys = ReturnType<typeof useWriteKey>;
type Draft<T> = { value: T; busy: boolean; failure?: unknown; keys?: Keys };

// The memory drawer and teammate details can both edit the same entry.
class EditorSessions<T> {
  private drafts = new Map<string, Draft<T>>();
  private listeners = new Set<() => void>();

  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => this.listeners.delete(notify);
  };

  read = (): ReadonlyMap<string, Draft<T>> => this.drafts;

  private publish(id: string, draft?: Draft<T>) {
    this.drafts = new Map(this.drafts);
    if (draft) this.drafts.set(id, draft);
    else this.drafts.delete(id);
    this.listeners.forEach((notify) => notify());
  }

  edit(id: string, value: T) {
    const previous = this.drafts.get(id);
    if (!previous?.busy) this.publish(id, { value, busy: false, keys: previous?.keys });
  }

  cancel(id: string) {
    const draft = this.drafts.get(id);
    if (!draft || draft.busy) return;
    draft.keys?.clearKey();
    this.publish(id);
  }

  async submit(id: string, value: T, keys: Keys, write: (keys: Keys) => Promise<void>) {
    const previous = this.drafts.get(id);
    if (previous?.busy) return;
    const operation = previous?.keys ?? keys;
    this.publish(id, { value, busy: true, keys: operation });
    try {
      await write(operation);
      operation.clearKey();
      this.publish(id);
    } catch (failure) {
      this.publish(id, { value, busy: false, keys: operation, failure });
    }
  }
}

export function createEditors<T>() {
  const clients = new WeakMap<CoboClient, Map<string, EditorSessions<T>>>();
  return function useEditors(scope: string) {
    const { api, snapshot } = useCobo();
    const key = `${snapshot!.viewer.id}:${scope}`;
    let groups = clients.get(api);
    if (!groups) clients.set(api, (groups = new Map()));
    let sessions = groups.get(key);
    if (!sessions) groups.set(key, (sessions = new EditorSessions<T>()));
    const drafts = useSyncExternalStore(sessions.subscribe, sessions.read, sessions.read);
    return { sessions, drafts };
  };
}
