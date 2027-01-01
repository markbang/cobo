import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AppCreateInput,
  AppRecord,
  AppResolveResponse,
  SessionFileRecord,
} from "@neta-art/cohub";
import { createApiRuntime } from "../src";
import { fakePublish } from "../src/cohub/fake-works";

export type WorkStep = { title: string; subtitle: string };

// Exercise the real login and return path without an external identity provider or shared dev DB.
if (import.meta.main) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null, { status: 503 }),
  });
  const { app } = createApiRuntime({
    NODE_ENV: "test",
    COBO_AUTH_MODE: "dev",
    COBO_ORIGIN: server.url.origin,
    COBO_DB_PATH: ":memory:",
  });
  const card = fakePublish({
    slug: "poem",
    targetType: "file",
    targetRef: "poem.txt",
    title: "晨光",
    visibility: "space",
  });
  server.reload({ fetch: app.fetch });
  console.log(`${server.url.origin}/w/${card.workId}`);
}

type Turn = { id: string; sequence: number; userText: string };
type Run = (args: string[]) => Promise<{ workId: string; messageId: string; blockId: string }>;

const counter = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><title>Counter</title>
<style>body { margin: 0 } main { display: grid; place-content: center; text-align: center; min-height: 100dvh; gap: 1rem; font: 3rem system-ui } button { padding: 1rem 2rem; font-size: 1.5rem }</style>
<main><output>0</output><button type="button">+1</button></main>
<script>
  document.documentElement.lang = new URL(location.href).searchParams.get('lang') || 'und';
  const total = document.querySelector('output');
  document.querySelector('button').onclick = () => total.value = Number(total.value) + 1;
</script></html>`;

export function workFixture(
  workspace: string,
  space: { id: string; userUuid: string },
  files: SessionFileRecord[],
  origin: string,
) {
  const owner = {
    userUuid: space.userUuid,
    username: "alice",
    displayName: "Alice",
    avatarUrl: null,
  };
  const json = Response.json;
  const memberId = crypto.randomUUID();
  let app: AppRecord | undefined;
  let output: string;

  function detail(record: AppRecord): AppResolveResponse {
    return {
      app: record,
      owner,
      publisher: owner,
      publicUrl: null,
      space: { ...space, slug: "desk", name: "Desk" },
      content: record.assetKey
        ? {
            kind: "web",
            targetType: "file",
            path: record.targetRef,
            url: `https://works.cohub.live/${record.assetKey}`,
          }
        : null,
    };
  }

  return {
    async deliver({ title, subtitle }: WorkStep, turn: Turn, run: Run) {
      const { outputDir } = JSON.parse(turn.userText);
      assert.match(outputDir, /^bots\/cos\/deliverables\/[a-f0-9-]{36}$/);
      output = `${outputDir}/index.html`;
      mkdirSync(join(workspace, outputDir), { recursive: true });
      writeFileSync(join(workspace, output), counter, { flag: "wx" });
      const stamp = new Date().toISOString();
      files.push({
        path: output,
        kinds: ["write"],
        lastKind: "write",
        changeCount: 1,
        firstChangedAt: stamp,
        lastChangedAt: stamp,
        lastTurnId: turn.id,
        lastTurnSequence: turn.sequence,
      });
      const receipt = await run([
        "work",
        "counter",
        "--file",
        output,
        "--title",
        title,
        "--subtitle",
        subtitle,
        "--visibility",
        "public",
      ]);
      assert.ok(app && receipt.workId === app.id && receipt.messageId && receipt.blockId);
      await run(["say", `[Counter](${origin}/w/${app.id}?view=wide#start) /w/alice/desk/counter`]);
      return receipt;
    },
    async handle(req: Request, execution: boolean) {
      const { pathname } = new URL(req.url);
      const auth = req.headers.get("authorization");
      const viewer = auth === "Bearer fixture-alice";
      assert.ok(!req.headers.has("cookie"));
      if (pathname === `/api/apps/space/${space.id}`) {
        assert.ok(execution);
        return json({ apps: app ? [app] : [] });
      }
      if (pathname === "/api/apps") {
        assert.ok(execution && !app);
        assert.equal(req.method, "POST");
        const input: AppCreateInput = await req.json();
        assert.equal(input.spaceId, space.id);
        assert.equal(input.targetType, "file");
        assert.equal(input.targetRef, output);
        assert.equal(input.slug, "counter");
        assert.equal(input.visibility, "public");
        assert.deepEqual(input.appScopes ?? [], []);
        const stamp = new Date().toISOString();
        app = {
          ...input,
          id: crypto.randomUUID(),
          userUuid: owner.userUuid,
          visibility: input.visibility,
          status: input.status ?? "published",
          meta: input.meta ?? null,
          assetKey: `w/${space.id}/${input.slug}/${randomBytes(6).toString("hex")}/content/index.html`,
          currentVersionId: crypto.randomUUID(),
          latestVersion: 1,
          appScopes: [],
          allowedViewerScopes: [],
          publishedAt: stamp,
          createdAt: stamp,
          updatedAt: stamp,
        };
        copyFileSync(join(workspace, output), join(workspace, "published.html"));
        return json({ app });
      }
      assert.ok(app);
      if (pathname === `/api/apps/${app.id}`) {
        assert.ok(execution || viewer);
        return json(detail(app));
      }
      assert.ok(execution || viewer || auth === null);
      if (
        pathname === `/api/apps/${app.id}/public` ||
        pathname === "/api/apps/by-slug/alice/desk/counter"
      )
        return json(detail(app));
      if (pathname === "/api/apps/by-slug/old-name/old-desk/counter")
        return json({ ...detail(app), redirectTo: "/alice/desk/w/counter" });
      const member =
        pathname === `/api/apps/${memberId}` || pathname === `/api/apps/${memberId}/public`;
      const slug = member
        ? "members"
        : /^\/api\/apps\/by-slug\/alice\/desk\/(members|denied|missing|empty|disabled|busy)$/.exec(
            pathname,
          )?.[1];
      assert.ok(slug, `Unexpected lookup: ${pathname}`);
      const error = (status: number) =>
        json({ code: "unavailable", message: "PRIVATE_ERROR" }, { status });
      if (slug === "busy") return error(503);
      if (slug === "missing") return error(404);
      const assetKey = app.assetKey!.replace("/counter/", `/${slug}/`);
      if (slug === "disabled") return json(detail({ ...app, slug, assetKey, status: "disabled" }));
      if (slug === "empty") return json(detail({ ...app, slug, assetKey: null }));
      if (!viewer || slug === "denied") return error(viewer ? 403 : 401);
      return json(detail({ ...app, id: memberId, slug, visibility: "space", assetKey }));
    },
  };
}
