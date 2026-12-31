import { createHash } from "node:crypto";
import { ArtifactOpen } from "@cobo/protocol";
import { and, eq } from "drizzle-orm";
import { artifacts } from "./db";
import { fail, parse } from "./errors";
import type { Workspace } from "./service";
import { isDeliverablePath } from "./space-fs";
import { addMessage, cardFor } from "./thread";

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function registerArtifact(ctx: Workspace, turnId: string, path: string, mime: string) {
  const title = path.split("/").at(-1)!;
  if (!isDeliverablePath(path) || title.length > 256) fail("invalid_request");
  const bytes = await ctx.space.readBytes(path);
  if (!bytes) fail("not_found");
  const hash = digest(bytes);
  const id = crypto.randomUUID();
  return () => {
    ctx.db
      .insert(artifacts)
      .values({ userId: ctx.userId, id, cohubSpaceId: ctx.space.id, path, mime, hash })
      .run();
    addMessage(
      ctx,
      "assistant",
      [
        {
          type: "interaction",
          blockId: `file-${id}`,
          spec: {
            version: 1,
            fallback: title,
            component: { kind: "artifact", artifactId: id, title },
          },
        },
      ],
      turnId,
    );
  };
}

export async function download(ctx: Workspace, id: string, query: Record<string, string>) {
  const { messageId, blockId } = parse(ArtifactOpen, {
    ...query,
    type: "artifact.open",
    artifactId: id,
  });
  const { component } = cardFor(ctx, messageId, blockId);
  if (component.kind !== "artifact" || component.artifactId !== id) fail("not_found");
  const row = ctx.db
    .select()
    .from(artifacts)
    .where(
      and(
        eq(artifacts.userId, ctx.userId),
        eq(artifacts.cohubSpaceId, ctx.space.id),
        eq(artifacts.id, id),
      ),
    )
    .get();
  if (!row || !isDeliverablePath(row.path)) fail("not_found");
  const bytes = await ctx.space.readBytes(row.path);
  if (!bytes) fail("not_found");
  if (row.hash !== digest(bytes)) fail("conflict");
  const filename = encodeURIComponent(row.path.split("/").at(-1)!).replaceAll("'", "%27");
  return new Response(bytes.slice(), {
    headers: {
      "Content-Type": row.mime,
      "Content-Disposition": `attachment; filename*=UTF-8''${filename}`,
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}
