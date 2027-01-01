import { ProductId } from "@cobo/protocol";
import { SETTLED_TURN_STATUSES, type CohubClient, type SessionTurnResponse } from "@neta-art/cohub";
import { fail } from "../errors";
import { verifyNative } from "./native";
import { getMainSession, MainSessionFault, requireUnarchived } from "./session-fault";
import { sourceText } from "./stream";

type Space = ReturnType<CohubClient["space"]>;

async function mounted(space: Space, modSpaceId: string) {
  const { items } = await space.mods.list();
  const matches = items.filter(
    (item) =>
      item.mountSlug === "cobo" ||
      item.mountPath === "/mods/cobo" ||
      item.modSpaceId === modSpaceId,
  );
  if (!matches.length) return false;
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
  return true;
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
  const pending = new Set<string>();
  const target = space.session(sessionId);
  try {
    const { session } = await getMainSession(space, user, sessionId);
    verifyMain(session, space, user, sessionId);
    if (session.activeTurn) pending.add(session.activeTurn.id);
    // A scheduled prompt can already be queued behind an unrelated active turn.
    const index = await target.turns.index({ limit: 50 });
    verifyMain(index.session, space, user, sessionId);
    if (index.session.activeTurn) pending.add(index.session.activeTurn.id);
    for (const turn of index.turns) {
      if (turn.sessionId !== sessionId) fail("forbidden");
      if (!SETTLED_TURN_STATUSES.some((status) => status === turn.status)) pending.add(turn.id);
    }
  } catch (error) {
    if (
      error instanceof MainSessionFault &&
      (error.reason === "missing" || error.reason === "archived")
    )
      return;
    throw error;
  }
  for (const id of pending) {
    if (!ProductId.safeParse(id).success) fail("forbidden");
    const result = await target.turns.get(id);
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
  const { session } = await getMainSession(space, user, sessionId);
  verifyMain(session, space, user, sessionId);
  if (session.activeTurn && !allowFollowup) fail("conflict");
  if (session.activeTurn || busy) {
    if (!(await mounted(space, modSpaceId))) fail("conflict");
    if (session.activeTurn) {
      const { id } = session.activeTurn;
      if (!ProductId.safeParse(id).success) fail("forbidden");
      verifyNative(await target.turns.get(id), space, user, sessionId, id);
    }
    return;
  }
  if (!(await mounted(space, modSpaceId))) {
    const files = client.space(modSpaceId).checkpoints.latest().files;
    const guide = await files.get("AGENTS.md");
    const instructions = await guide?.text();
    if (!instructions?.includes("cobo-delivery-v2") || !instructions.includes("cobo-delivery-v3"))
      fail("forbidden");
    if (!(await files.get(".agents/SYSTEM.md"))?.size) fail("forbidden");
    await idle(client, space);
    await space.mods.create({ mountSlug: "cobo", modSpaceId });
    if (!(await mounted(space, modSpaceId))) fail("unavailable");
  }
  try {
    await probe(client, space);
  } catch (error) {
    console.error("cobo.agent_preflight_failed", "setup");
    throw error;
  }
}

async function probe(client: CohubClient, space: Space) {
  const { taskRunId } = await space.runCommand({
    command: [
      "test ! -e /mods/cobo/bin/cobo",
      ...["AGENTS.md", ".cohub/APPEND_SYSTEM.md", ".agents/skills/cobo-delivery/SKILL.md"].flatMap(
        (path) =>
          ["v2", "v3"].map((version) => `grep -Fq cobo-delivery-${version} /mods/cobo/${path}`),
      ),
      "test -r /mods/cobo/tools/cobo.ts",
      "grep -Fq cobo-memory-v1 /mods/cobo/tools/cobo.ts",
      "test -r /mods/cobo/tools/memory-state.ts",
      "command -v flock >/dev/null",
      "command -v node >/dev/null",
      "grep -Fq cobo-memory-v1 /mods/cobo/.agents/skills/cobo-memory/SKILL.md",
      "test -f /mods/cobo/.agents/SYSTEM.md",
      "test ! -L /mods/cobo/.agents/SYSTEM.md",
      "test -s /mods/cobo/.agents/SYSTEM.md",
      "/bin/bash /mods/cobo/.cohub/setup.sh",
      "test ! -L /workspace/.agents",
      "test -f /workspace/.agents/SYSTEM.md",
      "test ! -L /workspace/.agents/SYSTEM.md",
      "cmp -s /mods/cobo/.agents/SYSTEM.md /workspace/.agents/SYSTEM.md",
      'test "$(command -v cobo)" = /home/node/.local/bin/cobo',
      "cobo --help >/dev/null",
    ].join(" && "),
  });
  const run = await client.tasks.wait(taskRunId, { timeoutMs: 60_000 });
  if (
    run.id !== taskRunId ||
    run.spaceId !== space.id ||
    run.status !== "completed" ||
    (run.result &&
      typeof run.result === "object" &&
      "exitCode" in run.result &&
      run.result.exitCode !== 0)
  )
    fail("unavailable");
}
