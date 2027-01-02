import type { DecisionCard, InteractionSpec } from "@cobo/protocol";
import { Button } from "@cobo/ui";
import { CalendarClock, Check, CircleHelp, ListChecks, ListFilter, Scale } from "lucide-react";
import { Artifact } from "./artifact";
import { CardLinks, InlineText, Prose } from "./prose";
import { useCobo } from "./connection";
import { decisionAt } from "./model";
import { Comparison, EditableDecision, useCardAction } from "./decision-cards";
import { decisionResult } from "./decision-result";
import { Work } from "./work";

type DecisionProps = { card: DecisionCard; fallback?: string };

function ChoiceHeading({
  title,
  kind,
  busy,
}: {
  title: string;
  kind: DecisionCard["kind"] | "options";
  busy?: boolean;
}) {
  const { t } = useCobo();
  const Icon = {
    decision: CircleHelp,
    options: ListFilter,
    comparison: Scale,
    multi: ListChecks,
    brief: CalendarClock,
  }[kind ?? "decision"];
  return (
    <div className="caption">
      <Icon size={20} aria-hidden="true" />
      <div>
        <h2>
          <InlineText text={title} />
        </h2>
        {kind !== "options" && (
          <p className="muted">
            {busy ? t("提交中…", "Submitting…") : t("待拍板", "Decision needed")}
          </p>
        )}
      </div>
    </div>
  );
}

function Option({
  messageId,
  blockId,
  option,
}: Pick<DecisionCard, "messageId" | "blockId"> & { option: { id: string; label: string } }) {
  const { busy, submit, error } = useCardAction({ messageId, blockId }, option.id);
  return (
    <>
      <Button
        tone="choice"
        disabled={busy}
        focusableWhenDisabled
        aria-pressed={busy}
        aria-busy={busy}
        onClick={() => submit({ type: "option.send", messageId, blockId, optionId: option.id })}
      >
        {option.label}
      </Button>
      {error && (
        <p role="alert">
          {option.label} · {error}
        </p>
      )}
    </>
  );
}

export function Decision({ card, fallback }: DecisionProps) {
  const { locale } = useCobo();
  if (card.status !== "pending") {
    return (
      <div className="resolved">
        <Check size={16} aria-hidden="true" />
        <span>
          <InlineText text={card.title} /> · {decisionResult(card, locale)}
          <CardLinks title={card.title} fallback={fallback} />
        </span>
      </div>
    );
  }
  return <PendingDecision card={card} fallback={fallback} />;
}

function PendingDecision({ card, fallback }: DecisionProps) {
  const control = useCardAction(card);
  const { busy, selected, submit, error } = control;
  const { messageId, blockId } = card;
  return (
    <section className="choice decision" aria-busy={busy}>
      <ChoiceHeading title={card.title} kind={card.kind} busy={busy} />
      <CardLinks title={card.title} fallback={fallback} />
      {card.kind === "comparison" ? (
        <Comparison card={card} control={control} />
      ) : card.kind === "multi" || card.kind === "brief" ? (
        <EditableDecision card={card} control={control} />
      ) : (
        <div className="actions">
          {card.options.map((option) => (
            <Button
              key={option.id}
              tone="choice"
              disabled={busy}
              focusableWhenDisabled={selected === option.id}
              aria-busy={selected === option.id}
              aria-pressed={selected === option.id}
              onClick={() =>
                submit({ type: "decision.resolve", messageId, blockId, optionId: option.id })
              }
            >
              {option.label}
            </Button>
          ))}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

export function Interaction({
  spec,
  messageId,
  blockId,
}: {
  spec: InteractionSpec;
  messageId: string;
  blockId: string;
}) {
  const { snapshot } = useCobo();
  const { component, fallback } = spec;
  if (component.kind === "work") return <Work card={component} />;
  if (component.kind !== "options" && component.kind !== "artifact") {
    const card = decisionAt(snapshot!.decisions, messageId, blockId);
    if (card && (card.kind ?? "decision") === component.kind)
      return <Decision card={card} fallback={fallback} />;
  } else if (component.kind === "options") {
    return (
      <section className="choice">
        <ChoiceHeading title={component.title} kind="options" />
        <CardLinks title={component.title} fallback={fallback} />
        <div className="actions">
          {component.options.map((option) => (
            <Option key={option.id} messageId={messageId} blockId={blockId} option={option} />
          ))}
        </div>
      </section>
    );
  } else {
    const file = snapshot!.artifacts.find((item) => item.id === component.artifactId);
    if (file) return <Artifact file={file} messageId={messageId} blockId={blockId} />;
  }
  return <Prose text={fallback} />;
}
