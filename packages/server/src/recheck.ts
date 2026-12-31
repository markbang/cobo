import { CreateBot, ThreadItem } from "@cobo/protocol";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { isTurnArtifact, registerArtifact } from "./artifacts";
import { messages } from "./db";
import { fail, parse } from "./errors";
import type { Workspace } from "./service";
import { agentDeliveryPath, forBot } from "./team";

const envelope = z.strictObject({
  bot: CreateBot.omit({ avatar: true }),
  task: z.string().min(1),
  deliveryPath: z.string(),
});

function originalPath(source: string, slug: string, createdAt: number, saved: string) {
  const input = parse(envelope, JSON.parse(source));
  const { bot, task, deliveryPath } = input;
  const nonce = deliveryPath.split("/")[3];
  // Older messages masked the product name. Never treat a redaction as a wildcard.
  if (
    JSON.stringify(input) !== source ||
    bot.slug !== slug ||
    (task !== saved && task.replace(/\bCohub\b/gi, "[private]") !== saved) ||
    !z.uuidv4().safeParse(nonce).success ||
    deliveryPath !== agentDeliveryPath(slug, createdAt, nonce.toLowerCase())
  )
    fail("conflict");
  return deliveryPath;
}

export async function recheckFile(workspace: Workspace, id: string) {
  const { db, userId, feed } = workspace;
  const owned = and(eq(messages.userId, userId), eq(messages.id, id));
  const row = db.select().from(messages).where(owned).get();
  if (!row?.cohubTurnId || row.itemJson.role !== "assistant") fail("not_found");
  const ctx = forBot(workspace, row.botId);
  const { botId, mainSessionId, space, signal } = ctx;
  const { cohubTurnId: turnId, itemJson: item } = row;
  if (row.cohubSessionId !== mainSessionId || !space.recheckFile) fail("conflict");
  const pair = db
    .select()
    .from(messages)
    .where(and(eq(messages.userId, userId), eq(messages.cohubTurnId, turnId)))
    .all();
  const user = pair.find((message) => message.itemJson.role === "user");
  const part = user?.itemJson.parts[0];
  if (
    pair.length !== 2 ||
    pair.some(
      (m) =>
        m.botId !== botId ||
        m.cohubSessionId !== mainSessionId ||
        m.itemJson.id !== m.id ||
        m.itemJson.botId !== botId,
    ) ||
    user?.itemJson.status !== "complete" ||
    user.itemJson.parts.length !== 1 ||
    part?.type !== "markdown"
  )
    fail("conflict");
  const [card] = item.parts;
  if (
    item.status === "complete" &&
    card?.type === "interaction" &&
    card.spec.component.kind === "artifact" &&
    isTurnArtifact(ctx, turnId, card.spec.component.artifactId)
  )
    return feed.snapshot();
  if (item.status !== "failed" || item.parts.length) fail("conflict");

  const path = await space.recheckFile(turnId, {
    sessionId: mainSessionId,
    signal,
    pathFor: (source) => originalPath(source, botId, row.createdAt, part.text),
  });
  const commit = await registerArtifact(ctx, turnId, path, "text/markdown", (file) => {
    const updated = db
      .update(messages)
      .set({
        itemJson: ThreadItem.parse({ ...item, status: "complete", parts: [file] }),
        updatedAt: Date.now(),
      })
      .where(and(owned, eq(messages.cohubTurnId, turnId), eq(messages.itemJson, item)))
      .returning({ id: messages.id })
      .get();
    if (!updated) fail("conflict");
  });
  db.transaction(commit);
  return feed.publish();
}
