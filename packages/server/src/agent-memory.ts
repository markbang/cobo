import { isDeepStrictEqual } from "node:util";
import { BotId, type MemoryEntry } from "@cobo/protocol";
import { and, desc, eq } from "drizzle-orm";
import {
  changeMemory,
  emptyMemory,
  parseState,
  safeMemoryText,
  type MemoryOp,
  type MemoryState,
} from "../../cobo-cli/platform-mod/tools/memory-state";
import { outputFilter } from "./cohub/output";
import { assistants, bots } from "./db";
import { fail, parse } from "./errors";
import type { Feed } from "./feed";
import type { Workspace } from "./service";
import { updateSpaceJson, updateSpaceText } from "./space-fs";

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

const decode = (value: unknown) => parseState(JSON.stringify(value));

type Scope = string | undefined;
const forgotten = new WeakMap<Feed, Map<Scope, string[]>>();

export function memorySnapshot({ feed, botId }: Workspace) {
  return new Map(
    [undefined, botId].map((scope) => [
      scope,
      {
        entries: feed.memoryEntries.filter((entry) => entry.botId === scope),
        forgotten: forgotten.get(feed)?.get(scope) ?? [],
      },
    ]),
  );
}

function visible(
  state: MemoryState,
  scope: string | undefined,
  clean: ReturnType<typeof outputFilter>,
) {
  return state.entries
    .filter(
      ({ id, text }) =>
        safeMemoryText(text) && clean(text) === text && clean(id, "product-id") === id,
    )
    .map(({ id, text, updatedAt }) => ({ id, text, updatedAt, ...(scope && { botId: scope }) }));
}

async function load(ctx: Workspace, initialize: boolean): Promise<MemoryEntry[]> {
  const ids = scopes(ctx);
  const clean = outputFilter(ctx.db, ctx.userId);
  const entries: MemoryEntry[] = [];
  const tombstones = new Map<Scope, string[]>();
  function project(state: MemoryState, scope: Scope) {
    tombstones.set(scope, state.forgotten);
    return visible(state, scope, clean);
  }
  for (let i = 0; i < ids.length; i += 4) {
    const groups = await Promise.all(
      ids.slice(i, i + 4).map(async (scope) => {
        const path = pathFor(scope);
        const { files } = ctx.space;
        if (initialize) {
          const result = await updateSpaceText(files, path, (current) =>
            current ? null : `${JSON.stringify(emptyMemory(), null, 2)}\n`,
          );
          if (result.status === "conflict") fail("conflict");
          if (result.status === "unchanged" && result.value !== null)
            return project(parseState(result.value), scope);
        }
        // An SDK batch outlives an individual abort. Drain scheduled reads before
        // disposing the adapter, and don't start another batch during shutdown.
        ctx.signal.throwIfAborted();
        const file = await files.read(path);
        if (!file) fail("unavailable");
        return project(parseState(file.content), scope);
      }),
    );
    entries.push(...groups.flat());
  }
  forgotten.set(ctx.feed, tombstones);
  return entries;
}

export function readAgentMemory(ctx: Workspace): Promise<MemoryEntry[]> {
  return load(ctx, false);
}

// Background passes outlive the request lock. Publish reads in order so a slower
// refresh can never roll the feed back past an edit or forget.
const pending = new WeakMap<Feed, Promise<void>>();
async function ordered(feed: Feed, work: () => Promise<void>) {
  const previous = pending.get(feed) ?? Promise.resolve();
  const job = previous.then(work, work);
  pending.set(feed, job);
  try {
    await job;
  } finally {
    if (pending.get(feed) === job) pending.delete(feed);
  }
}

export function initializeAgentMemory(ctx: Workspace): Promise<void> {
  return ordered(ctx.feed, async () => ctx.feed.setMemory(await load(ctx, true)));
}

export function refreshAgentMemory(ctx: Workspace): Promise<void> {
  return ordered(ctx.feed, async () => ctx.feed.setMemory(await readAgentMemory(ctx)));
}

export function changeAgentMemory(
  ctx: Workspace,
  scope: string | undefined,
  op: MemoryOp,
  explicit: boolean,
  guard?: (entries: MemoryEntry[], forgotten: string[]) => boolean,
): Promise<void> {
  return ordered(ctx.feed, async () => {
    if (!scopes(ctx).includes(scope) || (scope !== undefined && scope !== ctx.botId))
      fail("forbidden");
    if (!explicit && (op.action === "edit" || op.action === "forget")) fail("forbidden");
    const clean = outputFilter(ctx.db, ctx.userId);
    if (op.id !== undefined && clean(op.id, "product-id") !== op.id) fail("invalid_request");
    if (op.text !== undefined && (!safeMemoryText(op.text) || clean(op.text) !== op.text))
      fail("invalid_request");
    const path = pathFor(scope);
    const { files } = ctx.space;
    const result = await updateSpaceJson(files, path, decode, (current) => {
      if (!current) fail("unavailable");
      if (guard && !guard(visible(current, scope, clean), current.forgotten)) return null;
      if (op.action === "edit" || op.action === "forget") {
        const target = visible(current, scope, clean).find((entry) => entry.id === op.id);
        if (!target) fail("not_found");
        const seen = ctx.feed.memoryEntries.find(
          (entry) => entry.botId === scope && entry.id === op.id,
        );
        if (!isDeepStrictEqual(seen, target)) fail("conflict");
      }
      try {
        const next = changeMemory(current, op, explicit);
        return next === current ? null : next;
      } catch {
        fail("invalid_request");
      }
    });
    if (result.status === "conflict") fail("conflict");
    ctx.signal.throwIfAborted();
    const file = await files.read(path);
    if (!file) fail("unavailable");
    const saved = parseState(file.content);
    forgotten.get(ctx.feed)?.set(scope, saved.forgotten);
    ctx.feed.setMemoryScope(scope, visible(saved, scope, clean));
    if (!isDeepStrictEqual(saved, result.value)) fail("conflict");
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
      if (text.length > remaining) continue;
      texts.push(text);
      remaining -= text.length;
      if (texts.length === 8) break;
    }
    return texts;
  }
  return { shared: recent(), personal: recent(ctx.botId) };
}
