import { expect, test } from "bun:test";
import { InteractionSpec } from "@cobo/protocol";
import { productSpec } from "./demo-spec";
import { defaultPersona } from "./personas";

for (const locale of ["zh-CN", "en"] as const) {
  const zh = locale === "zh-CN";
  const goal = zh
    ? "产品规划：为团队做一个轻量反馈箱，拆里程碑并写验收标准"
    : "Plan a product roadmap for a team feedback inbox with milestones and acceptance criteria";
  const other = zh ? "为会议室预约工具写 PRD" : "Plan a room booking app";

  test(`${locale} delegated and direct starters deliver one consistent inbox plan`, () => {
    const spec = productSpec(goal, locale);
    const starters = [
      defaultPersona("cos", locale).starters[2],
      ...defaultPersona("pm", locale).starters.slice(0, 2),
    ];
    for (const starter of starters) expect(productSpec(starter, locale)).toEqual(spec);
    const [prd, csv, html] = spec.files;
    expect(spec.files.map((file) => file.name)).toEqual(
      zh
        ? ["反馈箱产品规格.md", "验收清单.csv", "里程碑.html"]
        : ["Feedback inbox PRD.md", "Acceptance checklist.csv", "Milestones.html"],
    );
    expect(spec.files.map((file) => file.mime)).toEqual(["text/markdown", "text/csv", "text/html"]);
    expect(prd.content).toContain(
      zh ? "待认领 → 处理中 → 已结案" : "Unclaimed → In progress → Closed",
    );
    expect(prd.content).toContain(spec.decision.fallback);
    expect(csv.content).toStartWith(
      zh ? '\uFEFF"编号","前提","操作","预期结果"\r\n' : '\uFEFF"ID","Given","When","Then"\r\n',
    );
    expect(csv.content).toContain(zh ? "断网" : "connection drops");
    if (!zh) expect(csv.content).toContain('"Submit ""Export runs, file is empty"" and refresh"');
    for (const [, key] of prd.content.matchAll(/\*\*(M\d+\.\d+)\*\*/g))
      expect(csv.content).toContain(`\r\n"${key}",`);
    expect(html.content).toContain(`<html lang="${locale}">`);
    expect(html.content).not.toMatch(/<script|href=|src=|https?:/i);
    for (const key of ["M1", "M2", "M3"]) expect(html.content).toContain(`<h2>${key}`);
    expect(html.content).toContain(spec.synthesis);
  });

  test(`${locale} other products get an explicitly provisional scope, not inbox requirements`, () => {
    const draft = productSpec(other, locale);
    expect(JSON.stringify(draft)).not.toMatch(/反馈箱|feedback inbox/i);
    expect(draft.files[0].content).toContain(zh ? "待验证假设" : "Hypothesis to test");
    expect(draft.intro).toContain(zh ? "脱敏例子" : "recent example");
  });

  test(`${locale} both plans have localized, actionable cards without private input`, () => {
    for (const input of [goal, other]) {
      const spec = productSpec(
        `${input}\n<interaction-json>private-context</interaction-json>`,
        locale,
      );
      expect(spec).toEqual(productSpec(input, locale));
      const cards = [spec.scope, spec.comparison, spec.decision];
      expect(cards.map((card) => card.component.kind)).toEqual(["multi", "comparison", "decision"]);
      for (const card of cards) {
        const { component, fallback } = InteractionSpec.parse(card);
        expect(fallback).toContain(component.title);
        if ("options" in component)
          for (const option of component.options) expect(fallback).toContain(option.label);
      }
      for (const text of [
        spec.intro,
        spec.report,
        spec.synthesis,
        ...cards.map((card) => card.fallback),
      ]) {
        expect(text).toMatch(zh ? /\p{Script=Han}/u : /^[^\p{Script=Han}]+$/u);
      }
    }
  });
}
