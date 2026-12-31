import { randomBytes } from "node:crypto";
import { ArtifactOpen, type MessagePart } from "@cobo/protocol";
import { and, eq, inArray, type SQL } from "drizzle-orm";
import { artifactHash, verifiedArtifact } from "./artifact-stream";
import { deliveryMime } from "./cohub/delivery";
import { outputFilter } from "./cohub/output";
import { artifacts, messages } from "./db";
import { fail, parse } from "./errors";
import type { Workspace } from "./service";
import { isDeliverablePath } from "./space-fs";
import { forBot } from "./team";
import { addMessage, cardFor } from "./thread";

const images = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const code = new Set([
  "text/plain",
  "application/json",
  "text/javascript",
  "application/javascript",
  "text/typescript",
  "application/typescript",
  "text/css",
  "text/x-python",
  "text/x-shellscript",
  "text/csv",
  "application/yaml",
  "text/yaml",
  "application/toml",
  "application/sql",
]);

function previewKind(mime: string) {
  if (images.has(mime)) return "image";
  if (code.has(mime)) return "code";
  if (mime === "text/markdown" || mime === "text/x-markdown") return "markdown";
  if (mime === "text/html") return "html";
  fail("invalid_request");
}

function imageMatches(mime: string, prefix: Buffer) {
  const signature = prefix.toString("latin1");
  switch (mime) {
    case "image/png":
      return signature.startsWith("\x89PNG\r\n\x1a\n");
    case "image/jpeg":
      return signature.startsWith("\xff\xd8\xff");
    case "image/gif":
      return /^GIF8[79]a/.test(signature);
    case "image/webp":
      return signature.startsWith("RIFF") && signature.endsWith("WEBP");
    default:
      return false;
  }
}

export function registerAgentArtifact(
  ctx: Workspace,
  turnId: string,
  path: string,
  attach: (card: MessagePart) => void,
) {
  const name = path.split("/").at(-1)!;
  if (outputFilter(ctx.db, ctx.userId, turnId)(name) !== name) fail("invalid_request");
  return registerArtifact(ctx, turnId, path, deliveryMime(name), attach);
}

export async function registerArtifact(
  ctx: Workspace,
  turnId: string,
  path: string,
  mime: string,
  attach: (card: MessagePart) => void = (card) => addMessage(ctx, "assistant", [card], turnId),
) {
  if (forBot(ctx, ctx.botId).mainSessionId !== ctx.mainSessionId) fail("forbidden");
  const title = path.split("/").at(-1)!;
  if (!isDeliverablePath(path, ctx.botId) || title.length > 256) fail("invalid_request");
  const hash = await artifactHash(ctx, path, turnId);
  const id = randomBytes(16).toString("base64url");
  return () => {
    if (ctx.feed.integration === "agent" && registration(ctx, turnId, eq(artifacts.path, path)))
      return;
    ctx.db
      .insert(artifacts)
      .values({
        userId: ctx.userId,
        botId: ctx.botId,
        id,
        cohubSpaceId: ctx.space.id,
        path,
        mime,
        hash,
      })
      .run();
    attach({
      type: "interaction",
      blockId: `file-${id}`,
      spec: {
        version: 1,
        fallback: title,
        component: { kind: "artifact", artifactId: id, title },
      },
    });
  };
}

function ownedArtifacts(ctx: Workspace) {
  return and(
    eq(artifacts.userId, ctx.userId),
    eq(artifacts.botId, ctx.botId),
    eq(artifacts.cohubSpaceId, ctx.space.id),
  );
}

function registration(ctx: Workspace, turnId: string, match: SQL) {
  const origins = ctx.db
    .select({ item: messages.itemJson })
    .from(messages)
    .where(
      and(
        eq(messages.userId, ctx.userId),
        eq(messages.botId, ctx.botId),
        eq(messages.cohubSessionId, ctx.mainSessionId),
        eq(messages.cohubTurnId, turnId),
      ),
    )
    .all();
  const ids: string[] = [];
  for (const { item } of origins) {
    if (item.role !== "assistant" || item.status !== "complete") continue;
    for (const part of item.parts) {
      if (part.type !== "interaction") continue;
      const file = part.spec.component;
      if (file.kind === "artifact" && part.blockId === `file-${file.artifactId}`)
        ids.push(file.artifactId);
    }
  }
  const rows = ctx.db
    .select({ id: artifacts.id, path: artifacts.path })
    .from(artifacts)
    .where(and(ownedArtifacts(ctx), inArray(artifacts.id, ids), match))
    .limit(2)
    .all();
  if (rows.length > 1) fail("conflict");
  if (rows[0] && isDeliverablePath(rows[0].path, ctx.botId)) return rows[0].id;
}

export function registeredArtifactId(ctx: Workspace, turnId: string, path: string, mime: string) {
  const match = and(eq(artifacts.path, path), eq(artifacts.mime, mime))!;
  return registration(ctx, turnId, match) ?? fail("not_found");
}

export function isTurnArtifact(ctx: Workspace, turnId: string, artifactId: string) {
  return registration(ctx, turnId, eq(artifacts.id, artifactId)) === artifactId;
}

export async function openArtifact(ctx: Workspace, id: string, request: Request, preview = false) {
  const query = new URL(request.url).searchParams;
  if (query.size !== 2) fail("invalid_request");
  const { messageId, blockId } = parse(ArtifactOpen, {
    messageId: query.get("messageId"),
    blockId: query.get("blockId"),
    type: "artifact.open",
    artifactId: id,
  });
  const { component } = cardFor(ctx, messageId, blockId);
  if (component.kind !== "artifact" || component.artifactId !== id) fail("not_found");
  const row = ctx.db
    .select()
    .from(artifacts)
    .where(and(ownedArtifacts(ctx), eq(artifacts.id, id)))
    .get();
  if (!row || !isDeliverablePath(row.path, ctx.botId)) fail("not_found");
  const mime = row.mime.toLowerCase();
  const kind = preview ? previewKind(mime) : undefined;
  const limit = preview ? (kind === "image" ? 12 : 2) * 1024 * 1024 : undefined;
  return verifiedArtifact(ctx, row, request, limit, (prefix) => {
    const headers = new Headers({
      "Content-Security-Policy":
        "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; sandbox",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "private, no-store",
    });
    if (kind) {
      if (kind === "image" && !imageMatches(mime, prefix)) fail("invalid_request");
      headers.set("X-Cobo-Preview", kind);
      headers.set("Content-Type", kind === "image" ? mime : "text/plain; charset=utf-8");
      headers.set("Content-Disposition", "inline");
    } else {
      const filename = encodeURIComponent(row.path.split("/").at(-1)!).replace(
        /[()'*]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16)}`,
      );
      const safe =
        ["text/plain", "text/markdown", "application/json"].includes(mime) ||
        imageMatches(mime, prefix);
      headers.set("Content-Type", safe ? mime : "application/octet-stream");
      headers.set("Content-Disposition", `attachment; filename*=UTF-8''${filename}`);
    }
    return headers;
  });
}
