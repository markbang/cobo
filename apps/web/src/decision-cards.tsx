import type { DecisionCard } from "@cobo/protocol";
import { Button } from "@cobo/ui";
import { ArrowRight, ChevronDown } from "lucide-react";
import { useCallback, useSyncExternalStore } from "react";
import { useAction, useCobo } from "./connection";
import { briefActionLabel } from "./model";
import "./decision-cards.css";

type Card<Kind extends DecisionCard["kind"]> = Extract<DecisionCard, { kind: Kind }>;

export function Comparison({ card }: { card: Card<"comparison"> }) {
  const { t } = useCobo();
  const { interact, busy, run, error } = useAction();
  const { messageId, blockId } = card;
  return (
    <>
      <div className="plans">
        {card.options.map((option) => (
          <button
            key={option.id}
            type="button"
            disabled={busy}
            onClick={() =>
              run(() =>
                interact({
                  type: "comparison.choose",
                  messageId,
                  blockId,
                  optionId: option.id,
                }),
              )
            }
          >
            <strong className="row">
              {option.label}
              <ArrowRight size={16} aria-hidden="true" />
            </strong>
            <span>
              <span className="muted">{t("优势", "Benefit")}</span> {option.benefit}
            </span>
            <span>
              <span className="muted">{t("取舍", "Trade-off")}</span> {option.tradeoff}
            </span>
          </button>
        ))}
      </div>
      {error}
    </>
  );
}

// Keep the conversation and drawer on one draft until both editors unmount.
const drafts = new Map<string, { fields: Map<string, string>; listeners: Set<() => void> }>();

function draftFor(id: string) {
  let draft = drafts.get(id);
  if (!draft) {
    draft = { fields: new Map(), listeners: new Set() };
    drafts.set(id, draft);
  }
  return draft;
}

function useDraft(id: string) {
  const subscribe = useCallback(
    (notify: () => void) => {
      const draft = draftFor(id);
      draft.listeners.add(notify);
      return () => {
        draft.listeners.delete(notify);
        if (!draft.listeners.size) drafts.delete(id);
      };
    },
    [id],
  );
  const fields = useSyncExternalStore(
    subscribe,
    () => drafts.get(id)?.fields,
    () => undefined,
  );
  function edit(name: string, value?: string) {
    const draft = draftFor(id);
    draft.fields = new Map(draft.fields);
    if (value === undefined) draft.fields.delete(name);
    else draft.fields.set(name, value);
    draft.listeners.forEach((notify) => notify());
  }
  return { fields, edit };
}

export function EditableDecision({ card }: { card: Card<"multi" | "brief"> }) {
  const { t, locale, snapshot } = useCobo();
  const { interact, busy, run, error } = useAction();
  const { messageId, blockId } = card;
  const { fields, edit } = useDraft(`${snapshot!.viewer.id}:${card.id}`);
  const count = fields?.size ?? 0;
  const empty = card.kind === "multi" && !count;
  return (
    <form
      className="card-editor"
      aria-label={card.title}
      onSubmit={(event) => {
        event.preventDefault();
        if (empty || busy) return;
        const data = new FormData(event.currentTarget);
        run(() =>
          interact(
            card.kind === "multi"
              ? {
                  type: "multi.submit",
                  messageId,
                  blockId,
                  optionIds: data.getAll("option").map(String),
                }
              : {
                  type: "brief.confirm",
                  messageId,
                  blockId,
                  time: String(data.get("time")),
                  parameters: card.parameters.map(({ id }) => ({
                    id,
                    optionId: String(data.get(`field:${id}`)),
                  })),
                },
          ),
        );
      }}
    >
      {card.kind === "multi" ? (
        <div className="sections">
          {card.options.map(({ id, label }) => (
            <label key={id}>
              <input
                type="checkbox"
                name="option"
                value={id}
                disabled={busy}
                checked={fields?.has(id) ?? false}
                onChange={(event) => edit(id, event.target.checked ? id : undefined)}
              />
              {label}
            </label>
          ))}
        </div>
      ) : (
        <div className="brief-fields">
          <label>
            {t("时间", "Time")}
            <input
              type="time"
              name="time"
              required
              disabled={busy}
              value={fields?.get("time") ?? card.time}
              onChange={(event) => edit("time", event.target.value)}
            />
          </label>
          {card.parameters.map((field) => {
            const name = `field:${field.id}`;
            const value = fields?.get(name) ?? field.optionId;
            return (
              <label key={field.id}>
                {field.label}
                <span className="brief-select">
                  <select
                    name={name}
                    disabled={busy}
                    value={value}
                    onChange={(event) => edit(name, event.target.value)}
                  >
                    {field.options.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <span aria-hidden="true">
                    {field.options.find((option) => option.id === value)?.label}
                    <ChevronDown size={16} />
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      )}
      <div className="actions">
        <Button type="submit" tone={empty ? "soft" : "primary"} disabled={busy || empty}>
          {card.kind === "multi"
            ? t("确认选择", "Confirm selection")
            : briefActionLabel(card, locale)}
        </Button>
        {card.kind === "multi" && (
          <span className="muted">{t(`已选 ${count} 项`, `${count} selected`)}</span>
        )}
      </div>
      {error}
    </form>
  );
}
