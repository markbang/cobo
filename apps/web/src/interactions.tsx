import type { DecisionCard, InteractionSpec } from "@cobo/protocol";
import { Button } from "@cobo/ui";
import { Check, CircleDashed, Download, FileText } from "lucide-react";
import { Prose } from "./prose";
import { useAction, useCobo } from "./connection";
import { decisionAt } from "./model";

type Choices = Pick<DecisionCard, "messageId" | "blockId" | "title" | "options">;

function Options({ choices, decision }: { choices: Choices; decision?: DecisionCard }) {
  const { api, run, busy, error } = useAction();
  const { t } = useCobo();
  const { messageId, blockId, title, options } = choices;
  if (decision && decision.status !== "pending") {
    return (
      <div className="resolved">
        <Check size={16} />
        {title} ·{" "}
        {options.find((item) => item.id === decision.optionId)?.label ?? t("已略过", "Dismissed")}
      </div>
    );
  }
  return (
    <section className={decision ? "choice decision" : "choice"}>
      {decision && (
        <div className="caption">
          <CircleDashed size={15} />
          {t("待拍板", "Decision needed")}
        </div>
      )}
      <h2>{title}</h2>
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
    </section>
  );
}

export function Decision({ card }: { card: DecisionCard }) {
  return <Options choices={card} decision={card} />;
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
  if (component.kind === "decision") {
    const card = decisionAt(snapshot!.decisions, messageId, blockId);
    if (card) return <Decision card={card} />;
  } else if (component.kind === "options") {
    return <Options choices={{ ...component, messageId, blockId }} />;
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
