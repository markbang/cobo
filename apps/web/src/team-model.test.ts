import {
  applyEvent,
  CreateBot,
  type BotHandoff,
  type BotProfile,
  type WorkbenchSnapshot,
} from "@cobo/protocol";
import { expect, test } from "bun:test";
import { profileChanges, reportedFiles, statusLabel, teamMembers, timeline } from "./team-model";

const cos: BotProfile = {
  slug: "cos",
  name: "CoS",
  avatar: "cos",
  role: "Chief of Staff",
  isPrimary: true,
  instructions: "Coordinate projects",
  antiJobs: "No PRDs",
  starters: [],
  status: "done",
  pendingCount: 0,
};
const pm: BotProfile = {
  ...cos,
  slug: "pm",
  avatar: "pm",
  name: "PM",
  isPrimary: false,
  status: "thinking",
};
const job: BotHandoff = {
  id: "assignment",
  fromBotId: "cos",
  toBotId: "pm",
  goal: "Prepare a PRD",
  status: "completed",
  report: "Ready for review",
  artifactIds: ["prd"],
  createdAt: 2,
  updatedAt: 4,
};
const initial: WorkbenchSnapshot = {
  viewer: {
    id: "alice",
    displayName: "Alice",
    preferences: { locale: "en", theme: "system", notifications: true },
  },
  cursor: 3,
  bots: [cos, pm],
  handoffs: [],
  decisions: [],
  notifications: [],
  memory: [],
  loops: [],
  artifacts: [],
  thread: [
    {
      id: "ask",
      role: "user",
      status: "complete",
      parts: [{ type: "markdown", text: "Plan" }],
      createdAt: 1,
    },
    { id: "write", botId: "pm", role: "assistant", status: "streaming", parts: [], createdAt: 3 },
    {
      id: "reply",
      role: "assistant",
      status: "complete",
      parts: [{ type: "markdown", text: "Ask PM" }],
      createdAt: 5,
    },
  ],
};

test("parts-only deltas advance the right teammate without overriding a sibling's status", () => {
  expect(teamMembers(initial).map((bot) => bot.status)).toEqual(["done", "thinking"]);
  const next = applyEvent(initial, 4, {
    type: "message.delta",
    messageId: "write",
    parts: [{ type: "markdown", text: "First" }],
  });
  expect(teamMembers(next).map((bot) => statusLabel(bot, "en"))).toEqual(["Done", "Working"]);
  expect(teamMembers(next).map((bot) => statusLabel(bot, "zh-CN"))).toEqual(["已完成", "处理中"]);
  expect(statusLabel(teamMembers({ ...initial, bots: undefined, thread: [] })[0], "en")).toBe(
    "Ready",
  );
});

test("both parties see the handoff at its original position, legacy messages stay with CoS", () => {
  const snapshot = { ...initial, handoffs: [job] };
  const ids = (slug: string) => timeline(snapshot, slug).map((item) => item.id);
  expect(ids("cos")).toEqual(["ask", "assignment", "reply"]);
  expect(ids("pm")).toEqual(["assignment", "write"]);
  expect(ids("design")).toEqual([]);
});

test("a report opens the delegate's original artifact block, never a sibling's reference", () => {
  const file = { id: "prd", botId: "pm", name: "Plan.md", mime: "text/markdown" };
  const parts = [
    {
      type: "interaction",
      blockId: "file",
      spec: {
        version: 1,
        fallback: file.name,
        component: { kind: "artifact", title: "Plan", artifactId: file.id },
      },
    },
  ] as const;
  const message = { ...initial.thread[1], parts: [...parts], status: "complete" as const };
  const snapshot = {
    ...initial,
    artifacts: [file],
    thread: [{ ...message, botId: "cos", id: "copy" }, message],
  };
  expect(reportedFiles(snapshot, job)).toEqual([{ file, messageId: "write", blockId: "file" }]);
  expect(reportedFiles({ ...snapshot, thread: snapshot.thread.slice(0, 1) }, job)).toEqual([]);
});

test("editing one field does not freeze a translated persona or send an immutable handle", () => {
  const edited = CreateBot.parse({
    slug: "cos",
    name: "  CoS ",
    role: cos.role,
    avatar: "plum",
    instructions: cos.instructions,
    antiJobs: cos.antiJobs,
  });
  expect(profileChanges(cos, edited)).toEqual({ avatar: "plum" });
  expect(profileChanges(cos, cos)).toEqual({});
});
