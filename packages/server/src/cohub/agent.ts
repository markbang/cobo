import { ProductId } from "@cobo/protocol";
import {
  HttpError,
  SETTLED_TURN_STATUSES,
  type CohubClient,
  type SessionTurnResponse,
} from "@neta-art/cohub";
import { z } from "zod";
import { fail } from "../errors";
import { verifyNative } from "./native";
import { getMainSession, MainSessionFault, requireUnarchived } from "./session-fault";
import { sourceText } from "./stream";
import type { AssistantSpace } from "./types";

type Space = ReturnType<CohubClient["space"]>;

const deltaMarker = "cobo-context-delta-v1";
// A busy workspace can confirm the mount, but cannot rerun setup.
export const contextDelta = new WeakMap<AssistantSpace, { mount: string; supported?: boolean }>();

async function mounted(space: Space, modSpaceId: string) {
  const { items } = await space.mods.list();
  const matches = items.filter(
    (item) =>
      item.mountSlug === "cobo" ||
      item.mountPath === "/mods/cobo" ||
      item.modSpaceId === modSpaceId,
  );
  if (!matches.length) return;
  const [mount] = matches;
  if (
    matches.length !== 1 ||
    mount.spaceId !== space.id ||
    !mount.enabled ||
    mount.mountSlug !== "cobo" ||
    mount.mountPath !== "/mods/cobo" ||
    mount.modSpaceId !== modSpaceId
  )
    fail("conflict");
  return mount;
}

async function idle(client: CohubClient, space: Space) {
  const { runs } = await client.tasks.list({ spaceId: space.id, status: "active", limit: 1 });
  if (runs.length) fail("conflict");
  let cursor: string | null = null;
  do {
    const { sessions, pageInfo } = await space.sessions.list({ cursor });
    if (sessions.some((item) => item.spaceId !== space.id || item.activeTurn)) fail("conflict");
    if (!pageInfo?.hasMore) break;
    if (!pageInfo.nextCursor || pageInfo.nextCursor === cursor) fail("unavailable");
    cursor = pageInfo.nextCursor;
  } while (cursor);
}

function verifyMain(
  session: SessionTurnResponse["session"],
  space: Space,
  user: string,
  sessionId: string,
) {
  if (session.id !== sessionId || session.spaceId !== space.id || session.userUuid !== user)
    fail("forbidden");
  requireUnarchived(session);
}

export async function checkScheduledTurns(
  space: Space,
  user: string,
  sessionId: string,
  prompts: ReadonlySet<string>,
) {
  const pending = new Map<string, SessionTurnResponse | undefined>();
  const target = space.session(sessionId);
  try {
    const { session } = await getMainSession(space, user, sessionId);
    verifyMain(session, space, user, sessionId);
    if (session.activeTurn) pending.set(session.activeTurn.id, undefined);
    // The index starts at the oldest turn. Read the tail for checks queued behind other work.
    const page = await target.turns.listPaginated({ limit: 50, direction: "older" });
    verifyMain(page.session, space, user, sessionId);
    if (page.session.activeTurn) pending.set(page.session.activeTurn.id, undefined);
    for (const turn of page.turns) {
      if (turn.sessionId !== sessionId) fail("forbidden");
      if (pending.has(turn.id) || !SETTLED_TURN_STATUSES.some((status) => status === turn.status))
        pending.set(turn.id, { session: page.session, turn });
    }
  } catch (error) {
    if (
      error instanceof MainSessionFault &&
      (error.reason === "missing" || error.reason === "archived")
    )
      return;
    throw error;
  }
  for (const [id, listed] of pending) {
    if (!ProductId.safeParse(id).success) fail("forbidden");
    const result = listed ?? (await target.turns.get(id));
    verifyNative(result, space, user, sessionId, id);
    const { turn } = result;
    if (SETTLED_TURN_STATUSES.some((status) => status === turn.status)) continue;
    if (!["queued", "running", "abort_requested", "suspended"].includes(turn.status))
      fail("unavailable");
    const text = turn.userContent && sourceText(turn);
    if (!text) fail("unavailable");
    if (prompts.has(text)) fail("conflict");
  }
}

export async function prepareAgent(
  client: CohubClient,
  space: Space,
  user: string,
  sessionId: string,
  modSpaceId: string,
  busy: boolean,
  allowFollowup = false,
) {
  const target = space.session(sessionId);
  // A message needs both reads even for a busy session. Drain both before any setup or rotation.
  const [main, mounts] = await Promise.allSettled([
    getMainSession(space, user, sessionId).then(({ session }) => {
      verifyMain(session, space, user, sessionId);
      return session;
    }),
    allowFollowup ? mounted(space, modSpaceId) : undefined,
  ]);
  // A denial outranks a transient error. Only surface a rotation fault after the mount gate.
  if (
    mounts.status === "rejected" &&
    mounts.reason instanceof HttpError &&
    mounts.reason.status === 403
  )
    throw mounts.reason;
  if (main.status === "rejected" && !(main.reason instanceof MainSessionFault)) throw main.reason;
  if (mounts.status === "rejected") throw mounts.reason;
  if (allowFollowup && busy && !mounts.value) fail("conflict");
  if (main.status === "rejected") throw main.reason;
  const session = main.value;
  if (session.activeTurn && !allowFollowup) fail("conflict");
  let mount = allowFollowup ? mounts.value : await mounted(space, modSpaceId);
  const identity = () =>
    typeof mount?.id === "string" &&
    mount.id.trim() &&
    (mount.updatedAt == null || typeof mount.updatedAt === "string")
      ? JSON.stringify([space.id, modSpaceId, mount.id, mount.updatedAt])
      : "";
  if (session.activeTurn || busy) {
    if (!mount) fail("conflict");
    if (session.activeTurn) {
      const { id } = session.activeTurn;
      if (!ProductId.safeParse(id).success) fail("forbidden");
      verifyNative(await target.turns.get(id), space, user, sessionId, id);
    }
    // A fresh probe can establish support; busy reuse needs the SDK's full mount identity.
    return { mount: mount.updatedAt === undefined ? "" : identity() };
  }
  if (!mount) {
    const files = client.space(modSpaceId).checkpoints.latest().files;
    const guide = await files.get("AGENTS.md");
    const instructions = await guide?.text();
    if (!instructions?.includes("cobo-delivery-v2") || !instructions.includes("cobo-delivery-v3"))
      fail("forbidden");
    if (!(await files.get(".agents/SYSTEM.md"))?.size) fail("forbidden");
    await idle(client, space);
    await space.mods.create({ mountSlug: "cobo", modSpaceId });
    mount = await mounted(space, modSpaceId);
    if (!mount) fail("unavailable");
  }
  try {
    return { mount: identity(), supported: await probe(client, space) };
  } catch (error) {
    console.error("cobo.agent_preflight_failed", "setup");
    throw error;
  }
}

const successfulCommand = z.looseObject({
  exitCode: z.literal(0),
  ok: z.literal(true).optional(),
  termination: z.looseObject({ reason: z.literal("exited"), exitCode: z.literal(0) }).nullish(),
});

const terminalHint = z.object({ id: z.string(), status: z.enum(["completed", "failed"]) });
const probeIntervals = [200, 200, 400, 800, 1600];

async function waitForProbe(client: CohubClient, space: Space, id: string) {
  const controller = new AbortController();
  const { signal } = controller;
  let wake = Promise.withResolvers<void>();
  let unsubscribe: (() => void) | undefined;
  let hinted = false;
  const deadline = performance.now() + 60_000;
  const timeout = setTimeout(() => {
    controller.abort();
    wake.resolve();
  }, 60_000);
  try {
    for (let attempt = 0; ; attempt++) {
      const { run } = await client.tasks.get(id, { signal });
      signal.throwIfAborted();
      if (
        performance.now() >= deadline ||
        run.id !== id ||
        run.spaceId !== space.id ||
        run.errorMessage
      )
        fail("unavailable");
      if (run.status === "completed") return run;
      if (run.status !== "pending" && run.status !== "running") fail("unavailable");

      // tasks.wait has a fixed poll interval. Wake the same serial read loop on a terminal hint.
      unsubscribe ??= space.on("task.updated", (event) => {
        if (hinted || event.type !== "task.updated") return;
        if (terminalHint.safeParse(event.payload.task).data?.id !== id) return;
        hinted = true;
        wake.resolve();
      });
      const timer = setTimeout(wake.resolve, probeIntervals[attempt] ?? 2_000);
      await wake.promise;
      clearTimeout(timer);
      signal.throwIfAborted();
      wake = Promise.withResolvers<void>();
    }
  } finally {
    clearTimeout(timeout);
    unsubscribe?.();
  }
}

async function probe(client: CohubClient, space: Space) {
  const { taskRunId } = await space.runCommand({
    // Cohub merges stdout and stderr. Only the capability check may emit output.
    command: [
      "{ test ! -e /mods/cobo/bin/cobo",
      ...["AGENTS.md", ".cohub/APPEND_SYSTEM.md", ".agents/skills/cobo-delivery/SKILL.md"].flatMap(
        (path) =>
          ["v2", "v3"].map(
            (version) => `command -p grep -Fq cobo-delivery-${version} /mods/cobo/${path}`,
          ),
      ),
      "test -r /mods/cobo/tools/cobo.ts",
      "command -p grep -Fq cobo-memory-v1 /mods/cobo/tools/cobo.ts",
      "test -r /mods/cobo/tools/memory-state.ts",
      "command -v flock",
      "command -v node",
      "command -p grep -Fq cobo-memory-v1 /mods/cobo/.agents/skills/cobo-memory/SKILL.md",
      "test -f /mods/cobo/.agents/SYSTEM.md",
      "test ! -L /mods/cobo/.agents/SYSTEM.md",
      "test -s /mods/cobo/.agents/SYSTEM.md",
      "/bin/bash /mods/cobo/.cohub/setup.sh",
      "test ! -L /workspace/.agents",
      "test -f /workspace/.agents/SYSTEM.md",
      "test ! -L /workspace/.agents/SYSTEM.md",
      "cmp -s /mods/cobo/.agents/SYSTEM.md /workspace/.agents/SYSTEM.md",
      'test "$(command -v cobo)" = /home/node/.local/bin/cobo',
      "cobo --help; } >/dev/null 2>&1",
      `if test ! -L /mods/cobo/AGENTS.md && command -p grep -Fq ${deltaMarker} /mods/cobo/AGENTS.md; then echo ${deltaMarker}; else test "$?" -eq 1; fi 2>/dev/null`,
    ].join(" && "),
  });
  const run = await waitForProbe(client, space, taskRunId);
  // Legacy completed tasks may omit the result entirely, never proving delta support.
  if (run.result === undefined) return false;
  const command = successfulCommand.safeParse(run.result).data;
  if (!command) fail("unavailable");
  const { termination } = command;
  if (
    ("truncated" in command && command.truncated !== false) ||
    ("outputTruncated" in command && command.outputTruncated !== false) ||
    (termination && "outputTruncated" in termination && termination.outputTruncated !== false) ||
    ("output" in command && command.stderr)
  )
    return false;
  const output = "output" in command ? command.output : command.stdout;
  return (
    (output === deltaMarker || output === `${deltaMarker}\n`) &&
    (!("stdout" in command) || command.stdout === output)
  );
}
