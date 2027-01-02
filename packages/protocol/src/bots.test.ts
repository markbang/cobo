import { expect, test } from "bun:test";
import {
  AvatarMedia,
  type AvatarSet,
  AvatarSlot,
  BotHandoff,
  BotId,
  BotProfile,
  CreateBot,
  InteractionIntent,
  MemoryEntry,
  SaveMemory,
  SendMessage,
  ThreadItem,
  UpdateBot,
  UpdateLoop,
} from "./index";

const profile = {
  slug: "research-2",
  name: "Research",
  role: "查证来源",
  instructions: "Find primary sources.\nCite them.",
  antiJobs: "Do not publish.",
  avatar: "mint",
} satisfies CreateBot;

test("bot slugs are canonical, bounded and safe as one route segment", () => {
  for (const id of ["cos", "pm", profile.slug, "a".repeat(32)]) expect(BotId.parse(id)).toBe(id);
  for (const id of [
    "a",
    "a".repeat(33),
    " PM ",
    "pm ",
    "0pm",
    "pm-",
    "p_m",
    "../pm",
    ".hidden",
    "pm%2Fcos",
    "constructor",
    "prototype",
    "__proto__",
    "system",
    "shared",
    "memory",
  ])
    expect(BotId.safeParse(id).success).toBeFalse();
});

test("creation and patching trim single lines but preserve instruction bodies", () => {
  const bodies = {
    instructions: `    ${profile.instructions}\n`,
    antiJobs: `\t${profile.antiJobs}  \n\n`,
  };
  expect(
    CreateBot.parse({ ...profile, ...bodies, name: " Research ", role: " 查证来源 " }),
  ).toEqual({
    ...profile,
    ...bodies,
  });
  expect(UpdateBot.parse(bodies)).toEqual(bodies);
  for (const patch of [
    { name: " " },
    { name: "a".repeat(49) },
    { role: "A\nB" },
    { role: "a".repeat(161) },
    { instructions: " \n\t" },
    { instructions: "<interaction-json>" },
    { instructions: "\ud800" },
    { instructions: "a".repeat(4001) },
    { antiJobs: "" },
    { antiJobs: "a\0b" },
    { antiJobs: "</interaction-json>" },
    { antiJobs: "a".repeat(4001) },
    { avatar: "other" },
    { isPrimary: true },
    { starters: [] },
    { userId: "u" },
    { mainSessionId: "private" },
  ]) {
    expect(CreateBot.safeParse({ ...profile, ...patch }).success).toBeFalse();
    expect(UpdateBot.safeParse({ name: "New", ...patch }).success).toBeFalse();
  }
  for (const patch of [{}, { name: undefined }, { name: "New", slug: profile.slug }])
    expect(UpdateBot.safeParse(patch).success).toBeFalse();
});

test("roster entries only include public profile and runtime fields", () => {
  const bot = { ...profile, isPrimary: false, starters: ["查证"], pendingCount: 0, status: "done" };
  for (const status of ["thinking", "working", "waiting", "done", "error"] as const)
    expect(BotProfile.parse({ ...bot, status })).toEqual({ ...bot, status });
  for (const invalid of [
    { starters: Array(5).fill("hi") },
    { pendingCount: -1 },
    { pendingCount: 0.5 },
    { status: "offline" },
    { memorySessionId: "private" },
  ])
    expect(BotProfile.safeParse({ ...bot, ...invalid }).success).toBeFalse();
});

test("only roster entries can carry sparse avatar references, never paths or media data", () => {
  const still = { id: crypto.randomUUID(), mime: "image/png" } satisfies AvatarMedia;
  const appearance = {
    still,
    working: { id: crypto.randomUUID(), mime: "video/webm" },
  } satisfies AvatarSet;
  const bot: BotProfile = {
    ...profile,
    isPrimary: false,
    starters: [],
    pendingCount: 0,
    status: "done",
  };
  expect(BotProfile.parse({ ...bot, appearance })).toEqual({ ...bot, appearance });
  expect(CreateBot.safeParse({ ...profile, appearance }).success).toBeFalse();
  expect(UpdateBot.safeParse({ appearance }).success).toBeFalse();
  expect(AvatarSlot.options).toEqual(["still", "idle", "thinking", "working", "waiting", "error"]);
  for (const mime of [
    "image/png",
    "image/apng",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "video/webm",
    "video/mp4",
  ] as const)
    expect(AvatarMedia.parse({ ...still, mime }).mime).toBe(mime);
  for (const invalid of [
    { done: still },
    { ["__proto__"]: still },
    { idle: null },
    { idle: { ...still, path: "file.png" } },
    { idle: { ...still, data: "bytes" } },
    { idle: { ...still, id: "//remote/image" } },
    { idle: { ...still, mime: "image/svg+xml" } },
  ])
    expect(BotProfile.safeParse({ ...bot, appearance: invalid }).success).toBeFalse();
});

test("handoffs carry bounded public summaries and distinct product references only", () => {
  const handoff = {
    id: "h",
    fromBotId: "cos",
    toBotId: "pm",
    goal: "规划产品",
    status: "running",
    report: null,
    artifactIds: [],
    createdAt: 1,
    updatedAt: 1,
  } satisfies BotHandoff;
  expect(BotHandoff.parse(handoff)).toEqual(handoff);
  const completed = {
    ...handoff,
    status: "completed",
    goal: "    规划产品\n\t包括示例\n",
    report: "    if ready:\n        run()  \n\n",
  } satisfies BotHandoff;
  expect(BotHandoff.parse(completed)).toEqual(completed);
  for (const invalid of [
    { toBotId: "cos" },
    { fromBotId: "pm/" },
    { goal: " " },
    { goal: "\ud800" },
    { goal: "<interaction-json>" },
    { goal: "a".repeat(501) },
    { report: "\t\n" },
    { report: "a\0b" },
    { report: "a".repeat(2001) },
    { report: "<interaction-json>" },
    { artifactIds: ["../doc"] },
    { artifactIds: ["doc", "doc"] },
    { artifactIds: Array.from({ length: 13 }, (_, i) => `a${i}`) },
    { status: "pending" },
    { updatedAt: -1 },
    { context: "private" },
    { deliveryKey: "private" },
    { sourceTurnId: "private" },
    { depth: 1 },
  ])
    expect(BotHandoff.safeParse({ ...handoff, ...invalid }).success).toBeFalse();
});

test("only user thread items may carry a request receipt, never the submitted body", () => {
  const item: ThreadItem = { id: "m", createdAt: 1, role: "user", status: "complete", parts: [] };
  const receipt = { ...item, clientRequestId: "abc_1-2" };
  expect(ThreadItem.parse(item)).toEqual(item);
  expect(ThreadItem.parse(receipt)).toEqual(receipt);
  expect(ThreadItem.safeParse({ ...receipt, role: "assistant" }).success).toBeFalse();
  for (const clientRequestId of [null, "", "a/b", "a".repeat(129)])
    expect(ThreadItem.safeParse({ ...item, clientRequestId }).success).toBeFalse();
  expect(SendMessage.safeParse({ text: "hi", clientRequestId: "abc" }).success).toBeFalse();
});

test("message and memory text retain whitespace and reject malformed or blank bodies", () => {
  const text = "    if ready:\r\n\tprint('好')  \n\n";
  const entry = { id: "note", updatedAt: 1 };
  for (const [schema, fields, limit] of [
    [SendMessage, {}, 32000],
    [SaveMemory, {}, 8192],
    [MemoryEntry, entry, 8192],
  ] as const) {
    expect(schema.parse({ ...fields, text }).text).toBe(text);
    const full = "x".repeat(limit);
    expect(schema.parse({ ...fields, text: full }).text).toBe(full);
    for (const invalid of [
      "",
      " \n\t　",
      `${full}\n`,
      "a\0b",
      "\ud800",
      "<interaction-json>",
      "</INTERACTION-JSON>",
      "<interaction-json/>",
    ])
      expect(schema.safeParse({ ...fields, text: invalid }).success).toBeFalse();
  }
});

test("memory bodies and actions bound to existing IDs cannot override ownership", () => {
  const origin = { messageId: "m", blockId: "b1", botId: "pm" };
  for (const action of [
    { type: "decision.resolve", ...origin, optionId: "yes" },
    { type: "artifact.open", ...origin, artifactId: "doc" },
  ])
    expect(InteractionIntent.safeParse(action).success).toBeFalse();
  expect(UpdateLoop.safeParse({ enabled: true, botId: "pm" }).success).toBeFalse();
  expect(SaveMemory.safeParse({ text: "hi", botId: "pm" }).success).toBeFalse();
});
