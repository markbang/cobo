import {
  applyEvent,
  CreateBot,
  type BotHandoff,
  type BotProfile,
  type WorkbenchSnapshot,
} from "@cobo/protocol";
import { expect, test } from "bun:test";
import {
  isResetBlocked,
  profileChanges,
  reportedFiles,
  statusAvatar,
  statusLabel,
  teamMembers,
  timeline,
} from "./team-model";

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

test("avatars follow the owning teammate's live status without borrowing another slot", () => {
  const appearance = {
    still: { id: "portrait", mime: "image/png" },
    idle: { id: "idle", mime: "image/gif" },
    thinking: { id: "thinking", mime: "image/webp" },
    working: { id: "working", mime: "video/webm" },
  } as const;
  const snapshot = { ...initial, bots: [cos, { ...pm, appearance }] };
  const [primary, teammate] = teamMembers(snapshot);
  expect(primary.appearance).toBeUndefined();
  expect(teammate.appearance?.still).toEqual(appearance.still);
  expect(statusAvatar(teammate, 40)).toEqual(appearance.thinking);
  const updated = applyEvent(snapshot, 4, {
    type: "message.delta",
    messageId: "write",
    parts: [{ type: "markdown", text: "Draft" }],
  });
  const working = teamMembers(updated)[1];
  expect(statusAvatar(working, 40)).toEqual(appearance.working);
  for (const size of [24, 32]) expect(statusAvatar(working, size)).toBeUndefined();
  expect(statusAvatar({ status: "done", appearance }, 56)).toEqual(appearance.idle);
  for (const status of ["waiting", "error"] as const) {
    expect(statusAvatar({ status, appearance }, 84)).toBeUndefined();
    const image = { id: status, mime: "image/apng" } as const;
    expect(statusAvatar({ status, appearance: { ...appearance, [status]: image } }, 84)).toEqual(
      image,
    );
  }
});

test("agent requests stay busy across complete deliveries, isolated by teammate", () => {
  const request = {
    ...initial.thread[0],
    id: "current",
    createdAt: 6,
    status: "streaming" as const,
  };
  const delivery = { ...initial.thread[2], id: "first", createdAt: 7 };
  const other = { ...delivery, id: "other", botId: "pm" };
  const snapshot: WorkbenchSnapshot = {
    ...initial,
    agent: true,
    bots: [cos, { ...pm, status: "done" }],
  };
  const thread = [initial.thread[2], request, other];
  const statuses = (items: WorkbenchSnapshot["thread"]) =>
    teamMembers({ ...snapshot, thread: items }).map((bot) => bot.status);

  expect(statuses(thread)).toEqual(["thinking", "done"]);
  const delegating: WorkbenchSnapshot = {
    ...snapshot,
    thread,
    bots: [cos, pm].map((bot) => ({ ...bot, status: "working" })),
    handoffs: [{ ...job, status: "running", report: null, artifactIds: [] }],
  };
  expect(teamMembers(delegating).map((bot) => bot.status)).toEqual(["working", "working"]);
  expect(statuses([...thread, delivery])).toEqual(["working", "done"]);
  expect(statuses([{ ...request, status: "complete" }, delivery])).toEqual(["done", "done"]);
  expect(timeline({ ...snapshot, thread: [...thread, delivery] }, "cos")).toEqual([
    initial.thread[2],
    request,
    delivery,
  ]);
});

test("pending handoffs and working status do not block reset, but own streaming requests do", () => {
  const snapshot: WorkbenchSnapshot = {
    ...initial,
    agent: true,
    bots: [cos, pm].map((bot) => ({ ...bot, status: "working" })),
    handoffs: [{ ...job, status: "running", report: null, artifactIds: [] }],
  };
  expect(isResetBlocked(snapshot, "cos")).toBe(false);
  expect(isResetBlocked(snapshot, "pm")).toBe(false);
  const request = { ...initial.thread[0], status: "streaming" as const };
  const active = { ...snapshot, thread: [request, initial.thread[2]] };
  expect(isResetBlocked(active, "cos")).toBe(true);
  expect(isResetBlocked(active, "pm")).toBe(false);
  expect(isResetBlocked({ ...snapshot, thread: [{ ...request, botId: "pm" }] }, "pm")).toBe(true);
});

test("a report being delivered or an active loop blocks reset only for its owner", () => {
  const snapshot: WorkbenchSnapshot = { ...initial, agent: true, handoffs: [job] };
  const delivery = { ...snapshot, resetBlocked: ["cos"] };
  expect(isResetBlocked(delivery, "cos")).toBe(true);
  expect(isResetBlocked(delivery, "pm")).toBe(false);
  const loop = { ...snapshot, resetBlocked: ["pm"] };
  expect(isResetBlocked(loop, "cos")).toBe(false);
  expect(isResetBlocked(loop, "pm")).toBe(true);
  expect(isResetBlocked(snapshot, "pm")).toBe(false);
});

test("without a roster, silent agent turns settle without an assistant placeholder", () => {
  const request = initial.thread[0];
  const status = (thread: WorkbenchSnapshot["thread"]) =>
    teamMembers({ ...initial, agent: true, bots: undefined, thread })[0].status;
  const active = { ...request, status: "streaming" as const };
  expect(status([active])).toBe("thinking");
  expect(status([active, initial.thread[2]])).toBe("working");
  expect(status([request])).toBe("done");
  expect(status([{ ...request, status: "failed" }])).toBe("error");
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
