import type { DecisionCard, InteractionAction } from "@cobo/protocol";
import { CoboError } from "@cobo/sdk";
import { Button } from "@cobo/ui";
import { ArrowRight, ChevronDown, LoaderCircle } from "lucide-react";
import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { cardAction } from "./card-action";
import { actionError, useCobo, useWriteKey } from "./connection";
import { briefActionLabel, decisionAt } from "./model";
import "./decision-cards.css";

type Card<Kind extends DecisionCard["kind"]> = Extract<DecisionCard, { kind: Kind }>;

type Origin = Pick<DecisionCard, "messageId" | "blockId">;
type Control = ReturnType<typeof useCardAction>;

export function useCardAction(origin: Origin, optionId?: string) {
  const { messageId, blockId } = origin;
  const { api, apply, interact, snapshot, t } = useCobo();
  const { viewer, thread, agent } = snapshot!;
  const keys = useWriteKey();
  const store = useMemo(
    () => cardAction(api, viewer.id, { messageId, blockId }, optionId),
    [api, viewer.id, messageId, blockId, optionId],
  );
  useLayoutEffect(() => store.track(origin), [store, origin]);
  const state = useSyncExternalStore(store.subscribe, store.read, () => undefined);
  const pending = state?.pending?.action;
  const failure = state?.failure;
  const receipt = optionId ? (state?.pending?.key ?? failure?.key) : undefined;
  useLayoutEffect(() => {
    if (
      receipt &&
      thread.some(
        (item) => item.role === "user" && item.clientRequestId === receipt.clientRequestId,
      )
    )
      store.confirm(receipt);
  }, [store, receipt, thread]);
  return {
    fields: state?.fields,
    edit: store.edit,
    busy: !!pending,
    selected: pending && "optionId" in pending ? pending.optionId : undefined,
    error: failure && actionError(failure.cause, t, agent),
    submit(action: InteractionAction) {
      void store.submit(action, keys, (key) => {
        const request = interact(action, key);
        if (action.type === "option.send") return apply(request, { action, key });
        return apply(
          request.then((next) => {
            const card = decisionAt(next.decisions, messageId, blockId);
            if (!card || card.status === "pending" || next.cursor <= snapshot!.cursor)
              throw new CoboError("invalid_response");
            return next;
          }),
          { action, key },
        );
      });
    },
  };
}

export function Comparison({ card, control }: { card: Card<"comparison">; control: Control }) {
  const { t } = useCobo();
  const { busy, selected, submit } = control;
  const { messageId, blockId } = card;
  return (
    <div className="plans">
      {card.options.map((option) => (
        <button
          key={option.id}
          type="button"
          disabled={busy}
          aria-busy={selected === option.id}
          aria-pressed={selected === option.id}
          onClick={() =>
            submit({
              type: "comparison.choose",
              messageId,
              blockId,
              optionId: option.id,
            })
          }
        >
          <strong className="row">
            {option.label}
            {selected === option.id ? (
              <LoaderCircle className="spin" size={16} aria-hidden="true" />
            ) : (
              <ArrowRight size={16} aria-hidden="true" />
            )}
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
  );
}

export function EditableDecision({
  card,
  control,
}: {
  card: Card<"multi" | "brief">;
  control: Control;
}) {
  const { t, locale } = useCobo();
  const { busy, fields, edit, submit } = control;
  const { messageId, blockId } = card;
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
        submit(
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
        <Button
          type="submit"
          tone={empty ? "soft" : "primary"}
          disabled={busy || empty}
          aria-busy={busy}
          focusableWhenDisabled={busy}
        >
          {card.kind === "multi"
            ? t("确认选择", "Confirm selection")
            : briefActionLabel(card, locale)}
        </Button>
        {card.kind === "multi" && (
          <span className="muted">{t(`已选 ${count} 项`, `${count} selected`)}</span>
        )}
      </div>
    </form>
  );
}
