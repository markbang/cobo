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

type Owner = { attach: () => () => void };
const owners = new WeakMap<CoboClient, Map<string, Owner>>();

// Team stays mounted for the whole desk, even when every editor is closed.
export function editorOwner(api: CoboClient, viewer: string): Owner {
  let viewers = owners.get(api);
  if (!viewers) owners.set(api, (viewers = new Map()));
  const current = viewers.get(viewer);
  if (current) return current;
  const owner: Owner = {
    attach() {
      viewers.set(viewer, owner);
      return () => {
        viewers.delete(viewer);
      };
    },
  };
  viewers.set(viewer, owner);
  return owner;
}

export function createEditors<T>() {
  const desks = new WeakMap<Owner, Map<string, EditorSessions<T>>>();
  return function useEditors(scope: string) {
    const { api, snapshot } = useCobo();
    const owner = editorOwner(api, snapshot!.viewer.id);
    let groups = desks.get(owner);
    if (!groups) desks.set(owner, (groups = new Map()));
    let sessions = groups.get(scope);
    if (!sessions) groups.set(scope, (sessions = new EditorSessions<T>()));
    const drafts = useSyncExternalStore(sessions.subscribe, sessions.read, sessions.read);
    return { sessions, drafts };
  };
}
