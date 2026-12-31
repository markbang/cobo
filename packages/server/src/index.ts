import {
  CreateLoop,
  InteractionAction,
  ProductId,
  SaveMemory,
  SendMessage,
  UpdateLoop,
  UpdatePreferences,
} from "@cobo/protocol";
import { and, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { openArtifact } from "./artifacts";
import { readViewer, updatePreferences } from "./auth";
import { callback } from "./callbacks";
import { MemoryFiles } from "./cohub/fake";
import { notifications } from "./db";
import { demoArtifacts } from "./demo-artifacts";
import { filesChanged } from "./demo-loops";
import { body, errorResponse, fail, parse, unwrap } from "./errors";
import { runLoop } from "./loop-runs";
import { createLoop, updateLoop, webhookConfig } from "./loops";
import { Service, type Environment, type Workspace } from "./service";
import { updateMemory } from "./space-fs";
import { addMessage, send } from "./thread";
import { acceptWebhook } from "./webhooks";

const rawMessage = SendMessage.extend({ text: z.string() });

async function memory(ctx: Workspace, id?: string, text?: string) {
  const entryId = id ?? crypto.randomUUID();
  const updatedAt = Date.now();
  let found = false;
  const entries = unwrap(
    await updateMemory(ctx.space.files, (items) => {
      const index = items.findIndex((entry) => entry.id === entryId);
      found = index >= 0;
      if (!id && text) return [...items, { id: entryId, text, updatedAt }];
      if (!found) return items;
      return text ? items.with(index, { id: entryId, text, updatedAt }) : items.toSpliced(index, 1);
    }),
  );
  if (id && !found) fail("not_found");
  ctx.feed.setMemory(entries);
  await filesChanged(ctx, ["memory/entries.json"]);
  return ctx.feed.snapshot();
}

export function createApiRuntime(env: Environment = process.env) {
  const service = new Service(env);
  const { auth } = service;
  const app = new Hono().basePath("/api");
  app.onError(errorResponse);
  app.notFound((c) => c.json({ error: "not_found" }, 404));
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.route("/auth", auth.routes);
  app.post("/webhooks/triggers/:triggerId", async (c) => {
    await acceptWebhook(service, c.req.raw, parse(ProductId, c.req.param("triggerId")));
    return c.json({ ok: true }, 202);
  });
  app.post("/internal/agent/:route", async (c) =>
    c.json(await callback(service, c.req.raw, c.req.param("route"))),
  );

  function product(work: (ctx: Workspace, c: Context) => unknown) {
    return async (c: Context) => {
      const req = c.req.raw;
      const source = req.headers.get("origin");
      if ((source && source !== auth.origin) || req.headers.get("sec-fetch-site") === "cross-site")
        fail("forbidden");
      const principal = await auth.readPrincipal(req);
      if (!principal) fail("unauthorized");
      const value = await service.run(principal, (ctx) => work(ctx, c));
      return value instanceof Response ? value : c.json(value);
    };
  }
  const id = (c: Context) => parse(ProductId, c.req.param("id"));
  app.get(
    "/workbench",
    product((ctx) => ctx.feed.snapshot()),
  );
  app.get(
    "/events",
    product(({ feed }, c) => feed.subscribe(c.req.raw, () => auth.hasSession(c.req.raw))),
  );
  app.post(
    "/messages",
    product(async (ctx, c) => {
      const input = await body(c.req.raw, rawMessage);
      const { text } = parse(SendMessage, input);
      if (
        auth.mode === "dev" &&
        ctx.space.files instanceof MemoryFiles &&
        (input.text === "交付物" || input.text === "Deliverables")
      ) {
        addMessage(ctx, "user", [{ type: "markdown", text }]);
        await demoArtifacts(ctx, readViewer(ctx.db, ctx.userId).preferences.locale);
        return ctx.feed.snapshot();
      }
      return send(ctx, text);
    }),
  );
  app.post(
    "/interactions",
    product(async (ctx, c) => send(ctx, await body(c.req.raw, InteractionAction))),
  );
  app.get(
    "/artifacts/:id",
    product((ctx, c) => openArtifact(ctx, id(c), c.req.raw)),
  );
  app.get(
    "/artifacts/:id/preview",
    product((ctx, c) => openArtifact(ctx, id(c), c.req.raw, true)),
  );
  app.patch(
    "/preferences",
    product(async ({ db, userId, feed }, c) => {
      updatePreferences(db, userId, await body(c.req.raw, UpdatePreferences));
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
  app.post(
    "/memory",
    product(async (ctx, c) => memory(ctx, undefined, (await body(c.req.raw, SaveMemory)).text)),
  );
  app.put(
    "/memory/:id",
    product(async (ctx, c) => memory(ctx, id(c), (await body(c.req.raw, SaveMemory)).text)),
  );
  app.delete(
    "/memory/:id",
    product((ctx, c) => memory(ctx, id(c))),
  );
  app.post(
    "/loops",
    product(async (ctx, c) => {
      await createLoop(ctx, await body(c.req.raw, CreateLoop));
      return ctx.feed.publish();
    }),
  );
  app.post(
    "/loops/:id/run",
    product((ctx, c) => runLoop(ctx, id(c))),
  );
  app.post(
    "/loops/:id/webhook",
    product((ctx, c) => webhookConfig(ctx, id(c))),
  );
  app.patch(
    "/loops/:id",
    product(async (ctx, c) => {
      await updateLoop(ctx, id(c), (await body(c.req.raw, UpdateLoop)).enabled);
      return ctx.feed.publish();
    }),
  );
  return { app, service, close: () => service.close() };
}

export function createApi(env: Environment = process.env) {
  return createApiRuntime(env).app;
}
