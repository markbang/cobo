import { describe, expect, test } from "bun:test";
import {
  appendParts,
  DecisionCard,
  InteractionParser,
  InteractionIntent,
  type InteractionSpec,
  type MessagePart,
} from "./index";

const decision = {
  version: 1,
  fallback: "**选一个**",
  component: { kind: "decision", title: "下午？", options: [{ id: "yes", label: "好" }] },
} satisfies InteractionSpec;
const artifact = {
  version: 1,
  fallback: "[报告](/report)",
  component: { kind: "artifact", title: "报告", artifactId: "doc" },
} satisfies InteractionSpec;
const block = (spec: unknown) => `<interaction-json>${JSON.stringify(spec)}</interaction-json>`;
const markdown = (text: string): MessagePart => ({ type: "markdown", text });
const card = (blockId: string, spec: InteractionSpec): MessagePart => ({
  type: "interaction",
  blockId,
  spec,
});

function parse(chunks: string[]) {
  const parser = new InteractionParser("en");
  const parts: MessagePart[] = chunks.flatMap((chunk) => parser.push(chunk));
  return appendParts([], [...parts, ...parser.finish()]);
}

describe("assistant message stream", () => {
  test("visible text streams while both delimiters and all JSON stay hidden", () => {
    const parser = new InteractionParser("zh-CN");
    expect(parser.push("前缀<inte")).toEqual([markdown("前缀")]);
    for (const char of block(decision).slice(5, -1)) expect(parser.push(char)).toEqual([]);
    expect(parser.push(">尾")).toEqual([card("b1", decision), markdown("尾")]);
    expect(parser.finish()).toEqual([]);
  });

  test("all possible split points and single-character chunks give stable per-message block ids", () => {
    const text = `比较 x < y 🪴${block(decision)}${block(artifact)}继续${block(decision)}!`;
    const result = [
      markdown("比较 x < y 🪴"),
      card("b1", decision),
      card("b2", artifact),
      markdown("继续"),
      card("b3", decision),
      markdown("!"),
    ];
    for (let cut = 0; cut <= text.length; cut++) {
      expect(parse([text.slice(0, cut), text.slice(cut)])).toEqual(result);
    }
    expect(parse(text.split(""))).toEqual(result);
    expect(parse([block(artifact)])).toEqual([card("b1", artifact)]);
  });

  test("truncation never makes a card actionable and recovers a complete Markdown fallback", () => {
    const text = block(decision);
    for (let cut = 2; cut < text.length; cut++) {
      const result = parse([text.slice(0, cut)]);
      expect([
        [],
        [markdown("This card is unavailable.")],
        [markdown(decision.fallback)],
      ]).toContainEqual(result);
    }
    expect(parse([text.slice(0, text.indexOf('"kind"'))])).toEqual([markdown(decision.fallback)]);
    expect(parse([text.slice(0, -1)])).toEqual([markdown(decision.fallback)]);
    const parser = new InteractionParser("zh-CN");
    expect(parser.push("<interaction-json>{")).toEqual([]);
    expect(parser.finish()).toEqual([markdown("此卡片暂不可用。")]);
    expect(parser.finish()).toEqual([]);
  });

  test("wrong shape, unknown version, extra fields or duplicate choices only render the fallback", () => {
    for (const invalid of [
      { version: 2 },
      { component: null },
      { blockId: "spoof" },
      {
        component: {
          ...decision.component,
          options: [...decision.component.options, ...decision.component.options],
        },
      },
      { component: { ...artifact.component, path: ".agents/private" } },
      { component: { ...decision.component, sessionId: "private" } },
      { component: { ...artifact.component, artifactId: "../private" } },
    ]) {
      expect(parse([block({ ...decision, ...invalid }), block(artifact)])).toEqual([
        markdown(decision.fallback),
        card("b2", artifact),
      ]);
    }
  });

  test("invalid JSON, missing fallback or oversized body never escape as markup", () => {
    for (const raw of [
      "null",
      "garbage",
      "x".repeat(70000),
      '{"fallback":" "}',
      JSON.stringify({ ...decision, fallback: undefined }),
    ]) {
      expect(parse([`<interaction-json>${raw}</interaction-json>ok`])).toEqual([
        markdown("This card is unavailable.ok"),
      ]);
    }
  });

  test("noncanonical delimiters cannot expose the body or inject a block id", () => {
    const spaced = block(decision).replaceAll(">", " \n>");
    expect(parse(spaced.split(""))).toEqual([card("b1", decision)]);
    const attributed = block(decision).replace(">", ' id="x">');
    expect(parse(attributed.split(""))).toEqual([markdown(decision.fallback)]);
  });

  test("a quoted marker cannot prematurely end a card or expose trailing JSON", () => {
    const invalid = { ...decision, hidden: 'a \\"</interaction-json> not the end' };
    expect(parse(block(invalid).split(""))).toEqual([markdown(decision.fallback)]);
  });
});

const choices = [
  { id: "a", label: "A" },
  { id: "b", label: "B" },
];
const comparison = {
  kind: "comparison",
  title: "Compare",
  options: choices.map((item) => ({ ...item, benefit: "Pros", tradeoff: "Cons" })),
} as const;
const multi = { kind: "multi", title: "Select", options: choices } as const;
const field = { id: "format", label: "Format", options: choices, optionId: "a" };
const brief = { kind: "brief" as const, title: "Confirm", time: "23:59", parameters: [field] };

test("rich cards decode across fragments and keep only fallback when cut off or invalid", () => {
  for (const component of [comparison, multi, brief]) {
    const spec = { ...decision, component };
    const text = block(spec);
    expect(parse(text.split(""))).toEqual([card("b1", spec)]);
    for (let cut = text.indexOf('"kind"'); cut < text.length; cut++)
      expect(parse([text.slice(0, cut)])).toEqual([markdown(decision.fallback)]);
    expect(parse([block({ version: 1, component })])).toEqual([
      markdown("This card is unavailable."),
    ]);
  }
  for (const component of [
    { ...multi, kind: "unknown" },
    { ...multi, options: [choices[0], choices[0]] },
    { ...comparison, options: choices },
    { ...comparison, options: [comparison.options[0]] },
    { ...brief, time: "24:00" },
    { ...brief, parameters: [field, field] },
    { ...brief, parameters: [{ ...field, optionId: "c" }] },
    { ...brief, parameters: [{ ...field, command: "other" }] },
  ]) {
    expect(parse([block({ ...decision, component }), block(artifact)])).toEqual([
      markdown(decision.fallback),
      card("b2", artifact),
    ]);
  }
});

test("rich decisions reject incompatible or premature resolutions on snapshot readback", () => {
  const base = { id: "d", messageId: "m", blockId: "b1", status: "resolved", optionId: null };
  const confirmed = { time: "00:00", parameters: [{ id: "format", optionId: "b" }] };
  for (const card of [
    { ...base, ...comparison, optionId: "c" },
    { ...base, ...multi, optionIds: null },
    { ...base, ...multi, optionIds: ["a", "a"] },
    { ...base, ...multi, optionIds: ["c"] },
    { ...base, ...brief, options: [], confirmation: confirmed, status: "pending" },
    {
      ...base,
      ...brief,
      options: [],
      confirmation: { ...confirmed, parameters: [{ id: "other", optionId: "b" }] },
    },
  ])
    expect(DecisionCard.safeParse(card).success).toBeFalse();
});

test("each action needs both product message and block; choices cannot carry extra model instructions", () => {
  const origin = { messageId: "m", blockId: "b1" };
  const actions: InteractionIntent[] = [
    { ...origin, type: "decision.resolve", optionId: "yes" },
    { ...origin, type: "option.send", optionId: "yes" },
    { ...origin, type: "comparison.choose", optionId: "a" },
    { ...origin, type: "multi.submit", optionIds: ["a", "b"] },
    {
      ...origin,
      type: "brief.confirm",
      time: "00:00",
      parameters: [{ id: "format", optionId: "b" }],
    },
    { ...origin, type: "artifact.open", artifactId: "doc" },
  ];
  for (const action of actions) {
    expect(InteractionIntent.parse(action)).toEqual(action);
    expect(InteractionIntent.safeParse({ ...action, messageId: undefined }).success).toBe(false);
    expect(InteractionIntent.safeParse({ ...action, blockId: undefined }).success).toBe(false);
    expect(InteractionIntent.safeParse({ ...action, text: "other" }).success).toBe(false);
  }
});
