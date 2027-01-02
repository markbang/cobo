import {
  BotId,
  CreateBot,
  InteractionSpec,
  NotificationItem,
  ProductId,
  UpdateBot,
  UpdatePreferences,
} from "@cobo/protocol";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { deltaEnvelope, thinEnvelope } from "../agent-context";
import { registerAgentArtifact, registeredArtifactId } from "../artifacts";
import { readViewer, updatePreferences } from "../auth/users";
import { deliveryMime } from "../cohub/delivery";
import { steeringTask } from "../cohub/native";
import { artifacts, messages, notifications } from "../db";
import { deliveryId } from "../delivery";
import { fail, parse } from "../errors";
import { notify } from "../feed";
import type { Workspace } from "../service";
import { botForSession, createBot, digest, updateBot } from "../team";
import { addAgentCard, addMessage, isAcceptingPrompt } from "../thread";
import { publicContent } from "./content";
import { memoryCommand } from "./memory";
import type { CliCall } from "./types";
import { deliverWork } from "./work";

const empty = z.strictObject({});
const say = z.strictObject({
  text: z
    .string()
    .max(32000)
    .refine((text) => !!text.trim() && publicContent(text)),
});
const card = z.strictObject({ spec: InteractionSpec });
const editBot = z.strictObject({ slug: BotId, patch: UpdateBot });
const notice = NotificationItem.pick({ title: true }).extend({
  delivery: NotificationItem.shape.delivery.default("banner"),
  collapseKey: z.string().trim().min(1).max(128).optional(),
});
const file = z.strictObject({ path: z.string().min(1).max(256) });
const legacyEnvelope = z.strictObject({
  delivery: z.literal("cli"),
  bot: CreateBot.omit({ avatar: true }),
  task: z.string().min(1),
  outputDir: z.string(),
  memory: z.strictObject({ shared: z.array(z.string()), personal: z.array(z.string()) }).optional(),
});
const envelope = z.union([thinEnvelope, legacyEnvelope, deltaEnvelope]);

function boundPrompt(ctx: Workspace, { prompt, turnId }: CliCall, fullTask?: string) {
  const { db, feed, userId, botId, mainSessionId } = ctx;
  if (feed.db !== db || feed.userId !== userId) return false;
  const owner = botForSession(ctx, mainSessionId);
  if (owner.botId !== botId || owner.mainSessionId !== mainSessionId) return false;
  if (isAcceptingPrompt(ctx, prompt)) return true;
  const row = db
    .select({ item: messages.itemJson })
    .from(messages)
    .where(
      and(
        eq(messages.userId, userId),
        eq(messages.botId, botId),
        eq(messages.cohubSessionId, mainSessionId),
        eq(messages.cohubTurnId, turnId),
        fullTask === undefined
          ? eq(messages.agentPromptHash, digest(prompt))
          : and(
              isNull(messages.agentPromptHash),
              sql`json_extract(${messages.itemJson}, '$.role') = 'user'`,
            ),
      ),
    )
    .get();
  if (row?.item.role !== "user" || row.item.status === "failed") return false;
  if (fullTask === undefined) return true;
  const [part] = row.item.parts;
  return (
    row.item.parts.length === 1 &&
    part.type === "markdown" &&
    (fullTask === part.text || fullTask === steeringTask(part.text))
  );
}

function source(ctx: Workspace, call: CliCall) {
  let data: unknown;
  try {
    data = JSON.parse(call.prompt);
  } catch {
    return;
  }
  const result = envelope.safeParse(data);
  if (!result.success) fail("forbidden");
  const { outputDir } = result.data;
  const nonce = outputDir.split("/")[3];
  if (
    outputDir !== `bots/${ctx.botId}/deliverables/${nonce}` ||
    !z.uuidv4().safeParse(nonce).success ||
    ("bot" in result.data ? result.data.bot.slug !== ctx.botId : !boundPrompt(ctx, call))
  )
    fail("forbidden");
  return result.data;
}

export function avatarSource(ctx: Workspace, call: CliCall) {
  if (
    ctx.feed.integration !== "agent" ||
    call.source !== "turn" ||
    !call.turnId ||
    call.sessionId !== ctx.mainSessionId
  )
    fail("forbidden");
  const prompt = source(ctx, call);
  if (!prompt || ("bot" in prompt && !boundPrompt(ctx, call, prompt.task))) fail("forbidden");
  return prompt.outputDir;
}

export function readBotEdit(ctx: Workspace, payload: CliCall["payload"]) {
  const input = parse(editBot, payload);
  if (input.patch.avatar !== undefined && input.slug !== ctx.botId) fail("forbidden");
  return input;
}

function check(value: unknown) {
  if (typeof value === "string") {
    if (!publicContent(value)) fail("invalid_request");
  } else if (value && typeof value === "object") {
    for (const field of Object.values(value)) check(field);
  }
}

async function deliver(ctx: Workspace, call: CliCall, outputDir: string) {
  const { path } = parse(file, call.payload);
  if (!path.startsWith(`${outputDir}/`)) fail("invalid_request");
  const name = path.slice(outputDir.length + 1);
  if (!publicContent(name)) fail("invalid_request");
  let mime: string;
  try {
    mime = deliveryMime(name);
  } catch {
    fail("invalid_request");
  }
  const { db, userId, botId, space } = ctx;
  const register = await registerAgentArtifact(ctx, call.turnId, path, (part) =>
    addMessage(ctx, "assistant", [part], call.turnId),
  );
  return db.transaction(() => {
    // A new invocation must not claim a prior registration after replacing its bytes.
    const previous = db
      .select({ id: artifacts.id })
      .from(artifacts)
      .where(
        and(
          eq(artifacts.userId, userId),
          eq(artifacts.botId, botId),
          eq(artifacts.cohubSpaceId, space.id),
          eq(artifacts.path, path),
        ),
      )
      .get();
    if (previous) fail("conflict");
    register();
    return { artifactId: registeredArtifactId(ctx, call.turnId, path, mime) };
  });
}

export async function workbenchCommand(ctx: Workspace, call: CliCall): Promise<object> {
  const { db, userId, botId, feed } = ctx;
  const { payload, turnId } = call;
  if (
    feed.integration !== "agent" ||
    call.source !== "turn" ||
    call.sessionId !== ctx.mainSessionId ||
    !turnId
  )
    fail("forbidden");
  switch (call.action) {
    case "say": {
      const { text } = parse(say, payload);
      const message = addMessage(ctx, "assistant", [{ type: "markdown", text }], turnId);
      return { messageId: message.id };
    }
    case "card": {
      const { spec } = parse(card, payload);
      if (spec.component.kind === "artifact" || spec.component.kind === "work")
        fail("invalid_request");
      check(spec);
      const blockId = crypto.randomUUID();
      addAgentCard(ctx, turnId, blockId, spec);
      return { blockId };
    }
    case "inbox":
      parse(empty, payload);
      return { decisions: feed.snapshot().decisions.filter(({ status }) => status === "pending") };
    case "preferences-get":
      parse(empty, payload);
      return { preferences: readViewer(db, userId).preferences };
    case "preferences-set":
      return {
        preferences: updatePreferences(db, userId, parse(UpdatePreferences, payload)).preferences,
      };
    case "bot-list": {
      parse(empty, payload);
      const bots = feed
        .snapshot()
        .bots!.map(
          ({
            slug,
            name,
            role,
            instructions,
            antiJobs,
            avatar,
            isPrimary,
            status,
            pendingCount,
          }) => ({
            slug,
            name,
            role,
            instructions,
            antiJobs,
            avatar,
            isPrimary,
            status,
            pendingCount,
          }),
        );
      return { botId, bots };
    }
    case "bot-create": {
      const input = parse(CreateBot, payload);
      check(input);
      await createBot(ctx, input);
      return { botId: input.slug };
    }
    case "bot-update": {
      const input = readBotEdit(ctx, payload);
      check(input);
      await updateBot(ctx, input.slug, input.patch);
      return { botId: input.slug };
    }
    case "artifact": {
      const prompt = source(ctx, call);
      if (!prompt) fail("forbidden");
      return deliver(ctx, call, prompt.outputDir);
    }
    case "work": {
      const prompt = source(ctx, call);
      if (!prompt) fail("forbidden");
      return deliverWork(ctx, call, prompt);
    }
    case "artifact-list":
      parse(empty, payload);
      return { artifacts: feed.snapshot().artifacts };
    case "memory":
      return memoryCommand(ctx, call, source(ctx, call)?.task);
    case "notify": {
      const input = parse(notice, payload);
      check(input);
      const eventId = deliveryId("notify", [botId, turnId, call.deliveryKey]);
      db.transaction(() => notify(db, { userId, botId, eventId, ...input }));
      return { ok: true };
    }
    case "notification-list":
      parse(empty, payload);
      return { notifications: feed.snapshot().notifications };
    case "notification-read": {
      const { id } = parse(z.strictObject({ id: ProductId }), payload);
      const row = db
        .update(notifications)
        .set({ readAt: Date.now() })
        .where(and(eq(notifications.userId, userId), eq(notifications.id, id)))
        .returning({ id: notifications.id })
        .get();
      if (!row) fail("not_found");
      return row;
    }
    default:
      fail("invalid_request");
  }
}
