import { expect, test } from "bun:test";
import { DecisionCard } from "@cobo/protocol";
import { decisionResult } from "./decision-result";

const origin = { id: "request", messageId: "reply", blockId: "card", optionId: null };

test("confirmed parameters follow the card's order and labels, not saved order or defaults", () => {
  const card = DecisionCard.parse({
    ...origin,
    kind: "brief",
    title: "Summary",
    status: "resolved",
    options: [],
    time: "19:30",
    parameters: [
      {
        id: "frequency",
        label: "Repeat",
        optionId: "weekdays",
        options: [
          { id: "weekdays", label: "Weekdays" },
          { id: "daily", label: "Daily" },
        ],
      },
      {
        id: "length",
        label: "Length",
        optionId: "full",
        options: [
          { id: "short", label: "Highlights" },
          { id: "full", label: "Full" },
        ],
      },
    ],
    confirmation: {
      time: "06:20",
      parameters: [
        { id: "length", optionId: "short" },
        { id: "frequency", optionId: "daily" },
      ],
    },
  });
  expect(decisionResult(card, "en")).toBe("06:20 · Repeat: Daily · Length: Highlights");
});

test("a dismissed card is not a confirmation of its defaults", () => {
  const card = DecisionCard.parse({
    ...origin,
    title: "Which one?",
    status: "dismissed",
    options: [{ id: "ok", label: "Yes" }],
  });
  expect(decisionResult(card, "zh-CN")).toBe("已略过");
  expect(decisionResult(card, "en")).toBe("Dismissed");
});
