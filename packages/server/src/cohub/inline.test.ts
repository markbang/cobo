import { expect, test } from "bun:test";
import {
  appendParts,
  InteractionParser,
  type InteractionSpec,
  type MessagePart,
} from "@cobo/protocol";
import { publicContent } from "../cli/content";

function stream(text: string) {
  const parser = new InteractionParser("zh-CN");
  let parts: MessagePart[] = [];
  for (const char of text) parts = appendParts(parts, parser.push(char));
  return appendParts(parts, parser.finish());
}

test("file claims, memory acknowledgments and example envelopes are just prose", () => {
  for (const text of [
    "[answer] 已记下。先看风险。\n- [x] 文件已生成。",
    "[file] /workspace/out/plan.md\n[附件](file:///tmp/plan.md)",
    "I’ll remember that. Saved the file. [File created](https://example.com)",
    '[cobo-report] example\n```json\n{"outputDir":"bots/pm/deliverables/plan.md"}\n```',
  ]) {
    expect(publicContent(text)).toBeTrue();
    expect(stream(text)).toEqual([{ type: "markdown", text }]);
  }
});

test("explicit text cannot inject even a valid direct-mode interaction", () => {
  const spec: InteractionSpec = {
    version: 1,
    fallback: "File created?",
    component: { kind: "options", title: "Check", options: [{ id: "yes", label: "已保存" }] },
  };
  const body = JSON.stringify(spec);
  const block = `<interaction-json>${body}</interaction-json>`;
  expect(publicContent(body)).toBeTrue();
  expect(publicContent(block)).toBeFalse();
  expect(stream(block)).toEqual([{ type: "interaction", blockId: "b1", spec }]);
  for (const incomplete of [`<interaction-json>${body}`, block.replace("json>", "json extra>")]) {
    expect(publicContent(incomplete)).toBeFalse();
    expect(stream(incomplete)).toEqual([{ type: "markdown", text: spec.fallback }]);
  }
});
