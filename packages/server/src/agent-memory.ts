import { isDeepStrictEqual } from "node:util";
import { BotId, type MemoryEntry } from "@cobo/protocol";
import { HttpError } from "@neta-art/cohub";
import { and, desc, eq } from "drizzle-orm";
import {
  changeMemory,
  emptyMemory,
  parseState,
  safeMemoryText,
  type MemoryOp,
  type MemoryState,
} from "../../cobo-cli/platform-mod/tools/memory-state";
import type { SpaceText } from "./cohub";
import { assistants, bots } from "./db";
import { fail, parse } from "./errors";
import type { Feed } from "./feed";
import type { Workspace } from "./service";
import { updateSpaceText } from "./space-fs";

function scopes({ feed, db, userId, space, botId, mainSessionId, memorySessionId }: Workspace) {
  if (feed.integration !== "agent" || feed.userId !== userId || feed.db !== db) fail("forbidden");
  const rows = db
    .select({ slug: bots.slug, main: bots.mainSessionId, memory: bots.memorySessionId })
    .from(bots)
    .innerJoin(assistants, eq(assistants.userId, bots.userId))
    .where(
      and(
        eq(bots.userId, userId),
        eq(assistants.cohubSpaceId, space.id),
        eq(assistants.spaceState, "ready"),
      ),
    )
    .orderBy(desc(bots.isPrimary), bots.createdAt, bots.slug)
    .all();
  const owner = rows.find((row) => row.slug === botId);
  if (!owner || owner.main !== mainSessionId || !owner.memory || owner.memory !== memorySessionId)
    fail("forbidden");
  return [undefined, ...rows.map(({ slug }) => parse(BotId, slug))];
}

function pathFor(scope?: string) {
  return scope === undefined ? "memory/cobo.json" : `bots/${scope}/memory/cobo.json`;
}

function decode(source: string | null): MemoryState | null {
  if (source === null) return null;
  try {
    return parseState(source);
  } catch {
    return null;
  }
}

type Scope = string | undefined;
type ScopeSnapshot = { entries: MemoryEntry[]; forgotten: string[] };
const forgotten = new WeakMap<Feed, Map<Scope, string[]>>();

export function memorySnapshot({ feed, botId }: Workspace) {
  const snapshot = new Map<Scope, ScopeSnapshot>();
  for (const scope of [undefined, botId]) {
    const hashes = forgotten.get(feed)?.get(scope);
    if (!hashes) continue;
    snapshot.set(scope, {
      entries: feed.memoryEntries.filter((entry) => entry.botId === scope),
      forgotten: hashes,
    });
  }
  return snapshot;
}

function visible(state: MemoryState, scope: Scope) {
  return state.entries.map(({ id, text, updatedAt }) => ({
    id,
    text,
    updatedAt,
    ...(scope && { botId: scope }),
  }));
}

type Preflight = {
  paths: string[];
  verify: (files: ReadonlyMap<string, SpaceText | null>) => Promise<{ repaired: boolean }>;
};

async function load(ctx: Workspace, initialize: boolean, preflight?: Preflight): Promise<void> {
  const ids = scopes(ctx);
  const entries: MemoryEntry[] = [];
  const tombstones = new Map<Scope, string[]>();
  function project(source: string | null, scope: Scope) {
    const state = decode(source);
    if (!state) return [];
    tombstones.set(scope, state.forgotten);
    return visible(state, scope);
  }
  const paths = preflight?.paths ?? [];
  const checked = new Map<string, SpaceText | null>();
  for (let i = 0; i < Math.max(ids.length, paths.length); i += 4) {
    ctx.signal.throwIfAborted();
    const reads = await Promise.allSettled([
      ...paths.slice(i, i + 4).map(async (path) => {
        checked.set(path, await ctx.space.files.read(path));
      }),
      ...ids.slice(i, i + 4).map(async (scope) => {
        const path = pathFor(scope);
        const { files } = ctx.space;
        if (initialize) {
          const result = await updateSpaceText(files, path, (current) =>
            current ? null : `${JSON.stringify(emptyMemory(), null, 2)}\n`,
          );
          if (result.status === "conflict") fail("conflict");
          if (result.status === "unchanged") return project(result.value, scope);
        }
        // An SDK batch outlives an individual abort. Drain scheduled reads before
        // disposing the adapter, and don't start another batch during shutdown.
        ctx.signal.throwIfAborted();
        const file = await files.read(path);
        return project(file?.content ?? null, scope);
      }),
    ]);
    for (const read of reads) {
      if (
        read.status === "rejected" &&
        read.reason instanceof HttpError &&
        read.reason.status === 403
      )
        throw read.reason;
    }
    for (const read of reads) {
      if (read.status === "rejected") throw read.reason;
      if (read.value) entries.push(...read.value);
    }
  }
  // Drain all reads before repairs. A repair can race an external memory edit.
  ctx.signal.throwIfAborted();
  if (preflight && (await preflight.verify(checked)).repaired) return load(ctx, false);
  forgotten.set(ctx.feed, tombstones);
  ctx.feed.setMemory(
    entries,
    ids.filter((scope) => !tombstones.has(scope)).map((scope) => scope ?? "shared"),
  );
}

// Background passes outlive the request lock. Publish reads in order so a slower
// refresh can never roll the feed back past an edit or forget.
const pending = new WeakMap<Feed, Promise<unknown>>();
async function ordered<T>(feed: Feed, work: () => Promise<T>) {
  const previous = pending.get(feed) ?? Promise.resolve();
  const job = previous.then(work, work);
  pending.set(feed, job);
  try {
    return await job;
  } finally {
    if (pending.get(feed) === job) pending.delete(feed);
  }
}

export function initializeAgentMemory(ctx: Workspace): Promise<void> {
  return ordered(ctx.feed, () => load(ctx, true));
}

export function refreshAgentMemory(ctx: Workspace, preflight?: Preflight): Promise<void> {
  return ordered(ctx.feed, () => load(ctx, false, preflight));
}

export function changeAgentMemory(
  ctx: Workspace,
  scope: string | undefined,
  op: MemoryOp,
  explicit: boolean,
  expected?: ScopeSnapshot,
): Promise<boolean> {
  return ordered(ctx.feed, async () => {
    if (!scopes(ctx).includes(scope) || (scope !== undefined && scope !== ctx.botId))
      fail("forbidden");
    if (!explicit && op.action === "forget") fail("forbidden");
    if (!explicit && op.action === "edit" && (!expected || scope !== ctx.botId)) fail("forbidden");
    if (op.text !== undefined && !safeMemoryText(op.text)) fail("invalid_request");
    const path = pathFor(scope);
    const { files } = ctx.space;
    const tombstones = forgotten.get(ctx.feed);
    if (!explicit && !tombstones?.has(scope)) return false;
    function checked(source: string | null) {
      const state = decode(source);
      if (state) return state;
      tombstones?.delete(scope);
      ctx.feed.setMemoryScope(scope, null);
      fail("unavailable");
    }
    // Validate the raw file on every MVCC attempt, before re-encoding can hide an oversized file.
    const result = await updateSpaceText(files, path, (file) => {
      const current = checked(file?.content ?? null);
      if (expected) {
        // Recheck every MVCC attempt. Only additions tolerate a concurrent append.
        const entries = visible(current, scope);
        const compare =
          op.action === "remember" ? entries.slice(0, expected.entries.length) : entries;
        if (
          !isDeepStrictEqual(expected.entries, compare) ||
          !isDeepStrictEqual(expected.forgotten, current.forgotten)
        )
          return null;
      }
      if (op.action === "edit" || op.action === "forget") {
        const target = visible(current, scope).find((entry) => entry.id === op.id);
        if (!target) fail("not_found");
        const seen = ctx.feed.memoryEntries.find(
          (entry) => entry.botId === scope && entry.id === op.id,
        );
        if (!isDeepStrictEqual(seen, target)) fail("conflict");
      }
      try {
        const next = changeMemory(current, op, explicit);
        return next === current ? null : `${JSON.stringify(next, null, 2)}\n`;
      } catch {
        fail("invalid_request");
      }
    });
    if (result.status === "conflict") fail("conflict");
    ctx.signal.throwIfAborted();
    const file = await files.read(path);
    const saved = checked(file?.content ?? null);
    tombstones?.set(scope, saved.forgotten);
    ctx.feed.setMemoryScope(scope, visible(saved, scope));
    if (!isDeepStrictEqual(saved, decode(result.value))) fail("conflict");
    return result.status === "written";
  });
}

export function coreMemory(ctx: Workspace): { shared: string[]; personal: string[] } {
  scopes(ctx);
  function recent(scope?: string) {
    let remaining = 2048;
    const texts: string[] = [];
    const entries = ctx.feed.memoryEntries
      .filter((entry) => entry.botId === scope)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    for (const { text } of entries) {
      if (text.length > remaining || !safeMemoryText(text)) continue;
      texts.push(text);
      remaining -= text.length;
      if (texts.length === 8) break;
    }
    return texts;
  }
  return { shared: recent(), personal: recent(ctx.botId) };
}
