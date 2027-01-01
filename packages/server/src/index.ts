import {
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
import { and, eq, inArray } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { changeAgentMemory, refreshAgentMemory } from "./agent-memory";
import { openArtifact } from "./artifacts";
import { readViewer, updatePreferences } from "./auth";
import { callback } from "./callbacks";
import { agentWebhook, setupAutomation } from "./cli/automation";
import { cliCallback } from "./cli/router";
import { MemoryFiles } from "./cohub/fake";
import { outputFilter } from "./cohub/output";
import { artifacts, loops, messages, notifications, workers } from "./db";
import { demoArtifacts } from "./demo-artifacts";
import { filesChanged } from "./demo-loops";
import { body, errorResponse, fail, parse, unwrap } from "./errors";
import { expireLoopRuns, runLoop } from "./loop-runs";
import { createLoop, stopFailedSchedules, updateLoop, webhookConfig } from "./loops";
import { recheckFile } from "./recheck";
import { Service, type Environment, type RunOptions, type Workspace } from "./service";
import { memoryPath, updateMemory } from "./space-fs";
import { createBot, ensureTeam, forBot, updateBot } from "./team";
import { addMessage, cardFor, send } from "./thread";
import { acceptWebhook } from "./webhooks";
import { openWork, openWorkContent } from "./work-route";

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

function publicFields(ctx: Workspace, values: object) {
  const clean = outputFilter(ctx.db, ctx.userId);
  for (const value of Object.values(values)) {
    if (typeof value === "string" && clean(value) !== value) fail("invalid_request");
  }
}

async function memory(ctx: Workspace, scope: string | undefined, id?: string, text?: string) {
  if (scope) ctx = forBot(ctx, scope);
  if (ctx.feed.integration === "agent") {
    await changeAgentMemory(
      ctx,
      scope,
      { action: !id ? "remember" : text ? "edit" : "forget", id, text },
      true,
    );
    return ctx.feed.snapshot();
  }
  publicFields(ctx, { text });
  const entryId = id ?? crypto.randomUUID();
  const updatedAt = Date.now();
  let found = false;
  const entries = unwrap(
    await updateMemory(
      ctx.space.files,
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
    options: RunOptions & { sameOrigin?: boolean; agentConsent?: boolean } = {},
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
      const value = await service.run(principal, (ctx) => work(ctx, c), options);
      return value instanceof Response ? value : c.json(value);
    };
  }
  async function prepareAgent(ctx: Workspace, allowFollowup = false) {
    if (auth.integration !== "agent") return;
    if (!ctx.space.prepareAgent) fail("forbidden");
    const state = ctx.feed.snapshot();
    const active = state.thread.filter((item) => item.status === "streaming");
    if (!allowFollowup && active.some((item) => item.botId === ctx.botId)) fail("conflict");
    const busy =
      !!active.length ||
      (allowFollowup &&
        (state.bots?.some((bot) => bot.status === "working") ||
          !!ctx.db
            .select({ id: workers.id })
            .from(workers)
            .where(
              and(
                eq(workers.userId, ctx.userId),
                eq(workers.cohubSpaceId, ctx.space.id),
                inArray(workers.status, ["running", "reported"]),
              ),
            )
            .get()));
    await ctx.space.prepareAgent(
      ctx.mainSessionId,
      env.COBO_PLATFORM_MOD_SPACE_ID!.trim(),
      busy,
      allowFollowup || undefined,
    );
    if (allowFollowup && busy) {
      expireLoopRuns(ctx);
      await stopFailedSchedules(ctx);
    } else await setupAutomation(ctx);
    await refreshAgentMemory(ctx);
  }
  const agentOptions = { agentConsent: auth.integration === "agent" };
  async function submit(ctx: Workspace, c: Context, input: string | InteractionAction) {
    if (auth.integration === "agent") {
      if (typeof input !== "string") cardFor(ctx, input.messageId, input.blockId);
      await prepareAgent(ctx, true);
    } else {
      if (c.req.header("x-cobo-allow-agent") !== undefined) fail("conflict");
      if (auth.direct) await ctx.space.checkSession(ctx.mainSessionId);
    }
    return send(ctx, input);
  }
  const id = (c: Context) => parse(ProductId, c.req.param("id"));
  const slug = (c: Context) => parse(BotId, c.req.param("slug"));
  app.get(
    "/workbench",
    product((ctx) => ctx.feed.snapshot(), { refreshMemory: true }),
  );
  app.post(
    "/bots",
    product(async (ctx, c) => {
      const input = await body(c.req.raw, CreateBot);
      publicFields(ctx, input);
      return createBot(ctx, input);
    }),
  );
  app.patch(
    "/bots/:slug",
    product(async (ctx, c) => {
      const input = await body(c.req.raw, UpdateBot);
      publicFields(ctx, input);
      return updateBot(ctx, slug(c), input);
    }),
  );
  app.get(
    "/events",
    product(({ feed }, c) => feed.subscribe(c.req.raw, () => auth.hasSession(c.req.raw))),
  );
  app.post(
    "/messages",
    product(async (ctx, c) => {
      const input = await body(c.req.raw, rawMessage);
      const { text, botId } = parse(SendMessage, input);
      ctx = forBot(ctx, botId ?? "cos");
      if (
        ctx.botId === "cos" &&
        auth.mode === "dev" &&
        ctx.space.files instanceof MemoryFiles &&
        (input.text === "交付物" || input.text === "Deliverables")
      ) {
        addMessage(ctx, "user", [{ type: "markdown", text }]);
        await demoArtifacts(ctx, readViewer(ctx.db, ctx.userId).preferences.locale);
        return ctx.feed.snapshot();
      }
      return submit(ctx, c, text);
    }, agentOptions),
  );
  app.post(
    "/interactions",
    product(async (ctx, c) => {
      const action = await body(c.req.raw, InteractionAction);
      return submit(owner(ctx, messages, action.messageId), c, action);
    }, agentOptions),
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
        async (ctx, c) =>
          memory(ctx, scope(c), undefined, (await body(c.req.raw, SaveMemory)).text),
        memoryOptions,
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
      publicFields(ctx, { title: input.title });
      const bot = forBot(ctx, input.botId ?? "cos");
      await prepareAgent(bot);
      await createLoop(bot, input);
      return ctx.feed.publish();
    }, agentOptions),
  );
  app.post(
    "/loops/:id/run",
    product(async (ctx, c) => {
      const bot = owner(ctx, loops, id(c));
      await prepareAgent(bot);
      return runLoop(bot, id(c));
    }, agentOptions),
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
      const bot = owner(ctx, loops, id(c));
      const { enabled } = await body(c.req.raw, UpdateLoop);
      if (enabled) await prepareAgent(bot);
      await updateLoop(bot, id(c), enabled);
      return ctx.feed.publish();
    }, agentOptions),
  );
  return runtime;
}

export function createApi(env: Environment = process.env) {
  return createApiRuntime(env).app;
}
