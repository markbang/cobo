import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ProductId } from "@cobo/protocol";
import {
  createCohubClient,
  HttpError,
  isAgentTurn,
  SETTLED_TURN_STATUSES,
  type CohubClient,
  type SessionTurnResponse,
} from "@neta-art/cohub";
import { checkScheduledTurns, contextDelta, prepareAgent } from "./agent";
import {
  completedNativeTurn,
  nativeDefaults,
  privateStream,
  steer,
  submitNative,
  verifyNative,
} from "./native";
import { readPromptCache } from "./prompt-cache";
import { recheckDelivery, sourceText, streamReply, textOf } from "./stream";
import type { AssistantSpace, CohubAdapter, Prompt, SpaceFiles } from "./types";
import { publishWork } from "./work-publish";

type Space = ReturnType<CohubClient["space"]>;

const systemPathCheck = "test ! -L .agents && test ! -L .agents/SYSTEM.md";

function filesFor(client: CohubClient, space: Space): SpaceFiles {
  return {
    async read(path, signal) {
      const file = await space.files.get(path, { signal });
      if (!file) return null;
      return { content: await file.text(), mtimeMs: file.mtimeMs, size: file.size };
    },
    async write(input) {
      // Remote get rejects a linked file, but does not attest the parent directory.
      if (input.path === ".agents/SYSTEM.md") {
        try {
          await runChecks(client, space, [
            "cd /workspace",
            systemPathCheck,
            input.expected
              ? 'test -f .agents/SYSTEM.md && test "$(stat -c %h .agents/SYSTEM.md)" = 1'
              : "test ! -e .agents/SYSTEM.md",
          ]);
        } catch (cause) {
          throw new Error("Cannot verify .agents/SYSTEM.md; check for links or concurrent edits", {
            cause,
          });
        }
      }
      await space.files.write(input);
    },
  };
}

async function runChecks(client: CohubClient, space: Space, checks: string[]) {
  const { taskRunId } = await space.runCommand({ command: checks.join(" && ") });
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
    throw new Error("Cobo probe failed");
}

async function probe(client: CohubClient, space: Space, hooks: ReadonlyMap<string, string>) {
  const checks = ["cd /workspace", "test -x /mods/cobo/bin/cobo"];
  for (const [path, content] of hooks) {
    if (!/^\.cohub\/hooks\/[a-zA-Z0-9_-]+\.yml$/.test(path)) throw new Error("Invalid hook path");
    const hash = createHash("sha256").update(content).digest("hex");
    checks.push(`echo '${hash}  ${path}' | sha256sum -c -`);
  }
  checks.push("/mods/cobo/bin/cobo probe");
  await runChecks(client, space, checks);
}

function conversationText(prompt: string) {
  const match = /^\[cobo-runtime:[a-z0-9-]+\] [^\n]+\n\[cobo-user\] (.+)$/s.exec(prompt);
  if (!match) return prompt;
  const text: unknown = JSON.parse(match[1]);
  if (typeof text !== "string") throw new Error("Invalid user turn");
  return text;
}

async function memoryPass(space: Space, user: string, input: Prompt) {
  const { sessionId, clientMessageId, compactFirst, text } = input;
  const target = space.session(sessionId);
  const timeout = AbortSignal.timeout(120_000);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  signal.throwIfAborted();
  const owns = (session: SessionTurnResponse["session"]) =>
    session.id === sessionId && session.spaceId === space.id && session.userUuid === user;
  const { session } = await target.get();
  if (!owns(session) || session.archivedAt || session.activeTurn)
    throw new Error("Memory session unavailable");

  function verify({ session, turn }: SessionTurnResponse, id: string, readback = false) {
    if (
      !owns(session) ||
      !id ||
      turn.id !== id ||
      turn.sessionId !== sessionId ||
      turn.userUuid !== user ||
      turn.executionKind !== "agent" ||
      turn.intent === "compact" ||
      (turn.meta?.mode != null && turn.meta.mode !== "agent") ||
      (turn.meta?.accessMode != null && turn.meta.accessMode !== "read_only") ||
      (turn.meta?.harness != null && turn.meta.harness !== "cohub") ||
      (((readback && turn.status === "completed") ||
        turn.userText != null ||
        turn.userContent != null) &&
        sourceText(turn) !== text) ||
      !["queued", "running", "completed"].includes(turn.status)
    )
      throw new Error("Unverified memory turn");
  }

  signal.throwIfAborted();
  const accepted = await space.prompt({
    sessionId,
    clientMessageId,
    compactFirst,
    mode: "agent",
    harness: "cohub",
    accessMode: "read_only",
    contextWindow: 100_000,
    thinkingLevel: "low",
    content: [{ type: "text", text }],
  });
  if (accepted.mode !== "immediate") throw new Error("Memory prompt rejected");
  const id = accepted.turn.id;
  verify(accepted, id);
  // Re-read even synchronous completions. Interim text never enters the Cobo feed.
  for (;;) {
    const result = await target.turns.get(id, { signal });
    verify(result, id, true);
    const { turn } = result;
    if (turn.status === "completed") {
      if (
        turn.intermediateSummary?.toolCallCount !== 0 ||
        turn.assistantContent?.some(({ type }) => type !== "text" && type !== "thinking")
      )
        throw new Error("Unexpected memory evidence");
      return turn.assistantContent?.length
        ? textOf(turn.assistantContent)
        : (turn.assistantText ?? "");
    }
    if (accepted.turn.status === "completed") throw new Error("Unsettled memory turn");
    await delay(2000, undefined, { signal });
  }
}

async function waitWebhooks(space: Space, names: string[], signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  deadline.throwIfAborted();
  // The authenticated SDK list has no signal option. Bound the read as well as the retry delay.
  const expired = new Promise<never>((_, reject) => {
    deadline.addEventListener("abort", () => reject(deadline.reason), { once: true });
  });
  for (;;) {
    const { items } = await Promise.race([space.webhooks.list(), expired]);
    let ready = true;
    for (const name of names) {
      const matches = items.filter((item) => item.name === name);
      if (!matches.length) {
        ready = false;
        continue;
      }
      const [item] = matches;
      if (
        matches.length !== 1 ||
        item.path !== `.cohub/hooks/${name}.yml` ||
        item.action !== "run" ||
        item.hasSecret !== true
      )
        throw new Error("Unexpected webhook registration");
    }
    if (ready) return;
    await delay(1_000, undefined, { signal: deadline });
  }
}

function bind(client: CohubClient, space: Space, user: string): AssistantSpace {
  const listCronJobs = async () => {
    const { jobs } = await client.cronJobs.list(space.id);
    return jobs
      .filter((job) => job.spaceId === space.id)
      .map(({ id, cronExpression, timezone, enabled, sessionId }) => ({
        id,
        cronExpression,
        timezone,
        enabled,
        sessionId,
      }));
  };
  const checkJob = async (id: string) => {
    if (!(await listCronJobs()).some((job) => job.id === id)) throw new Error("Unknown cron job");
  };
  return {
    id: space.id,
    files: filesFor(client, space),
    async createSession(role) {
      const { session } = await space.sessions.create({
        title: role === "main" ? "Cobo" : "Cobo Memory",
      });
      if (!session.id || session.spaceId !== space.id) throw new Error("Unexpected session owner");
      return session.id;
    },
    async createMain() {
      const { session } = await space.sessions.create({ title: "Cobo" });
      const fresh = (item: SessionTurnResponse["session"]) =>
        item.id === session.id &&
        item.spaceId === space.id &&
        item.userUuid === user &&
        item.archivedAt == null &&
        !item.activeTurn &&
        !item.lastMessageId &&
        !item.lastTurnIssue &&
        !item.totalMessages &&
        !item.totalToolCalls;
      if (!ProductId.safeParse(session.id).success || !fresh(session))
        throw new Error("Unexpected main session");
      const index = await space.session(session.id).turns.index({ limit: 1 });
      if (
        !fresh(index.session) ||
        index.hasMore !== false ||
        !Array.isArray(index.turns) ||
        index.turns.length !== 0
      )
        throw new Error("Unexpected main session");
      return session.id;
    },
    async checkSession(id) {
      const { session } = await space.session(id).get();
      if (session.id !== id || session.spaceId !== space.id)
        throw new Error("Unexpected session owner");
    },
    checkScheduledTurns: (sessionId, prompts) =>
      checkScheduledTurns(space, user, sessionId, prompts),
    async prepareAgent(sessionId, modSpaceId, busy, allowFollowup) {
      contextDelta.delete(this);
      const proof = await prepareAgent(
        client,
        space,
        user,
        sessionId,
        modSpaceId,
        busy,
        allowFollowup,
      );
      contextDelta.set(this, proof);
    },
    publishWork: (input, ownsWork) => publishWork(client.apps, space, user, input, ownsWork),
    recheckFile: (turnId, input) => recheckDelivery(space, input, user, turnId),
    stream: (input) =>
      input.privateNotes || input.native || input.liveFollowup || input.outputDir !== undefined
        ? privateStream(client, space, user, input)
        : streamReply(space, input),
    async createWorker() {
      const { session } = await space.sessions.create({ title: "Cobo Worker" });
      if (
        !session.id ||
        session.spaceId !== space.id ||
        session.userUuid !== user ||
        session.archivedAt ||
        session.activeTurn
      )
        throw new Error("Unexpected worker session");
      return session.id;
    },
    steer: (input) => steer(space, user, input),
    async waitNative(sessionId, turnId, signal, onMerged) {
      const root = await completedNativeTurn(space, user, sessionId, turnId, signal, !!onMerged);
      if (!root) return "failed";
      if (root !== turnId) onMerged?.(root);
      return "completed";
    },
    async submit(input) {
      if (input.native) return (await submitNative(client, space, user, input)).turnId;
      const { sessionId, clientMessageId, compactFirst, text } = input;
      const result = await space.prompt({
        sessionId,
        clientMessageId,
        compactFirst,
        content: [{ type: "text", text }],
      });
      if (
        result.mode !== "immediate" ||
        result.session.spaceId !== space.id ||
        result.session.id !== sessionId ||
        result.turn.sessionId !== sessionId ||
        !result.turn.id ||
        ["failed", "cancelled", "interrupted"].includes(result.turn.status)
      )
        throw new Error("Prompt rejected");
      return result.turn.id;
    },
    memoryPass: (input) => memoryPass(space, user, input),
    promptCache: (sessionId) => readPromptCache(client, space.id, sessionId),
    async settled(sessionId, turnId, options) {
      const { session, turn } = await space.session(sessionId).turns.get(turnId);
      if (
        session.spaceId !== space.id ||
        session.id !== sessionId ||
        turn.id !== turnId ||
        turn.sessionId !== sessionId
      )
        throw new Error("Unexpected turn");
      if (!SETTLED_TURN_STATUSES.some((status) => status === turn.status))
        throw new Error("Turn not settled yet");
      if (!isAgentTurn(turn) || turn.intent === "compact") return null;
      if (options?.native) {
        verifyNative({ session, turn }, space, user, sessionId, turnId);
        const prompt = turn.userContent && sourceText(turn);
        if (!prompt) throw new Error("Missing native task");
        return turn.status === "completed"
          ? { prompt, text: "" }
          : { prompt, text: "", failed: true };
      }
      const prompt = conversationText(turn.userText ?? textOf(turn.userContent));
      if (turn.status !== "completed") return { prompt, text: "", failed: true };
      return {
        prompt,
        text: turn.assistantContent?.length
          ? textOf(turn.assistantContent)
          : (turn.assistantText ?? ""),
      };
    },
    async openFile(path, signal) {
      try {
        const { response } = await space.files.open(path, { signal });
        if (response.status === 200 && response.body) return response.body;
        await response.body?.cancel();
        throw new HttpError("File unavailable", response.status, null);
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return null;
        throw error;
      }
    },
    async listMods() {
      const { items } = await space.mods.list();
      for (const mount of items) {
        if (
          mount.mountSlug === "cobo" &&
          (mount.spaceId !== space.id || mount.mountPath !== "/mods/cobo")
        )
          throw new Error("Unexpected Cobo mount");
      }
      return items;
    },
    async mountMod(modSpaceId) {
      await space.mods.create({ mountSlug: "cobo", modSpaceId });
    },
    async removeMod(id) {
      await space.mods.remove(id);
    },
    setup: () =>
      runChecks(client, space, [
        "cd /workspace",
        systemPathCheck,
        "test ! -L goals && test ! -L deliverables && mkdir -p goals deliverables",
        "sh /mods/cobo/.cohub/setup.sh",
        "test -x .cohub/cobo/bin/cobo",
        "cmp /mods/cobo/bin/cobo .cohub/cobo/bin/cobo",
        "cmp /mods/cobo/lib/cobo.mjs .cohub/cobo/lib/cobo.mjs",
      ]),
    probe: (hooks) => probe(client, space, hooks),
    waitWebhooks: (names, signal) => waitWebhooks(space, names, signal),
    listCronJobs,
    async createCronJob({ sessionId, text, cronExpression, timezone, native }) {
      if (native) {
        const { session } = await space.session(sessionId).get();
        if (session.userUuid !== user || session.archivedAt)
          throw new Error("Unexpected schedule owner");
      }
      const result = await space.prompt({
        ...(native && nativeDefaults),
        sessionId,
        content: [{ type: "text", text }],
        schedule: { mode: "repeat", cronExpression, timezone },
      });
      if (result.mode !== "repeat") throw new Error("Cron schedule not accepted");
      return result.cronJobId;
    },
    async toggleCronJob(id, enabled) {
      await checkJob(id);
      await client.cronJobs.toggle(id, enabled);
    },
    async deleteCronJob(id) {
      await checkJob(id);
      await client.cronJobs.delete(id);
    },
  };
}

export class SdkCohubAdapter implements CohubAdapter {
  readonly kind = "sdk";
  private readonly client: CohubClient;
  private readonly owned: boolean;

  constructor(
    private readonly cohubUserId: string,
    credential: string | CohubClient,
    baseUrl?: string,
  ) {
    if (!cohubUserId || !credential) throw new Error("Cohub user and credential required");
    this.owned = typeof credential === "string";
    this.client =
      typeof credential === "string"
        ? createCohubClient({ baseUrl, getAccessToken: () => credential })
        : credential;
  }

  async createSpace({ origin, modSpaceId }: { origin: string; modSpaceId: string }) {
    const { space } = await this.client.spaces.create({
      name: "Cobo",
      extraEnv: [{ name: "COBO_ORIGIN", value: origin }],
      mods: [{ modSpaceId, mountSlug: "cobo" }],
    });
    return this.forOwner(space);
  }

  async createDirectSpace() {
    const { space } = await this.client.spaces.create({ name: "Cobo", mods: [] });
    return this.forOwner(space);
  }

  async getSpace(id: string) {
    const space = await this.client.space(id).get();
    if (space.id !== id) throw new Error("Unexpected workspace");
    return this.forOwner(space);
  }

  private forOwner(space: { id: string; userUuid: string }) {
    if (!space.id || space.userUuid !== this.cohubUserId)
      throw new Error("Unexpected workspace owner");
    return bind(this.client, this.client.space(space.id), this.cohubUserId);
  }

  async close() {
    if (this.owned) {
      await this.client.disconnect();
      this.client.dispose();
    }
  }
}
