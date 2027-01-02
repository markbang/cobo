import type { InteractionAction } from "@cobo/protocol";
import type { WriteKey } from "@cobo/sdk";
import type { useWriteKey } from "./connection";

type Keys = ReturnType<typeof useWriteKey>;
type Attempt = { action: InteractionAction; key: WriteKey };
type State = {
  fields?: ReadonlyMap<string, string>;
  pending?: Attempt;
  failure?: { cause: unknown; key?: WriteKey };
};
type Draft = { state: State; keys?: Keys; listeners: Set<() => void> };

const cards = new WeakMap<object, Map<string, Draft>>();

// Both views settle one decision. Each repeatable option has its own lifetime.
export function cardAction(
  owner: object,
  viewerId: string,
  { messageId, blockId }: Pick<InteractionAction, "messageId" | "blockId">,
  optionId?: string,
) {
  const id = JSON.stringify([viewerId, messageId, blockId, optionId]);
  const current = () => cards.get(owner)?.get(id);

  function release(draft: Draft) {
    if (draft.listeners.size || current() !== draft) return;
    if (optionId && (draft.state.pending || draft.state.failure?.key)) return;
    cards.get(owner)?.delete(id);
  }

  function publish(draft: Draft, state: State) {
    draft.state = state;
    draft.listeners.forEach((notify) => notify());
    release(draft);
  }

  function confirm(key: WriteKey) {
    const draft = current();
    if (!draft || (draft.state.pending?.key !== key && draft.state.failure?.key !== key)) return;
    draft.keys?.clearKey();
    draft.keys = undefined;
    // A settled decision is replaced by its snapshot, never re-enabled in between.
    if (optionId) publish(draft, {});
  }

  return {
    read: () => current()?.state,
    subscribe(notify: () => void) {
      let drafts = cards.get(owner);
      if (!drafts) {
        drafts = new Map();
        cards.set(owner, drafts);
      }
      const draft = drafts.get(id) ?? { state: {}, listeners: new Set<() => void>() };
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
        if (!draft.state.failure) publish(draft, { fields, failure: { cause } });
        return;
      }
      publish(draft, { fields, pending: { action, key } });
      try {
        await request;
        confirm(key);
      } catch (cause) {
        if (current()?.state.pending?.key === key)
          publish(draft, { fields, failure: { cause, key } });
      }
    },
  };
}
