import type { BotProfile, ThreadItem, WorkbenchSnapshot } from "@cobo/protocol";
import { expect, test } from "bun:test";
import { conversationRows, timeLabel } from "./conversation-model";

const cos: BotProfile = {
  slug: "cos",
  name: "CoS",
  avatar: "cos",
  isPrimary: true,
  role: "Advisor",
  instructions: "Advise",
  antiJobs: "Never publish",
  status: "done",
  pendingCount: 0,
  starters: [],
};
const snapshot: WorkbenchSnapshot = {
  cursor: 1,
  viewer: {
    id: "user",
    displayName: "Alex",
    preferences: { locale: "en", theme: "dark", notifications: true },
  },
  bots: [cos, { ...cos, slug: "pm", name: "PM", isPrimary: false }],
  thread: [],
  decisions: [],
  notifications: [],
  memory: [],
  loops: [],
  artifacts: [],
};

function reply(id: string, createdAt: number): ThreadItem {
  return {
    id,
    createdAt,
    role: "assistant",
    status: "complete",
    parts: [{ type: "markdown", text: id }],
  };
}

test("consecutive deliveries keep their parts and group until a five-minute gap or local midnight", () => {
  const start = new Date(2026, 11, 31, 23, 50).getTime();
  const thread = [
    reply("first", start),
    { ...reply("second", start + 299_999), botId: "cos" },
    reply("third", start + 599_999),
    reply("fourth", start + 600_000),
  ];
  const rows = conversationRows({ ...snapshot, thread }, "cos");
  expect(rows.map(({ item }) => item)).toEqual(thread);
  expect(rows.map(({ continued }) => continued)).toEqual([false, true, false, false]);
  expect(rows.map(({ time }) => time?.getTime())).toEqual([
    start,
    undefined,
    start + 599_999,
    start + 600_000,
  ]);
});

test("author changes and handoffs break groups but not the clock; other members stay out", () => {
  const rows = conversationRows(
    {
      ...snapshot,
      thread: [
        { ...reply("ask", 1), role: "user" },
        reply("before", 2),
        { ...reply("private", 3), botId: "pm" },
        reply("after", 5),
      ],
      handoffs: [
        {
          id: "job",
          createdAt: 4,
          updatedAt: 4,
          fromBotId: "cos",
          toBotId: "pm",
          goal: "Plan",
          status: "running",
          report: null,
          artifactIds: [],
        },
      ],
    },
    "cos",
  );
  expect(rows.map(({ item }) => item.id)).toEqual(["ask", "before", "job", "after"]);
  expect(rows.filter(({ time }) => time)).toHaveLength(1);
  expect(rows.some(({ continued }) => continued)).toBeFalse();
});

test("hidden agent placeholders never own a timestamp; thinking and failures remain visible", () => {
  const data: WorkbenchSnapshot = {
    ...snapshot,
    thread: [
      { ...reply("pending", 1), status: "streaming", parts: [] },
      { ...reply("error", 2), status: "failed", parts: [] },
    ],
  };
  expect(conversationRows(data, "cos").map(({ item }) => item.id)).toEqual(["pending", "error"]);
  const rows = conversationRows({ ...data, agent: true }, "cos");
  expect(rows).toEqual([{ item: data.thread[1], time: new Date(2), continued: false }]);
});

test("today uses a short clock, history includes the local date and previous years", () => {
  const today = new Date(2027, 0, 2, 8, 57);
  expect(timeLabel(today, "en", today)).toBe("08:57");
  expect(timeLabel(new Date(2027, 0, 1, 14, 31), "zh-CN", today)).toBe("1月1日 14:31");
  expect(timeLabel(new Date(2026, 11, 31, 23, 40), "en", today)).toContain("2026");
});
