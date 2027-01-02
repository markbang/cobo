import { Preferences, ProductId } from "@cobo/protocol";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { noteAgentAction } from "../agent-submissions";
import { readAgentExecution } from "../auth/agent-execution";
import { hookDeliveries } from "../db";
import { bindReceipt, deliveryId } from "../delivery";
import { body, fail, parse } from "../errors";
import { reportRoute } from "../handoffs";
import type { Environment, Service, Workspace } from "../service";
import { botForSession, forBot } from "../team";
import { automationCommand, authorizeLoopTurn } from "./automation";
import { avatarBody, avatarCommand, resetAvatarPayload, setAvatarPayload } from "./avatar";
import { collaborationCommand, workerOwner } from "./collaboration";
import { searchCommand } from "./search";
import type { CliCall } from "./types";
import { avatarSource, readBotEdit, workbenchCommand } from "./workbench";

const commands = {
  say: workbenchCommand,
  card: workbenchCommand,
  inbox: workbenchCommand,
  "preferences-get": workbenchCommand,
  "preferences-set": workbenchCommand,
  "bot-list": workbenchCommand,
  "bot-create": workbenchCommand,
  "bot-update": workbenchCommand,
  "avatar-set": avatarCommand,
  "avatar-reset": avatarCommand,
  artifact: workbenchCommand,
  work: workbenchCommand,
  "artifact-list": workbenchCommand,
  memory: workbenchCommand,
  "memory-search": searchCommand,
  "history-search": searchCommand,
  notify: workbenchCommand,
  "notification-list": workbenchCommand,
  "notification-read": workbenchCommand,
  tell: collaborationCommand,
  report: collaborationCommand,
  steer: collaborationCommand,
  spawn: collaborationCommand,
  "worker-list": collaborationCommand,
  "worker-get": collaborationCommand,
  "worker-steer": collaborationCommand,
  wake: collaborationCommand,
  "loop-list": automationCommand,
  "loop-create": automationCommand,
  "loop-update": automationCommand,
  "loop-run": automationCommand,
  "loop-webhook": automationCommand,
  "hook-fs": automationCommand,
  "hook-webhook": automationCommand,
  "hook-settled": automationCommand,
};

const envelope = z.strictObject({
  deliveryKey: z.string().max(256).regex(/^\S+$/),
  payload: z.record(z.string(), z.unknown()),
});

const setAvatar = envelope.extend({ payload: setAvatarPayload });
const resetAvatar = envelope.extend({ payload: resetAvatarPayload });

function authorized(ctx: Workspace, call: CliCall) {
  const { source, action, sessionId, turnId, deliveryKey, payload } = call;
  if (source === "hook") {
    if (
      !action.startsWith("hook-") ||
      payload.spaceId !== ctx.space.id ||
      payload.eventId !== deliveryKey
    )
      fail("forbidden");
    if (action === "hook-settled") {
      if ((sessionId && sessionId !== payload.sessionId) || (turnId && turnId !== payload.turnId))
        fail("forbidden");
    } else if (sessionId || turnId) fail("forbidden");
    return ctx;
  }
  if (!sessionId || !turnId || action.startsWith("hook-")) fail("forbidden");
  if (action === "wake") return forBot(ctx, workerOwner(ctx, sessionId, turnId));
  const bot =
    action === "report"
      ? reportRoute(ctx, sessionId, turnId, payload.handoffId).assignee
      : botForSession(ctx, sessionId);
  if (bot.mainSessionId !== sessionId || !bot.memorySessionId) fail("forbidden");
  authorizeLoopTurn(bot, call);
  return bot;
}

// Preserve public handles across lost responses, never prompts, memory or webhook secrets.
const receipt = z.object({
  ok: z.boolean().optional(),
  enabled: z.boolean().optional(),
  changed: z.boolean().optional(),
  preferences: Preferences.optional(),
  id: ProductId.optional(),
  botId: ProductId.optional(),
  messageId: ProductId.optional(),
  blockId: ProductId.optional(),
  artifactId: ProductId.optional(),
  workId: ProductId.optional(),
  handoffId: ProductId.optional(),
  workerId: ProductId.optional(),
});

async function deliver(workspace: Workspace, call: CliCall) {
  noteAgentAction(workspace, call);
  const { db, userId, space } = workspace;
  const { source, action, sessionId, turnId, deliveryKey, payload } = call;
  const command = commands[action as keyof typeof commands];
  // A search retry must use current permissions and data, even after an edit or forget.
  if (command === searchCommand) return command(authorized(workspace, call), call);
  // One file event can match several independently configured automation hooks.
  const identity =
    source === "hook"
      ? [source, payload.hookPath, deliveryKey]
      : [source, sessionId, turnId, deliveryKey];
  const prefix = `cli:${deliveryId("cli", identity)}:`;
  const pending = `${prefix}pending`;
  const scope = and(eq(hookDeliveries.userId, userId), eq(hookDeliveries.cohubSpaceId, space.id));
  const existing = db
    .select({ key: hookDeliveries.deliveryKey })
    .from(hookDeliveries)
    .where(and(scope, sql`${hookDeliveries.deliveryKey} GLOB ${`${prefix}*`}`))
    .get();
  // A successful wake consumes the worker's grant to report. Only its exact ACK can be replayed.
  const ctx =
    existing && action === "wake" && source === "turn" ? workspace : authorized(workspace, call);
  if (action === "bot-update") readBotEdit(ctx, payload);
  const root = command === avatarCommand ? avatarSource(ctx, call) : undefined;
  const claim = root ? [action, payload, call.prompt] : [action, payload];
  db.transaction(() => bindReceipt(ctx, "cli", identity, claim));
  if (existing?.key === pending) fail("conflict");
  if (existing) return receipt.parse(JSON.parse(existing.key.slice(prefix.length)));
  const save = (key: string) =>
    db.insert(hookDeliveries).values({ userId, cohubSpaceId: space.id, deliveryKey: key }).run();
  if (command === avatarCommand) {
    const apply = await command(ctx, call, root!);
    const result = { ok: true, botId: ctx.botId };
    db.transaction(() => {
      avatarSource(ctx, call);
      apply();
      save(prefix + JSON.stringify(result));
    });
    ctx.feed.publish();
    return result;
  }
  const read =
    action.endsWith("-list") ||
    action.endsWith("-get") ||
    action === "inbox" ||
    action === "loop-webhook" ||
    (action === "memory" && payload.action === "list");
  if (read) return command(ctx, call);

  // Native submissions have upstream idempotency keys. Chat inserts need a durable
  // fence if the process stops between the domain commit and its acknowledgement.
  const chat = action === "say" || action === "card" || action === "work";
  const reservation = and(scope, eq(hookDeliveries.deliveryKey, pending));
  if (chat) save(pending);
  const result = await command(ctx, call).catch((error) => {
    if (chat) db.delete(hookDeliveries).where(reservation).run();
    throw error;
  });
  try {
    const key = prefix + JSON.stringify(receipt.parse(result));
    if (chat) db.update(hookDeliveries).set({ deliveryKey: key }).where(reservation).run();
    else save(key);
    return result;
  } finally {
    ctx.feed.publish();
  }
}

export async function cliCallback(
  service: Service,
  req: Request,
  action: string,
  env: Environment,
) {
  if (service.auth.integration !== "agent" || !Object.hasOwn(commands, action)) fail("not_found");
  if (req.headers.has("origin") || req.headers.has("cookie") || req.headers.has("sec-fetch-site"))
    fail("forbidden");
  if (new URL(req.url).search) fail("invalid_request");
  if (!req.headers.has("authorization")) fail("unauthorized");
  const input =
    action === "avatar-set" || action === "avatar-reset"
      ? parse(action === "avatar-set" ? setAvatar : resetAvatar, await avatarBody(req))
      : await body(req, envelope);
  const execution = await readAgentExecution(service.db, req, env, { action, ...input });
  if (!execution) {
    // Read-only Memory passes are denied by the verifier, before command authorization.
    const command = commands[action as keyof typeof commands];
    fail(command === searchCommand ? "forbidden" : "unauthorized");
  }
  const { grant, prompt } = execution;
  return service.run(
    execution,
    async (ctx) => {
      const { source, sessionId, turnId } = grant;
      if (grant.exp <= Math.floor(Date.now() / 1000)) fail("unauthorized");
      if (grant.spaceId !== ctx.space.id || (source !== "turn" && source !== "hook"))
        fail("forbidden");
      const call: CliCall = {
        ...input,
        action,
        source,
        sessionId: sessionId ?? "",
        turnId: turnId ?? "",
        prompt,
      };
      return deliver(ctx, call);
    },
    { existingOnly: true },
  );
}
