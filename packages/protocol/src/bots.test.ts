import { expect, test } from "bun:test";
import {
  BotHandoff,
  BotId,
  BotProfile,
  CreateBot,
  InteractionIntent,
  SaveMemory,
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

test("creation and patching trim the same editable fields and reject server-managed fields", () => {
  expect(CreateBot.parse({ ...profile, name: " Research ", role: " 查证来源 " })).toEqual(profile);
  expect(UpdateBot.parse({ instructions: ` ${profile.instructions} ` })).toEqual({
    instructions: profile.instructions,
  });
  for (const patch of [
    { name: " " },
    { name: "a".repeat(49) },
    { role: "A\nB" },
    { role: "a".repeat(161) },
    { instructions: " " },
    { instructions: "a".repeat(4001) },
    { antiJobs: "" },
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
  for (const invalid of [
    { toBotId: "cos" },
    { fromBotId: "pm/" },
    { goal: " " },
    { goal: "a".repeat(501) },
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
