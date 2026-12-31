import type { LoopSpec } from "@cobo/protocol";
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LatestRun } from "./loop-run";

const loop: LoopSpec = {
  id: "monitor",
  title: "Inbox",
  trigger: { kind: "webhook" },
  enabled: true,
  lastTriggeredAt: 1735689600000,
};

test("receipt and submission never imply completion", () => {
  for (const [status, zh, en] of [
    ["received", "已接收", "Received"],
    ["submitted", "已提交", "Submitted"],
    ["failed", "运行失败", "Failed"],
    ["completed", "已完成", "Completed"],
  ] as const) {
    const current = { ...loop, lastRun: { status, summary: null } };
    const chinese = renderToStaticMarkup(<LatestRun loop={current} locale="zh-CN" />);
    const english = renderToStaticMarkup(<LatestRun loop={current} locale="en" />);
    expect(chinese).toContain(zh);
    expect(english).toContain(en);
    expect(english.includes("Completed")).toBe(status === "completed");
  }
});

test("legacy triggers show a timestamp without assuming success", () => {
  const legacy = renderToStaticMarkup(<LatestRun loop={loop} locale="en" />);
  expect(legacy).toContain("2025-01-01T00:00:00.000Z");
  expect(legacy).toContain("Triggered");
  expect(legacy).not.toContain("Completed");
});
