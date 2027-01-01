import type { InteractionSpec, ThreadItem, WorkCard } from "@cobo/protocol";
import { expect, test } from "bun:test";
import { deliveries } from "./delivery-model";

const work: WorkCard = {
  kind: "work",
  workId: "7713f70d-71ac-48e3-b9b5-668c12d8fbb0",
  title: "Roadmap",
  visibility: "public",
  workType: "board",
};

function message(
  createdAt: number,
  component: InteractionSpec["component"],
  botId?: string,
): ThreadItem {
  return {
    id: `message-${createdAt}`,
    role: "assistant",
    botId,
    status: "complete",
    createdAt,
    parts: [
      {
        type: "interaction",
        blockId: "card",
        spec: { version: 1, fallback: component.title, component },
      },
    ],
  };
}

test("deliveries keep completed work cards with their original owner and timestamp", () => {
  const update = { ...work, title: "Roadmap v2", visibility: "space" } as const;
  const data = {
    artifacts: [],
    thread: [
      message(1, work),
      message(2, update, "pm"),
      { ...message(3, work), status: "streaming" as const },
      { ...message(4, work), status: "failed" as const },
      { ...message(5, work), role: "user" as const },
    ],
  };
  const cos = {
    work,
    botId: "cos",
    origin: { messageId: "message-1", blockId: "card", createdAt: 1 },
  };
  const pm = {
    work: update,
    botId: "pm",
    origin: { messageId: "message-2", blockId: "card", createdAt: 2 },
  };
  expect(deliveries(data, "cos")).toEqual([cos]);
  expect(deliveries(data, "pm")).toEqual([pm]);
  expect(deliveries(data, "designer")).toEqual([]);
  expect(deliveries(data)).toEqual([pm, cos]);
});

test("work cards interleave with files without changing file ownership or first delivery", () => {
  const file = { id: "notes", name: "Notes.md", mime: "text/markdown", botId: "pm" };
  const card = { kind: "artifact", title: "Notes", artifactId: file.id } as const;
  const data = {
    artifacts: [file, { ...file, id: "missing" }],
    thread: [message(1, card), message(2, card, "pm"), message(3, work), message(4, card, "pm")],
  };
  expect(deliveries(data).map((item) => item.origin?.createdAt)).toEqual([3, 2, undefined]);
  expect(deliveries(data, "cos")).toHaveLength(1);
  expect(deliveries(data, "pm")[0]).toMatchObject({
    file,
    origin: { messageId: "message-2", blockId: "card" },
  });
});
