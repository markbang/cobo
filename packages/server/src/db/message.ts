import { InteractionSpec, ProductId, ThreadItem, WorkCard } from "@cobo/protocol";
import { z } from "zod";
import { fail } from "../errors";
import type { messages } from "./schema";

const storedWork = z.strictObject({ blockId: ProductId, component: WorkCard });
export type StoredWork = z.infer<typeof storedWork>;
type Message = Pick<typeof messages.$inferSelect, "id" | "botId" | "itemJson" | "workJson">;

// Older servers validate every item in a snapshot. Keep item_json readable on rollback.
export function storeMessage(item: ThreadItem): Pick<Message, "itemJson" | "workJson"> {
  for (const part of item.parts) {
    if (part.type !== "interaction" || part.spec.component.kind !== "work") continue;
    if (item.role !== "assistant" || item.status !== "complete" || item.parts.length !== 1)
      fail("invalid_request");
    return {
      itemJson: { ...item, parts: [{ type: "markdown", text: part.spec.fallback }] },
      workJson: { blockId: part.blockId, component: part.spec.component },
    };
  }
  return { itemJson: item, workJson: null };
}

export function readWork({ id, botId, itemJson, workJson }: Message) {
  if (workJson === null) return;
  const item = ThreadItem.safeParse(itemJson);
  const work = storedWork.safeParse(workJson);
  if (!item.success || !work.success) return;
  const { role, status, parts } = item.data;
  if (
    item.data.id !== id ||
    (item.data.botId && item.data.botId !== botId) ||
    role !== "assistant" ||
    status !== "complete" ||
    parts.length !== 1 ||
    parts[0].type !== "markdown" ||
    !InteractionSpec.shape.fallback.safeParse(parts[0].text).success
  )
    return;
  return {
    type: "interaction",
    blockId: work.data.blockId,
    spec: { version: 1, fallback: parts[0].text, component: work.data.component },
  } as const;
}

export function readMessage(row: Message): ThreadItem {
  const work = readWork(row);
  return work ? { ...row.itemJson, parts: [work] } : row.itemJson;
}
