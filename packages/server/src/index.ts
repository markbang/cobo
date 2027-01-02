import {
  AvatarSlot,
  BotId,
  CreateBot,
  CreateLoop,
  InteractionAction,
  ProductId,
  SaveMemory,
  SendMessage,
  UpdateBot,
  UpdateLoop,
  UpdatePreferences,
} from "@cobo/protocol";
import { HttpError } from "@neta-art/cohub";
import { and, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { changeAgentMemory, refreshAgentMemory } from "./agent-memory";
import { openArtifact } from "./artifacts";
import { readViewer, updatePreferences } from "./auth";
import { avatarPrincipal, avatarResponse, readAvatarBody } from "./avatar-http";
import { validateAvatar } from "./avatar-media";
import { clearAvatar, putAvatar, readAvatar } from "./avatar-store";
import { callback } from "./callbacks";
import { agentWebhook } from "./cli/automation";
import { publicContent } from "./cli/content";
import { cliCallback } from "./cli/router";
import { MemoryFiles } from "./cohub/fake";
import { createMember } from "./create-member";
import { artifacts, loops, messages, notifications } from "./db";
import { demoArtifacts } from "./demo-artifacts";
import { filesChanged } from "./demo-loops";
import { prepareMain, rotateMain } from "./epoch";
import { body, errorResponse, fail, parse, unwrap } from "./errors";
import { expireLoopRuns, runLoop } from "./loop-runs";
import { createLoop, updateLoop, webhookConfig } from "./loops";
import { recheckFile } from "./recheck";
import { Service, type Environment, type RunOptions, type Workspace } from "./service";
import { memoryPath, readMemory, updateMemory } from "./space-fs";
import { ensureTeam, forBot, updateBot } from "./team";
import { addMessage, cardFor, send } from "./thread";
import { acceptWebhook } from "./webhooks";
import { openWork, openWorkContent } from "./work-route";
import { acceptWrite, checkWriteKey, type Receipt } from "./write-receipts";

const rawMessage = SendMessage.extend({ text: z.string() });

function owner(
  ctx: Workspace,
  table: typeof messages | typeof loops | typeof artifacts,
  id: string,
) {
  const row = ctx.db
    .select({ botId: table.botId })
    .from(table)
    .where(and(eq(table.userId, ctx.userId), eq(table.id, id)))
    .get();
  if (!row) fail("not_found");
  return forBot(ctx, row.botId);
}

function publicFields(values: object) {
  for (const value of Object.values(values)) {
    if (typeof value === "string" && !publicContent(value)) fail("invalid_request");
  }
}

async function memory(
  ctx: Workspace,
  scope: string | undefined,
  id?: string,
  text?: string,
  receipt?: Receipt,
) {
  if (scope && id) ctx = forBot(ctx, scope);
  if (receipt?.pending) {
    if (ctx.feed.integration === "agent") await refreshAgentMemory(ctx);
    else ctx.feed.setMemoryScope(scope, unwrap(await readMemory(ctx.space.files, scope)));
    if (
      !ctx.feed.memoryEntries.some((entry) => entry.botId === scope && entry.id === receipt.pending)
    )
      fail("unavailable");
    receipt.complete();
    return ctx.feed.snapshot();
  }
  const entryId = id ?? crypto.randomUUID();
  let files = ctx.space.files;
  if (receipt) {
    const source = files;
    files = {
      read: (path, signal) => source.read(path, signal),
      async write(input) {
        receipt.reserve(entryId);
        try {
          await source.write(input);
        } catch (error) {
          // Only an explicit MVCC rejection proves the write did not land.
          if (error instanceof HttpError && error.status === 409) receipt.release();
          throw error;
        }
      },
    };
  }
  if (ctx.feed.integration === "agent") {
    const written = await changeAgentMemory(
      receipt ? { ...ctx, space: { ...ctx.space, files } } : ctx,
      scope,
      { action: !id ? "remember" : text ? "edit" : "forget", id: receipt ? entryId : id, text },
      true,
    );
    if (!written) receipt?.reserve(entryId);
    receipt?.complete();
    return ctx.feed.snapshot();
  }
  publicFields({ text });
  const updatedAt = Date.now();
  let found = false;
  const entries = unwrap(
    await updateMemory(
      files,
      (items) => {
        const index = items.findIndex((entry) => entry.id === entryId);
        found = index >= 0;
        if (!id && text) return [...items, { id: entryId, text, updatedAt }];
        if (!found) return items;
        return text
          ? items.with(index, { id: entryId, text, updatedAt })
          : items.toSpliced(index, 1);
      },
      scope,
    ),
  );
  if (id && !found) fail("not_found");
  receipt?.complete();
  ctx.feed.setMemoryScope(scope, entries);
  await filesChanged(ctx, [memoryPath(scope)]);
  return ctx.feed.snapshot();
}

export function createApiRuntime(env: Environment = process.env) {
  const service = new Service(env);
  const { auth } = service;
  const app = new Hono()
    .get("/w/*", (c) => openWork(c.req.raw, auth, env.COHUB_BASE_URL))
    .basePath("/api");
  app.onError(errorResponse);
  app.notFound((c) => c.json({ error: "not_found" }, 404));
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.route("/auth", auth.routes);
  app.get("/works/:id/content", (c) => openWorkContent(c.req.raw, auth, env.COHUB_BASE_URL));

  function product(
    work: (ctx: Workspace, c: Context) => unknown,
    options: RunOptions & { sameOrigin?: boolean; agentConsent?: boolean; keyed?: boolean } = {},
  ) {
    return async (c: Context) => {
      const req = c.req.raw;
      const source = req.headers.get("origin");
      const site = req.headers.get("sec-fetch-site");
      if ((source && source !== auth.origin) || site === "cross-site") fail("forbidden");
      if (
        (options.existingOnly || options.sameOrigin || options.agentConsent) &&
        (source !== auth.origin || (site && site !== "same-origin"))
      )
        fail("forbidden");
      const principal = await auth.readPrincipal(req);
      if (!principal) fail("unauthorized");
      if (options.agentConsent && req.headers.get("x-cobo-allow-agent") !== principal.userId)
        fail("forbidden");
      if (options.agentConsent === false && req.headers.has("x-cobo-allow-agent")) fail("conflict");
      checkWriteKey(req, principal.userId, !!options.keyed);
      const value = await service.run(principal, (ctx) => work(ctx, c), options);
      return value instanceof Response ? value : c.json(value);
    };
  }
  const agentOptions = { agentConsent: auth.integration === "agent" };
  const keyed = { ...agentOptions, keyed: true };
  async function submit(ctx: Workspace, input: string | InteractionAction, receipt?: Receipt) {
    if (auth.integration === "agent") {
      if (typeof input !== "string") cardFor(ctx, input.messageId, input.blockId);
      ctx = await prepareMain(ctx, true);
    } else if (auth.direct) await ctx.space.checkSession(ctx.mainSessionId);
    return send(ctx, input, receipt);
  }
  const id = (c: Context) => parse(ProductId, c.req.param("id"));
  const slug = (c: Context) => parse(BotId, c.req.param("slug"));
  app.get(
    "/workbench",
    product((ctx) => ctx.feed.snapshot(), { refreshMemory: true }),
  );
  app.post(
    "/bots",
    product(
      async (ctx, c) => {
        const input = await body(c.req.raw, CreateBot);
        publicFields(input);
        return acceptWrite(
          ctx,
          c.req.raw,
          input,
          () => ctx,
          (workspace, receipt) => createMember(workspace, input, receipt),
        );
      },
      { keyed: true },
    ),
  );
  app.patch(
    "/bots/:slug",
    product(async (ctx, c) => {
      const input = await body(c.req.raw, UpdateBot);
      publicFields(input);
      return updateBot(ctx, slug(c), input);
    }),
  );
  app.get("/avatars/:id", async (c) => {
    const req = c.req.raw;
    const { userId } = await avatarPrincipal(auth, req);
    const media = readAvatar(service.db, userId, id(c));
    if (!media) fail("not_found");
    return avatarResponse(req, media);
  });
  let uploads = 0;
  const uploadsByViewer = new Map<string, number>();
  async function changeAvatar(c: Context) {
    const req = c.req.raw;
    const principal = await avatarPrincipal(auth, req);
    const botId = slug(c);
    const commit = async (apply: (bot: Workspace) => void) => {
      const state = await service.run(
        principal,
        (ctx) => {
          if (req.signal.aborted || !auth.hasSession(req)) fail("unauthorized");
          apply(forBot(ctx, botId));
          return ctx.feed.publish();
        },
        { existingOnly: auth.integration === "agent" },
      );
      return c.json(state);
    };
    if (req.method === "DELETE") {
      const slot = parse(AvatarSlot.optional(), c.req.param("slot"));
      return commit((bot) => clearAvatar(bot, slot));
    }
    const slot = parse(AvatarSlot, c.req.param("slot"));
    const { userId } = principal;
    const active = uploadsByViewer.get(userId) ?? 0;
    if (uploads >= 8 || active >= 4) fail("rate_limited");
    uploads++;
    uploadsByViewer.set(userId, active + 1);
    try {
      // Keep slow uploads and decoding outside the workspace's exclusive section.
      const upload = await readAvatarBody(req);
      const mime = await validateAvatar(slot, upload.mime, upload.bytes);
      return await commit((bot) => putAvatar(bot, slot, mime, upload.bytes));
    } finally {
      uploads--;
      const remaining = uploadsByViewer.get(userId)! - 1;
      if (remaining) uploadsByViewer.set(userId, remaining);
      else uploadsByViewer.delete(userId);
    }
  }
  app.put("/bots/:slug/avatar/:slot", changeAvatar);
  app.delete("/bots/:slug/avatar/:slot?", changeAvatar);
  app.get(
    "/events",
    product(({ feed }, c) => feed.subscribe(c.req.raw, () => auth.hasSession(c.req.raw))),
  );
  app.post(
    "/messages",
    product(async (ctx, c) => {
      const input = await body(c.req.raw, rawMessage);
      const { text, botId = "cos" } = parse(SendMessage, input);
      return acceptWrite(
        ctx,
        c.req.raw,
        { text, botId },
        () => forBot(ctx, botId),
        async (bot, receipt) => {
          if (
            botId === "cos" &&
            auth.mode === "dev" &&
            bot.space.files instanceof MemoryFiles &&
            (input.text === "交付物" || input.text === "Deliverables")
          ) {
            bot.db.transaction(() => {
              const item = addMessage(bot, "user", [{ type: "markdown", text }]);
              receipt?.message(item.id);
            });
            await demoArtifacts(bot, readViewer(bot.db, bot.userId).preferences.locale);
            return bot.feed.snapshot();
          }
          return submit(bot, text, receipt);
        },
      );
    }, keyed),
  );
  app.post(
    "/interactions",
    product(async (ctx, c) => {
      const action = await body(c.req.raw, InteractionAction);
      return acceptWrite(
        ctx,
        c.req.raw,
        action,
        () => owner(ctx, messages, action.messageId),
        (bot, receipt) => submit(bot, action, receipt),
      );
    }, keyed),
  );
  app.patch(
    "/preferences",
    product(async ({ db, userId, feed, space }, c) => {
      const patch = await body(c.req.raw, UpdatePreferences);
      updatePreferences(db, userId, patch);
      if (patch.locale && !auth.direct) await ensureTeam(db, userId, space);
      return feed.publish();
    }),
  );
  app.post(
    "/notifications/:id/read",
    product(({ db, userId, feed }, c) => {
      const row = db
        .update(notifications)
        .set({ readAt: Date.now() })
        .where(and(eq(notifications.userId, userId), eq(notifications.id, id(c))))
        .returning()
        .get();
      if (!row) fail("not_found");
      return feed.publish();
    }),
  );
  const runtime = { app, service, close: () => service.close() };
  if (auth.integration === "agent") {
    app.post(
      "/bots/:slug/reset-context",
      product(
        async (ctx, c) => {
          if (new URL(c.req.url).search) fail("invalid_request");
          await body(c.req.raw, z.strictObject({}));
          const bot = forBot(ctx, slug(c));
          expireLoopRuns(bot);
          await rotateMain(bot);
          return ctx.feed.publish();
        },
        { existingOnly: true, agentConsent: true },
      ),
    );
    app.post("/internal/cli/:action", async (c) =>
      c.json(await cliCallback(service, c.req.raw, c.req.param("action"), env)),
    );
    app.post(
      "/messages/:id/recheck",
      product(
        (ctx, c) => {
          if (new URL(c.req.url).search || c.req.raw.body) fail("invalid_request");
          return recheckFile(ctx, id(c));
        },
        { existingOnly: true },
      ),
    );
  }
  if (auth.integration === "direct") return runtime;
  app.get(
    "/artifacts/:id",
    product((ctx, c) => openArtifact(owner(ctx, artifacts, id(c)), id(c), c.req.raw)),
  );
  app.get(
    "/artifacts/:id/preview",
    product((ctx, c) => openArtifact(owner(ctx, artifacts, id(c)), id(c), c.req.raw, true)),
  );
  const memoryOptions = { sameOrigin: auth.integration === "agent" };
  for (const path of ["/memory", "/bots/:slug/memory"]) {
    const scope = (c: Context) => (path === "/memory" ? undefined : slug(c));
    app.post(
      path,
      product(
        async (ctx, c) => {
          const input = await body(c.req.raw, SaveMemory);
          const botId = scope(c);
          return acceptWrite(
            ctx,
            c.req.raw,
            input,
            () => (botId ? forBot(ctx, botId) : ctx),
            (bot, receipt) => memory(bot, botId, undefined, input.text, receipt),
          );
        },
        { ...memoryOptions, keyed: true },
      ),
    );
    app.put(
      `${path}/:id`,
      product(
        async (ctx, c) => memory(ctx, scope(c), id(c), (await body(c.req.raw, SaveMemory)).text),
        memoryOptions,
      ),
    );
    app.delete(
      `${path}/:id`,
      product((ctx, c) => memory(ctx, scope(c), id(c)), memoryOptions),
    );
  }
  const webhook = auth.integration === "agent" ? agentWebhook : acceptWebhook;
  app.post("/webhooks/triggers/:triggerId", async (c) => {
    await webhook(service, c.req.raw, parse(ProductId, c.req.param("triggerId")));
    return c.json({ ok: true }, 202);
  });
  if (auth.integration === "full") {
    app.post("/internal/agent/:route", async (c) =>
      c.json(await callback(service, c.req.raw, c.req.param("route"))),
    );
  }
  app.post(
    "/loops",
    product(async (ctx, c) => {
      const input = await body(c.req.raw, CreateLoop);
      publicFields({ title: input.title });
      const botId = input.botId ?? "cos";
      return acceptWrite(
        ctx,
        c.req.raw,
        { ...input, botId },
        () => forBot(ctx, botId),
        async (bot, receipt) => {
          if (receipt?.pending && input.trigger.kind === "schedule") fail("unavailable");
          await createLoop(await prepareMain(bot, false), input, receipt);
          return ctx.feed.publish();
        },
      );
    }, keyed),
  );
  app.post(
    "/loops/:id/run",
    product(async (ctx, c) => {
      const loopId = id(c);
      if (c.req.header("idempotency-key") && c.req.raw.body) fail("invalid_request");
      return acceptWrite(
        ctx,
        c.req.raw,
        null,
        () => owner(ctx, loops, loopId),
        async (bot, receipt) => {
          if (receipt?.pending) fail("unavailable");
          return runLoop(await prepareMain(bot, false), loopId, undefined, receipt);
        },
      );
    }, keyed),
  );
  app.post(
    "/loops/:id/webhook",
    product((ctx, c) => webhookConfig(owner(ctx, loops, id(c)), id(c)), {
      existingOnly: auth.integration === "agent",
    }),
  );
  app.patch(
    "/loops/:id",
    product(async (ctx, c) => {
      let bot = owner(ctx, loops, id(c));
      const { enabled } = await body(c.req.raw, UpdateLoop);
      if (enabled) bot = await prepareMain(bot, false);
      await updateLoop(bot, id(c), enabled);
      return ctx.feed.publish();
    }, agentOptions),
  );
  return runtime;
}

export function createApi(env: Environment = process.env) {
  return createApiRuntime(env).app;
}
