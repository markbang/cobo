import {
  BotId,
  CreateBot,
  InteractionSpec,
  NotificationItem,
  ProductId,
  SendMessage,
  UpdateBot,
  UpdatePreferences,
} from "@cobo/protocol";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { registerAgentArtifact, registeredArtifactId } from "../artifacts";
import { readViewer, updatePreferences } from "../auth/users";
import { deliveryMime } from "../cohub/delivery";
import { agentText, assertInlineReply } from "../cohub/inline";
import { normalizeWorkLinks, outputFilter } from "../cohub/output";
import { artifacts, notifications } from "../db";
import { deliveryId } from "../delivery";
import { fail, InvalidCliContent, parse, type ContentReason } from "../errors";
import { notify } from "../feed";
import type { Workspace } from "../service";
import { createBot, updateBot } from "../team";
import { addAgentCard, addMessage } from "../thread";
import { contentRejection, publicContent } from "./content";
import { memoryCommand } from "./memory";
import type { CliCall } from "./types";
import { deliverWork } from "./work";

const empty = z.strictObject({});
const say = SendMessage.pick({ text: true });
const card = z.strictObject({ spec: InteractionSpec });
const editBot = z.strictObject({ slug: BotId, patch: UpdateBot });
const notice = NotificationItem.pick({ title: true }).extend({
  delivery: NotificationItem.shape.delivery.default("banner"),
  collapseKey: z.string().trim().min(1).max(128).optional(),
});
const file = z.strictObject({ path: z.string().min(1).max(256) });
const envelope = z.strictObject({
  delivery: z.literal("cli"),
  bot: CreateBot.omit({ avatar: true }),
  task: z.string().min(1),
  outputDir: z.string(),
  memory: z.strictObject({ shared: z.array(z.string()), personal: z.array(z.string()) }).optional(),
});

function source(ctx: Workspace, prompt: string) {
  let data: unknown;
  try {
    data = JSON.parse(prompt);
  } catch {
    return;
  }
  const result = envelope.safeParse(data);
  if (!result.success || result.data.bot.slug !== ctx.botId) return;
  const { outputDir } = result.data;
  const nonce = outputDir.split("/")[3];
  if (
    outputDir !== `bots/${ctx.botId}/deliverables/${nonce}` ||
    !z.uuidv4().safeParse(nonce).success
  )
    return;
  return result.data;
}

function normalizeCardLinks(parsed: object, origin: string) {
  for (const [key, field] of Object.entries(parsed)) {
    if (typeof field === "string")
      Object.assign(parsed, { [key]: normalizeWorkLinks(field, origin) });
    else if (field && typeof field === "object") normalizeCardLinks(field, origin);
  }
}

async function deliver(ctx: Workspace, call: CliCall, outputDir: string) {
  const { path } = parse(file, call.payload);
  if (!path.startsWith(`${outputDir}/`)) fail("invalid_request");
  const name = path.slice(outputDir.length + 1);
  if (!publicContent(name, outputFilter(ctx.db, ctx.userId, call.turnId))) fail("invalid_request");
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
  const clean = outputFilter(db, userId, turnId);
  function reject(reason: ContentReason): never {
    if (call.action === "say" || call.action === "card") throw new InvalidCliContent(reason);
    fail("invalid_request");
  }
  function checkReply(text: string, task: string) {
    try {
      assertInlineReply([{ type: "markdown", text }], task);
    } catch {
      reject("unsafe_content");
    }
  }
  function check(value: unknown, reply = false) {
    if (typeof value === "string") {
      const reason = contentRejection(value, clean);
      if (reason) reject(reason);
      if (reply) checkReply(value, "");
    } else if (value && typeof value === "object") {
      for (const field of Object.values(value)) check(field, reply);
    }
  }
  switch (call.action) {
    case "say": {
      const task = source(ctx, call.prompt)?.task ?? "";
      const text = normalizeWorkLinks(agentText(parse(say, payload).text, false, task), ctx.origin);
      check(text);
      checkReply(text, task);
      const message = addMessage(ctx, "assistant", [{ type: "markdown", text }], turnId);
      return { messageId: message.id };
    }
    case "card": {
      const { spec } = parse(card, payload);
      if (spec.component.kind === "artifact" || spec.component.kind === "work")
        reject("unsafe_content");
      normalizeCardLinks(spec, ctx.origin);
      check(spec, true);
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
      const profileText = (value: string) =>
        publicContent(value, clean)
          ? value.replace(/\b(?:https?|ftp):\/\/\S+/gi, "[link]")
          : "[private]";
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
            name: profileText(name),
            role: profileText(role),
            instructions: profileText(instructions),
            antiJobs: profileText(antiJobs),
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
      const input = parse(editBot, payload);
      check(input);
      await updateBot(ctx, input.slug, input.patch);
      return { botId: input.slug };
    }
    case "artifact": {
      const prompt = source(ctx, call.prompt);
      if (!prompt) fail("forbidden");
      return deliver(ctx, call, prompt.outputDir);
    }
    case "work": {
      const prompt = source(ctx, call.prompt);
      if (!prompt) fail("forbidden");
      return deliverWork(ctx, call, prompt, clean);
    }
    case "artifact-list":
      parse(empty, payload);
      return { artifacts: feed.snapshot().artifacts };
    case "memory":
      return memoryCommand(ctx, call, source(ctx, call.prompt)?.task ?? "");
    case "notify": {
      const input = parse(notice, payload);
      check(input);
      checkReply(input.title, "");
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
