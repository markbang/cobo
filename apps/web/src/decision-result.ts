import type { DecisionCard } from "@cobo/protocol";
import { translator, type Locale } from "./model";

export function decisionResult(card: DecisionCard, locale: Locale) {
  const t = translator(locale);
  if (card.status === "dismissed") return t("已略过", "Dismissed");
  if (card.kind === "brief" && card.confirmation) {
    const { time, parameters } = card.confirmation;
    return [
      time,
      ...card.parameters.map((field) => {
        const value = parameters.find((item) => item.id === field.id);
        const option = field.options.find((item) => item.id === value?.optionId);
        return `${field.label}${t("：", ": ")}${option!.label}`;
      }),
    ].join(" · ");
  }
  if (card.kind === "multi") {
    return card.options
      .filter((item) => card.optionIds?.includes(item.id))
      .map((item) => item.label)
      .join(t("、", ", "));
  }
  return card.options.find((item) => item.id === card.optionId)?.label;
}
