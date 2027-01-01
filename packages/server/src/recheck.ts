import { CreateBot, ThreadItem } from "@cobo/protocol";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { isTurnArtifact, registerAgentArtifact } from "./artifacts";
import { messages } from "./db";
import { ownsMain } from "./epoch-store";
import { fail, parse } from "./errors";
import type { Workspace } from "./service";
import { digest, forBot } from "./team";

const envelope = z.strictObject({
  bot: CreateBot.omit({ avatar: true }),
  task: z.string().min(1),
});
const legacy = envelope.extend({ deliveryPath: z.string() });
const current = envelope.extend({
  outputDir: z.string(),
  memory: z.strictObject({ shared: z.array(z.string()), personal: z.array(z.string()) }).optional(),
});

function originalTarget(source: string, row: typeof messages.$inferSelect, saved: string) {
  const { botId: slug, agentPromptHash, createdAt } = row;
  if (agentPromptHash !== null) {
    if (digest(source) !== agentPromptHash) fail("conflict");
    const { bot, task, outputDir } = parse(current, JSON.parse(source));
    if (bot.slug !== slug || task !== saved) fail("conflict");
    return { outputDir };
  }
  const input = parse(legacy, JSON.parse(source));
  const { bot, task, deliveryPath } = input;
  const nonce = deliveryPath.split("/")[3];
  const date = new Date(createdAt).toISOString().slice(0, 10);
  const outputDir = `bots/${slug}/deliverables/${nonce?.toLowerCase()}`;
  if (
    JSON.stringify(input) !== source ||
    bot.slug !== slug ||
    task !== saved ||
    !z.uuidv4().safeParse(nonce).success ||
    deliveryPath !== `${outputDir}/${slug}-${date}.md`
  )
    fail("conflict");
  return { outputDir, legacyPath: deliveryPath };
}

export async function recheckFile(workspace: Workspace, id: string) {
  const { db, userId, feed } = workspace;
  const owned = and(eq(messages.userId, userId), eq(messages.id, id));
  const row = db.select().from(messages).where(owned).get();
  if (!row?.cohubTurnId || row.itemJson.role !== "assistant") fail("not_found");
  const ctx = forBot(workspace, row.botId);
  const { botId, space, signal } = ctx;
  const { cohubTurnId: turnId, cohubSessionId: origin, itemJson: item } = row;
  if (!origin || !ownsMain(ctx, origin) || !space.recheckFile) fail("conflict");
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
        m.cohubSessionId !== origin ||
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
    isTurnArtifact({ ...ctx, mainSessionId: origin }, turnId, card.spec.component.artifactId)
  )
    return feed.snapshot();
  if (
    item.status !== "failed" ||
    item.parts.length ||
    (row.agentPromptHash !== null && !item.canRecheck)
  )
    fail("conflict");

  const path = await space.recheckFile(turnId, {
    sessionId: origin,
    signal,
    targetFor: (source) => originalTarget(source, row, part.text),
  });
  const commit = await registerAgentArtifact(ctx, turnId, path, (file) => {
    const updated = db
      .update(messages)
      .set({
        itemJson: ThreadItem.parse({
          ...item,
          status: "complete",
          canRecheck: undefined,
          parts: [file],
        }),
        updatedAt: Date.now(),
      })
      .where(
        and(
          owned,
          eq(messages.cohubSessionId, origin),
          eq(messages.cohubTurnId, turnId),
          eq(messages.itemJson, item),
        ),
      )
      .returning({ id: messages.id })
      .get();
    if (!updated) fail("conflict");
  });
  db.transaction(commit);
  return feed.publish();
}
