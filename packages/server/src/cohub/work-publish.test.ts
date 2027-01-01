import { afterEach, expect, test } from "bun:test";
import { createCohubClient, type AppRecord, type CohubClient } from "@neta-art/cohub";
import { FakeCohubAdapter } from "./fake";
import { SdkCohubAdapter } from "./sdk";
import type { WorkInput } from "./types";

const spaceId = crypto.randomUUID();
const userUuid = crypto.randomUUID();
const id = crypto.randomUUID();
const output = `bots/cos/deliverables/${crypto.randomUUID()}`;
const input: WorkInput = {
  slug: "sunrise",
  targetType: "file",
  targetRef: `${output}/day.html`,
  title: "日出",
};
const clients: CohubClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
});

function offline() {
  const calls: string[] = [];
  const changes: Record<string, unknown>[] = [];
  const state = {
    current: undefined as AppRecord | undefined,
    slug: "studio" as string | null,
    slugChanges: [] as unknown[],
    badSlugReadback: false,
    pending: 0,
    reads: 0,
    patch: {} as Partial<AppRecord>,
    badPath: "",
    nested: "main.js",
    versionMismatch: false,
    unsafeEntry: false,
  };
  function version(app: AppRecord) {
    return {
      id: app.currentVersionId,
      version: app.latestVersion,
      appId: id,
      assetKey: app.assetKey,
      targetRef: app.targetRef,
      targetType: app.targetType,
      contentKind: "web",
    };
  }
  function publish(app: AppRecord) {
    const latestVersion = app.latestVersion + 1;
    const hash = latestVersion.toString().padStart(12, "a");
    const assetKey =
      app.targetType === "port" ? null : `w/${spaceId}/${app.slug}/${hash}/content/index.html`;
    state.current = { ...app, latestVersion, currentVersionId: crypto.randomUUID(), assetKey };
    return Response.json({ app: state.current, version: version(state.current) });
  }
  async function respond(url: string, options: RequestInit) {
    expect(new Headers(options.headers).get("authorization")).toBe("Bearer offline");
    const { pathname, searchParams } = new URL(url);
    const method = options.method ?? "GET";
    const body = options.body && JSON.parse(String(options.body));
    if (pathname === `/api/spaces/${spaceId}`) {
      if (method === "PATCH") {
        state.slugChanges.push(body);
        if (!state.badSlugReadback) state.slug = body.slug;
        return Response.json({ space: { id: spaceId, userUuid, slug: body.slug } });
      }
      return Response.json({ id: spaceId, userUuid, slug: state.slug });
    }
    const path = searchParams.get("path")!;
    if (pathname === `/api/spaces/${spaceId}/fs/stat`)
      return Response.json({
        path,
        size: 42,
        type: state.badPath === path ? "symlink" : path === input.targetRef ? "file" : "dir",
      });
    if (pathname === `/api/spaces/${spaceId}/fs/tree`) {
      const page = path.endsWith("/assets") ? [state.nested] : ["index.html", "assets"];
      return Response.json({
        path,
        truncated: false,
        nextCursor: null,
        entries: page.map((name) => ({
          name,
          type: name === "assets" ? "dir" : "file",
          size: 42,
          path: `${path}/${name}`,
        })),
      });
    }
    calls.push(method);
    if (body) changes.push(body);
    const { current } = state;
    switch (`${method} ${pathname}`) {
      case `GET /api/apps/space/${spaceId}`:
        return Response.json({ apps: current ? [current] : [] });
      case "POST /api/apps":
        return publish({ id, userUuid, latestVersion: 0, ...body });
      case `PATCH /api/apps/${id}`:
        state.current = { ...current, ...body };
        return Response.json({ app: state.current });
      case `POST /api/apps/${id}/versions`:
        return publish(current!);
      case `GET /api/apps/${id}`: {
        const pending = ++state.reads <= state.pending;
        const app = { ...current!, ...(pending && { assetKey: null }), ...state.patch };
        const { targetType, targetRef } = app;
        const content =
          targetType === "port"
            ? {
                kind: "port",
                targetType,
                port: targetRef,
                url: `https://s-${spaceId}-${targetRef}.cohub.live/`,
              }
            : {
                kind: "web",
                targetType,
                path: targetRef,
                url: state.unsafeEntry
                  ? "https://unexpected.invalid/"
                  : `https://works.cohub.live/${app.assetKey}`,
              };
        return Response.json({
          app,
          space: { id: spaceId, slug: state.slug, userUuid },
          owner: { userUuid, username: "alex" },
          publisher: { userUuid },
          content: pending ? null : content,
          ...(state.versionMismatch && { version: { ...version(app), id: crypto.randomUUID() } }),
        });
      }
      default:
        throw new Error(`Unexpected SDK request: ${pathname}`);
    }
  }
  const client = createCohubClient({
    baseUrl: "https://offline.invalid",
    getAccessToken: () => "offline",
    fetch: respond as typeof fetch,
  });
  clients.push(client);
  const adapter = new SdkCohubAdapter(userUuid, client);
  async function send(patch: Partial<WorkInput> = {}, ownsWork?: (workId: string) => boolean) {
    const space = await adapter.getSpace(spaceId);
    return space.publishWork!({ ...input, ...patch }, ownsWork);
  }
  return { state, calls, changes, send };
}

test("publishes only once and waits for a trusted current artifact before returning bounded labels and identity", async () => {
  const { send, state, calls, changes } = offline();
  state.pending = 1;
  const title = "🌅".repeat(119) + "…";
  const subtitle = "图".repeat(239) + "…";
  const card = await send({
    visibility: "public",
    title: "🌅".repeat(121),
    subtitle: "图".repeat(241),
    hideHeader: true,
  });
  expect(card).toEqual({
    kind: "work",
    workId: id,
    title,
    subtitle,
    workType: "web",
    visibility: "public",
  });
  expect(state.slugChanges).toBeEmpty();
  expect(calls).toEqual(["GET", "POST", "GET", "GET"]);
  expect(changes).toEqual([
    {
      spaceId,
      slug: input.slug,
      targetType: "file",
      targetRef: input.targetRef,
      visibility: "public",
      status: "published",
      appScopes: [],
      allowedViewerScopes: [],
      meta: { title, description: subtitle, presentation: { hideCohubBar: true } },
    },
  ]);
});

test("new work defaults to space; omitted visibility on a revision preserves an explicit public choice", async () => {
  const { send, changes } = offline();
  expect((await send()).visibility).toBe("space");
  expect(changes[0].visibility).toBe("space");
  await send({ visibility: "public" });
  expect((await send()).visibility).toBe("public");
});

test("concurrent first publications serialize listing through readback and initialize the slug once", async () => {
  const { send, state, calls } = offline();
  state.slug = null;
  state.pending = 1;
  const port = { targetType: "port", targetRef: "5173" } as const;
  await Promise.all([send(port, () => true), send(port, () => true)]);
  expect(state.slugChanges).toHaveLength(1);
  expect(state.current?.latestVersion).toBe(2);
  expect(calls).toEqual(["GET", "POST", "GET", "GET", "GET", "PATCH", "POST", "GET"]);
});

test("failed publication releases its workspace for the next member", async () => {
  const { send, state } = offline();
  await send();
  const blocked = send({ targetType: "port", targetRef: "3000" });
  const next = send();
  await expect(blocked).rejects.toThrow("forbidden");
  expect((await next).visibility).toBe("space");
  expect(state.current?.latestVersion).toBe(2);
});

test("initializes a missing workspace slug once, only on its own space, without changing access", async () => {
  const { send, state } = offline();
  state.slug = null;
  await send();
  await send();
  expect(state.slugChanges).toEqual([{ slug: expect.stringMatching(/^cobo-[a-f0-9]{12}$/) }]);

  const mismatch = offline();
  mismatch.state.slug = null;
  mismatch.state.badSlugReadback = true;
  await expect(mismatch.send()).rejects.toThrow("conflict");
  expect(mismatch.changes).toBeEmpty();
});

test("same slug publishes a new directory version under the same ID and keeps private access", async () => {
  const { send, state, calls, changes } = offline();
  await send({ visibility: "space", hideHeader: true });
  const targetRef = `bots/cos/deliverables/${crypto.randomUUID()}/site`;
  const updated = await send({ targetType: "directory", targetRef });
  expect(updated).toMatchObject({ workId: id, visibility: "space", workType: "web" });
  expect(state.current).toMatchObject({
    latestVersion: 2,
    targetType: "directory",
    targetRef,
    appScopes: [],
    allowedViewerScopes: [],
  });
  expect(state.current?.meta?.presentation?.hideCohubBar).toBeTrue();
  expect(calls.slice(3)).toEqual(["GET", "PATCH", "POST", "GET"]);
  expect(changes[1]).not.toHaveProperty("slug");
  expect(await send({ visibility: "public" })).toHaveProperty("visibility", "public");
  expect(calls.slice(7)).toEqual(["GET", "PATCH", "POST", "GET", "PATCH", "GET"]);
  expect(changes.at(-1)).toEqual({ visibility: "public" });
});

test("a live port has a published version without a static key", async () => {
  const { send } = offline();
  const card = await send({ targetType: "port", targetRef: "5173" });
  expect(card).toMatchObject({ workId: id, workType: "web" });
});

test("a port update requires this member's prior delivery when a target lacks a Bot path", async () => {
  const { send, calls } = offline();
  const port = { targetType: "port", targetRef: "5173" } as const;
  await send();
  await expect(send(port)).rejects.toThrow("forbidden");
  await expect(send(port, () => false)).rejects.toThrow("forbidden");
  expect(calls).not.toContain("PATCH");
  const card = await send(port, (workId) => workId === id);
  expect(card.workId).toBe(id);
  await expect(send()).rejects.toThrow("forbidden");
});

test("rejects unrelated paths, private files, symlinks, non-files and unsafe directories before publication", async () => {
  const { send, state, calls } = offline();
  for (const targetRef of [
    ".",
    "/workspace",
    "AGENTS.md",
    output,
    `${output}/../day.html`,
    `${output}/.env`,
    `${output}/dir`,
  ])
    await expect(send({ targetRef })).rejects.toThrow("invalid_request");
  await expect(send({ targetType: "port", targetRef: "8080" })).rejects.toThrow("invalid_request");
  state.badPath = output;
  await expect(send()).rejects.toThrow("invalid_request");
  state.badPath = "";
  state.nested = "credentials.json";
  await expect(send({ targetType: "directory", targetRef: `${output}/site` })).rejects.toThrow(
    "invalid_request",
  );
  expect(calls).toEqual([]);
});

test("never edits an unrelated, disabled or privileged app with the same slug", async () => {
  const { send, state, calls } = offline();
  await send();
  const original = state.current!;
  for (const patch of [
    { userUuid: "other" },
    { spaceId: "other" },
    { status: "disabled" },
    { currentVersionId: null },
    { targetRef: input.targetRef.replace("bots/cos/", "bots/pm/") },
    { targetRef: "unrelated/index.html" },
    { appScopes: ["file.view"] },
  ] as const) {
    state.current = { ...original, ...patch } as AppRecord;
    await expect(send()).rejects.toThrow("forbidden");
  }
  expect(calls).not.toContain("PATCH");
});

test("refuses mismatched ownership, target, access and version evidence after publishing", async () => {
  const { send, state } = offline();
  state.patch = { spaceId: "other" };
  await expect(send()).rejects.toThrow("forbidden");
  state.patch = { visibility: "public" };
  await expect(send()).rejects.toThrow("conflict");
  state.patch = { targetRef: "wrong.html" };
  await expect(send()).rejects.toThrow("conflict");
  state.patch = { currentVersionId: crypto.randomUUID() };
  await expect(send()).rejects.toThrow("conflict");
  state.patch = {};
  state.versionMismatch = true;
  await expect(send()).rejects.toThrow("conflict");
});

test("an untrusted replacement never results in a card or widening the old private app", async () => {
  const { state, send } = offline();
  await send({ visibility: "space" });
  state.unsafeEntry = true;
  await expect(send({ visibility: "public" })).rejects.toThrow("unavailable");
  expect(state.current?.visibility).toBe("space");
});

test("offline space publishes a deterministic card through the same adapter method", async () => {
  const fake = new FakeCohubAdapter("demo");
  const space = await fake.createSpace({ origin: "https://offline.invalid", modSpaceId: "mod" });
  const first = await space.publishWork!(input);
  expect(first).toMatchObject({ kind: "work", title: input.title, workType: "text" });
  expect(await space.publishWork!(input)).toEqual(first);
});
