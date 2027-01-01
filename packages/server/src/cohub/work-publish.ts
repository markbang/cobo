import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { BotId, WorkCard, workLabel, workSlug } from "@cobo/protocol";
import type { AppRecord, AppsApi, CohubClient } from "@neta-art/cohub";
import { z } from "zod";
import { fail, parse } from "../errors";
import type { WorkInput } from "./types";
import { workEntry } from "./work-entry";

type Space = ReturnType<CohubClient["space"]>;

function safeName(name: string) {
  return (
    /^[\p{L}\p{N}\p{M}_()+. -]+$/u.test(name) &&
    !/^[. ]|[. ]$|\.\./.test(name.normalize("NFKC")) &&
    !/^(?:node_modules|agents\.md|bot\.json|id_rsa|id_ed25519|credentials?|secrets?)(?:\.|$)|\.(?:env|pem|key|p12|pfx|sqlite3?|db)$/i.test(
      name,
    )
  );
}

async function checkTarget(files: Space["files"], { targetType, targetRef }: WorkInput) {
  if (targetType === "port") {
    if (targetRef !== "3000" && targetRef !== "5173") fail("invalid_request");
    return;
  }
  const parts = targetRef.split("/");
  if (
    (targetType !== "file" && targetType !== "directory") ||
    parts[0] !== "bots" ||
    !BotId.safeParse(parts[1]).success ||
    parts[2] !== "deliverables" ||
    !z.uuidv4().safeParse(parts[3]).success ||
    parts.length < 5 ||
    parts.length > 20 ||
    !parts.slice(4).every(safeName)
  )
    fail("invalid_request");

  // Check each ancestor before descending. A symlink inside the output tree isn't a deliverable.
  const signal = AbortSignal.timeout(15_000);
  let path = "";
  for (const part of parts) {
    path = path ? `${path}/${part}` : part;
    const entry = await files.stat(path, { signal });
    const file = path === targetRef && targetType === "file";
    if (
      entry?.path !== path ||
      entry.type !== (file ? "file" : "dir") ||
      (file && !(entry.size > 0))
    )
      fail("invalid_request");
  }
  if (targetType === "file") return;

  const directories = [targetRef];
  let index = false;
  let remaining = 4096;
  for (const dir of directories) {
    let cursor: string | undefined;
    do {
      const page = await files.list(dir, { pagination: true, cursor, signal });
      if (
        page.path !== dir ||
        (page.truncated && !page.nextCursor) ||
        (page.nextCursor && !page.entries.length)
      )
        fail("invalid_request");
      for (const entry of page.entries) {
        if (--remaining < 0 || !safeName(entry.name) || entry.path !== `${dir}/${entry.name}`)
          fail("invalid_request");
        if (entry.type === "dir") directories.push(entry.path);
        else if (entry.type !== "file") fail("invalid_request");
        else if (entry.path === `${targetRef}/index.html` && entry.size > 0) index = true;
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }
  if (!index) fail("invalid_request");
}

async function ensureWorkspaceSlug(space: Space, user: string) {
  const current = await space.get();
  if (current.id !== space.id || current.userUuid !== user || current.accessLevel === "minimal")
    fail("forbidden");
  if (current.slug !== null) return;
  const slug = `cobo-${randomBytes(6).toString("hex")}`;
  const { space: updated } = await space.update({ slug });
  if (updated.id !== space.id || updated.userUuid !== user || updated.slug !== slug)
    fail("conflict");
  const verified = await space.get();
  if (verified.id !== space.id || verified.userUuid !== user || verified.slug !== slug)
    fail("conflict");
}

const publishing = new Map<string, Promise<void>>();

export async function publishWork(
  apps: AppsApi,
  space: Space,
  user: string,
  input: WorkInput,
  ownsWork?: (workId: string) => boolean,
): Promise<WorkCard> {
  parse(workSlug, input.slug);
  await checkTarget(space.files, input);
  const key = JSON.stringify([user, space.id]);
  const previous = publishing.get(key);
  const { promise, resolve } = Promise.withResolvers<void>();
  publishing.set(key, promise);
  try {
    await previous;
    return await publishVersion(apps, space, user, input, ownsWork);
  } finally {
    resolve();
    if (publishing.get(key) === promise) publishing.delete(key);
  }
}

async function publishVersion(
  apps: AppsApi,
  space: Space,
  user: string,
  input: WorkInput,
  ownsWork?: (workId: string) => boolean,
): Promise<WorkCard> {
  const { slug, targetRef, targetType } = input;
  const title = parse(WorkCard.shape.title, workLabel(input.title, 120));
  const subtitle = parse(WorkCard.shape.subtitle, input.subtitle && workLabel(input.subtitle, 240));

  function checkOwner(app: AppRecord, id?: string) {
    if (
      !WorkCard.shape.workId.safeParse(app.id).success ||
      (id && app.id !== id) ||
      app.spaceId !== space.id ||
      app.userUuid !== user ||
      app.slug !== slug ||
      app.status !== "published" ||
      app.appScopes?.length !== 0 ||
      app.allowedViewerScopes?.length
    )
      fail("forbidden");
  }

  const { apps: list } = await apps.listBySpace(space.id);
  const matches = list.filter((app) => app.slug === slug);
  if (matches.length > 1) fail("conflict");
  const [existing] = matches;
  if (existing) {
    checkOwner(existing);
    if (
      !existing.currentVersionId ||
      !Number.isSafeInteger(existing.latestVersion) ||
      existing.latestVersion < 1
    )
      fail("forbidden");
    // Ports lack a Bot-scoped path. A prior delivery to this member must attest ownership.
    if (existing.targetType === "port" || targetType === "port") {
      if (!ownsWork?.(existing.id)) fail("forbidden");
    } else if (!existing.targetRef.startsWith(`bots/${targetRef.split("/")[1]}/deliverables/`))
      fail("forbidden");
  }
  const visibility = parse(
    WorkCard.shape.visibility,
    input.visibility ?? (existing ? existing.visibility : "space"),
  );
  const initialVisibility = existing?.visibility === "space" ? "space" : visibility;
  const hideCohubBar = input.hideHeader ?? existing?.meta?.presentation?.hideCohubBar ?? false;
  const fields = {
    targetType,
    targetRef,
    appScopes: [],
    allowedViewerScopes: [],
    meta: { title, ...(subtitle && { description: subtitle }), presentation: { hideCohubBar } },
  };

  function checkTargetApp(app: AppRecord, expectedId?: string, access = initialVisibility) {
    checkOwner(app, expectedId);
    if (app.targetType !== targetType || app.targetRef !== targetRef || app.visibility !== access)
      fail("conflict");
  }

  await ensureWorkspaceSlug(space, user);
  let published: AppRecord;
  if (existing) {
    const { app: updated } = await apps.update(existing.id, {
      ...fields,
      ...(visibility === "space" && { visibility }),
    });
    checkTargetApp(updated, existing.id);
    if (updated.currentVersionId !== existing.currentVersionId) fail("conflict");
    const { app, version } = await apps.publishVersion(existing.id);
    checkTargetApp(app, existing.id);
    if (
      version.appId !== existing.id ||
      version.id !== app.currentVersionId ||
      version.id === existing.currentVersionId ||
      version.version !== app.latestVersion ||
      version.version <= existing.latestVersion ||
      version.targetType !== targetType ||
      version.targetRef !== targetRef ||
      (version.assetKey && app.assetKey && version.assetKey !== app.assetKey)
    )
      fail("conflict");
    published = { ...app, assetKey: version.assetKey ?? app.assetKey };
  } else {
    const { app } = await apps.create({
      spaceId: space.id,
      slug,
      status: "published",
      visibility,
      ...fields,
    });
    checkTargetApp(app);
    published = app;
  }

  if (
    !published.currentVersionId ||
    !Number.isSafeInteger(published.latestVersion) ||
    published.latestVersion < 1
  )
    fail("unavailable");

  // Only retry the read: create/publishVersion already committed and are not idempotent.
  const deadline = AbortSignal.timeout(12_000);
  const expired = new Promise<never>((_, reject) => {
    deadline.addEventListener("abort", () => reject(deadline.reason), { once: true });
  });
  async function readReady(access: WorkCard["visibility"]) {
    for (let attempt = 0; ; attempt++) {
      deadline.throwIfAborted();
      const detail = await Promise.race([apps.get(published.id), expired]);
      const { app, content, version } = detail;
      checkOwner(app, published.id);
      if (
        detail.space.id !== space.id ||
        detail.space.userUuid !== user ||
        detail.owner.userUuid !== user ||
        detail.publisher.userUuid !== user
      )
        fail("forbidden");
      if (app.latestVersion > published.latestVersion) fail("conflict");
      if (
        app.latestVersion < published.latestVersion ||
        !content ||
        (!app.assetKey && targetType !== "port")
      ) {
        await delay(Math.min(250 * 2 ** attempt, 2_000), undefined, { signal: deadline });
        continue;
      }
      checkTargetApp(app, published.id, access);
      if (
        app.currentVersionId !== published.currentVersionId ||
        app.latestVersion !== published.latestVersion ||
        (version &&
          (version.id !== app.currentVersionId || version.version !== app.latestVersion)) ||
        (published.assetKey && app.assetKey !== published.assetKey) ||
        content.targetType !== targetType ||
        (content.kind === "port" ? content.port !== targetRef : content.path !== targetRef)
      )
        fail("conflict");
      return workEntry(detail) ?? fail("unavailable");
    }
  }

  let entry = await readReady(initialVisibility);
  // Only an explicit change can widen access, after verifying the replacement in private.
  if (initialVisibility !== visibility) {
    const { app } = await apps.update(published.id, { visibility });
    checkTargetApp(app, published.id, visibility);
    if (app.currentVersionId !== published.currentVersionId) fail("conflict");
    entry = await readReady(visibility);
  }
  return {
    kind: "work",
    workId: published.id,
    title,
    ...(subtitle && { subtitle }),
    workType: entry.workType,
    visibility,
  };
}
