import type { DecisionCard, InteractionSpec } from "@cobo/protocol";
import { Button } from "@cobo/ui";
import { Check, CircleDashed, Download, FileText } from "lucide-react";
import { Prose } from "./prose";
import { useAction, useCobo } from "./connection";
import { decisionAt } from "./model";
import { Comparison, EditableDecision } from "./decision-cards";
import { decisionResult } from "./decision-result";

type Choices = Pick<DecisionCard, "messageId" | "blockId" | "options">;

function Options({ choices, decision = false }: { choices: Choices; decision?: boolean }) {
  const { api, run, busy, error } = useAction();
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
                api.interact({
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

export function Decision({ card }: { card: DecisionCard }) {
  const { t, locale } = useCobo();
  if (card.status !== "pending") {
    return (
      <div className="resolved">
        <Check size={16} />
        {card.title} · {decisionResult(card, locale)}
      </div>
    );
  }
  return (
    <section className="choice decision">
      <div className="caption">
        <CircleDashed size={15} />
        {t("待拍板", "Decision needed")}
      </div>
      <h2>{card.title}</h2>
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
  const { snapshot, api } = useCobo();
  const { component, fallback } = spec;
  if (component.kind !== "options" && component.kind !== "artifact") {
    const card = decisionAt(snapshot!.decisions, messageId, blockId);
    if (card && (card.kind ?? "decision") === component.kind) return <Decision card={card} />;
  } else if (component.kind === "options") {
    return (
      <section className="choice">
        <h2>{component.title}</h2>
        <Options choices={{ ...component, messageId, blockId }} />
      </section>
    );
  } else if (
    component.kind === "artifact" &&
    snapshot!.artifacts.some((item) => item.id === component.artifactId)
  ) {
    return (
      <a
        className="file"
        download
        href={api.artifactUrl({
          type: "artifact.open",
          messageId,
          blockId,
          artifactId: component.artifactId,
        })}
      >
        <FileText size={19} />
        {component.title}
        <Download size={16} />
      </a>
    );
  }
  return <Prose text={fallback} />;
}
