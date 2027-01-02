import type { InteractionAction } from "@cobo/protocol";
import type { WriteKey } from "@cobo/sdk";
import type { useWriteKey } from "./connection";

type Keys = ReturnType<typeof useWriteKey>;
export type Attempt = { action: InteractionAction; key: WriteKey };
type State = {
  fields?: ReadonlyMap<string, string>;
  pending?: Attempt;
  failure?: { cause: unknown; key?: WriteKey };
};
type Draft = { state: State; keys?: Keys; listeners: Set<() => void> };

type Origin = Pick<InteractionAction, "messageId" | "blockId">;
const cards = new WeakMap<object, Map<string, Draft>>();
// A detached editor lives only as long as its pending card in the viewer's snapshot.
const detached = new WeakMap<Origin, { owner: object; id: string; draft: Draft }>();

// Both views settle one decision. Each repeatable option has its own lifetime.
export function cardAction(owner: object, viewerId: string, origin: Origin, optionId?: string) {
  const id = JSON.stringify([viewerId, origin.messageId, origin.blockId, optionId]);
  let anchor = origin;
  const current = () => cards.get(owner)?.get(id);

  function release(draft: Draft) {
    if (draft.listeners.size || current() !== draft) return;
    if (optionId && (draft.state.pending || draft.state.failure?.key)) return;
    if (!optionId && draft.keys) detached.set(anchor, { owner, id, draft });
    cards.get(owner)?.delete(id);
  }

  function publish(draft: Draft, state: State) {
    draft.state = state;
    draft.listeners.forEach((notify) => notify());
    release(draft);
  }

  function confirm(key: WriteKey, draft = current()) {
    if (!draft || (draft.state.pending?.key !== key && draft.state.failure?.key !== key)) return;
    draft.keys?.clearKey();
    draft.keys = undefined;
    // A settled decision is replaced by its snapshot, never re-enabled in between.
    if (optionId) publish(draft, {});
  }

  return {
    read: () => current()?.state,
    track(card: Origin) {
      anchor = card;
    },
    subscribe(notify: () => void) {
      let drafts = cards.get(owner);
      if (!drafts) {
        drafts = new Map();
        cards.set(owner, drafts);
      }
      let draft = drafts.get(id);
      const saved = detached.get(anchor);
      if (saved?.owner === owner && saved.id === id) {
        detached.delete(anchor);
        if (saved.draft.keys) draft ??= saved.draft;
      }
      draft ??= { state: {}, listeners: new Set() };
      drafts.set(id, draft);
      draft.listeners.add(notify);
      return () => {
        draft.listeners.delete(notify);
        release(draft);
      };
    },
    edit(name: string, value?: string) {
      const draft = current();
      if (!draft || draft.state.pending) return;
      const fields = new Map(draft.state.fields);
      if (value === undefined) fields.delete(name);
      else fields.set(name, value);
      publish(draft, { fields });
    },
    confirm,
    async submit(action: InteractionAction, keys: Keys, send: (key: WriteKey) => Promise<void>) {
      const draft = current();
      if (!draft || draft.state.pending) return;
      const { fields } = draft.state;
      let key: WriteKey;
      let request: Promise<void>;
      try {
        draft.keys ??= keys;
        key = draft.keys.keyFor(action);
        request = send(key);
      } catch (cause) {
        publish(draft, { fields, failure: { cause, key: draft.state.failure?.key } });
        return;
      }
      const pending = { action, key };
      publish(draft, { fields, pending });
      try {
        await request;
        confirm(key, draft);
      } catch (cause) {
        if (draft.state.pending === pending) publish(draft, { fields, failure: { cause, key } });
      }
    },
  };
}
