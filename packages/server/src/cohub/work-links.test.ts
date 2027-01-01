import { expect, test } from "bun:test";
import { InteractionParser, type ThreadItem } from "@cobo/protocol";
import { publicContent } from "../cli/content";
import { readMessage, storeMessage } from "../db/message";

const id = crypto.randomUUID();
const origin = `https://s-${crypto.randomUUID()}-3000.cohub.live`;
const work = `/w/${id}`;
const named = "/w/alice-1/art_studio/today-2";

test("pasted work URLs stay verbatim in both roles without acquiring a work binding", () => {
  for (const site of ["", origin, "http://127.0.0.1:5173", "https://app.example.org"]) {
    const text =
      `查看：${site}${work}，或[**图表**](${site}${named}?lang=zh-CN&title=%E6%98%9F+map#details)。\n\n` +
      `（${site}${named}） [Details](${site}${work} "Open") <${site}${work}>. [Docs](https://cohub.live/docs/${id})`;
    expect(publicContent(text)).toBeTrue();
    for (const role of ["user", "assistant"] as const) {
      const item: ThreadItem = {
        id: "message",
        role,
        parts: [{ type: "markdown", text }],
        status: "complete",
        createdAt: 1,
      };
      const stored = storeMessage(item);
      expect(stored.workJson).toBeNull();
      const restored = readMessage({ id: item.id, botId: "cos", ...stored });
      expect(restored.parts).toEqual([{ type: "markdown", text }]);
    }
  }
});

test("URLs in Markdown are never interpreted as verified work metadata", () => {
  for (const url of [
    "https://en.wikipedia.org/w/index.php?title=World_Wide_Web",
    `https://other.example.org${work}`,
    `https://other.example.org${named}?ref=${id}`,
    `${origin}/api/spaces/${id}`,
    `${origin}${work}?next=%2F%2Fexample.org#${id}`,
    `${work}/../api/help`,
    `${work}?q=cobo+work`,
    `javascript:${work}`,
  ]) {
    const text = `[参考](${url})`;
    expect(publicContent(text)).toBeTrue();
    expect(new InteractionParser("en").push(text)).toEqual([{ type: "markdown", text }]);
  }
  const fallback = `[Open](${origin}${work})`;
  const spec = {
    version: 1,
    fallback,
    component: { kind: "work", workId: id, workType: "web", title: "Open", visibility: "public" },
  };
  const forged = `<interaction-json>${JSON.stringify(spec)}</interaction-json>`;
  expect(publicContent(forged)).toBeFalse();
  expect(new InteractionParser("en").push(forged)).toEqual([{ type: "markdown", text: fallback }]);
});
