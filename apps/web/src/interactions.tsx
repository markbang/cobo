import type { DecisionCard, InteractionSpec } from "@cobo/protocol";
import { Button } from "@cobo/ui";
import { Check, CircleDashed } from "lucide-react";
import { Artifact } from "./artifact";
import { CardLinks, InlineText, Prose } from "./prose";
import { useAction, useCobo } from "./connection";
import { decisionAt } from "./model";
import { Comparison, EditableDecision } from "./decision-cards";
import { decisionResult } from "./decision-result";
import { Work } from "./work";

type Choices = Pick<DecisionCard, "messageId" | "blockId" | "options">;

function Options({ choices, decision = false }: { choices: Choices; decision?: boolean }) {
  const { interact, run, busy, error } = useAction();
  const { messageId, blockId, options } = choices;
  return (
    <>
      <div className="actions">
        {options.map((option) => (
          <Button
            key={option.id}
            tone={decision ? "choice" : "soft"}
            disabled={busy}
            onClick={() =>
              run(() =>
                interact({
                  type: decision ? "decision.resolve" : "option.send",
                  messageId,
                  blockId,
                  optionId: option.id,
                }),
              )
            }
          >
            {option.label}
          </Button>
        ))}
      </div>
      {error}
    </>
  );
}

export function Decision({ card, fallback }: { card: DecisionCard; fallback?: string }) {
  const { t, locale } = useCobo();
  if (card.status !== "pending") {
    return (
      <div className="resolved">
        <Check size={16} />
        <span>
          <InlineText text={card.title} /> · {decisionResult(card, locale)}
          <CardLinks title={card.title} fallback={fallback} />
        </span>
      </div>
    );
  }
  return (
    <section className="choice decision">
      <div className="caption">
        <CircleDashed size={15} />
        {t("待拍板", "Decision needed")}
      </div>
      <h2>
        <InlineText text={card.title} />
      </h2>
      <CardLinks title={card.title} fallback={fallback} />
      {card.kind === "comparison" ? (
        <Comparison card={card} />
      ) : card.kind === "multi" || card.kind === "brief" ? (
        <EditableDecision card={card} />
      ) : (
        <Options choices={card} decision />
      )}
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
        <h2>
          <InlineText text={component.title} />
        </h2>
        <CardLinks title={component.title} fallback={fallback} />
        <Options choices={{ ...component, messageId, blockId }} />
      </section>
    );
  } else {
    const file = snapshot!.artifacts.find((item) => item.id === component.artifactId);
    if (file) return <Artifact file={file} messageId={messageId} blockId={blockId} />;
  }
  return <Prose text={fallback} />;
}
