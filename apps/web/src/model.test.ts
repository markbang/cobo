import type { DecisionCard, ThreadItem, WorkbenchSnapshot } from "@cobo/protocol";
import { expect, test } from "bun:test";
import { agentState, decisionAt, newer, schedule, scheduleLabel } from "./model";

const initial: WorkbenchSnapshot = {
  cursor: 5,
  viewer: {
    id: "alice",
    displayName: "Alice",
    preferences: { locale: "en", theme: "system", notifications: true },
  },
  thread: [],
  decisions: [],
  notifications: [],
  memory: [],
  loops: [],
  artifacts: [],
};

test("HTTP responses cannot rewind or replace a newer update from the stream", () => {
  const streamed = { ...initial, cursor: 9 };
  const other = { ...streamed, viewer: { ...initial.viewer, id: "bob" } };
  expect(newer(null, initial)).toBe(initial);
  expect(newer(initial, streamed)).toBe(streamed);
  expect(newer(streamed, { ...initial, cursor: 8 })).toBe(streamed);
  expect(newer(streamed, { ...initial, cursor: 9 })).toBe(streamed);
  expect(newer(initial, other)).toBe(initial);
});

test("the five assistant states track streamed progress and pending decisions", () => {
  const item: ThreadItem = {
    id: "a",
    role: "assistant",
    status: "streaming",
    parts: [],
    createdAt: 0,
  };
  expect(agentState([item], false)).toBe("thinking");
  item.parts.push({ type: "markdown", text: "Hello" });
  expect(agentState([item], false)).toBe("working");
  item.status = "complete";
  expect(agentState([item], true)).toBe("waiting");
  expect(agentState([item], false)).toBe("complete");
  item.status = "failed";
  expect(agentState([item], false)).toBe("failed");
});

test("a decision cannot be replayed on a matching block in a different message", () => {
  const card: DecisionCard = {
    id: "d",
    messageId: "first",
    blockId: "same",
    title: "Choose",
    status: "pending",
    optionId: null,
    options: [{ id: "ok", label: "OK" }],
  };
  expect(decisionAt([card], "second", "same")).toBeUndefined();
  expect(decisionAt([card], "first", "other")).toBeUndefined();
  expect(decisionAt([card], "first", "same")).toBe(card);
});

test("a weekday schedule keeps local time and displays it in either language", () => {
  const trigger = schedule("09:05", "weekdays", "Asia/Shanghai");
  expect(trigger).toEqual({ kind: "schedule", cron: "5 9 * * 1-5", timezone: "Asia/Shanghai" });
  expect(scheduleLabel(trigger, "en")).toBe("Weekdays 09:05 · Asia/Shanghai");
  expect(scheduleLabel(trigger, "zh-CN")).toBe("周一至周五 09:05 · Asia/Shanghai");
});
