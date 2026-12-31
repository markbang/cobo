import { createHash } from "node:crypto";
import {
  createCohubClient,
  isAgentTurn,
  SETTLED_TURN_STATUSES,
  type CohubClient,
} from "@neta-art/cohub";
import { readPromptCache } from "./prompt-cache";
import { streamReply, textOf } from "./stream";
import type { AssistantSpace, CohubAdapter, SpaceFiles } from "./types";

type Space = ReturnType<CohubClient["space"]>;

function filesFor(space: Space): SpaceFiles {
  return {
    async read(path) {
      const file = await space.files.get(path);
      if (!file) return null;
      return { content: await file.text(), mtimeMs: file.mtimeMs, size: file.size };
    },
    async write(input) {
      await space.files.write(input);
    },
  };
}

async function probe(client: CohubClient, space: Space, hooks: ReadonlyMap<string, string>) {
  const checks = ["cd /workspace", "test -x /mods/cobo/bin/cobo"];
  for (const [path, content] of hooks) {
    if (!/^\.cohub\/hooks\/[a-zA-Z0-9_-]+\.yml$/.test(path)) throw new Error("Invalid hook path");
    const hash = createHash("sha256").update(content).digest("hex");
    checks.push(`echo '${hash}  ${path}' | sha256sum -c -`);
  }
  checks.push("/mods/cobo/bin/cobo probe");
  const { taskRunId } = await space.runCommand({ command: checks.join(" && ") });
  const run = await client.tasks.wait(taskRunId, { timeoutMs: 60_000 });
  if (run.status !== "completed" || run.spaceId !== space.id) throw new Error("Cobo probe failed");
}

function bind(client: CohubClient, space: Space): AssistantSpace {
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
    files: filesFor(space),
    async createSession(role) {
      const { session } = await space.sessions.create({
        title: role === "main" ? "Cobo" : "Cobo Memory",
      });
      if (session.spaceId !== space.id) throw new Error("Unexpected session owner");
      return session.id;
    },
    async checkSession(id) {
      await space.session(id).get();
    },
    stream: (input) => streamReply(space, input),
    async submit({ sessionId, clientMessageId, compactFirst, text }) {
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
    promptCache: (sessionId) => readPromptCache(client, space.id, sessionId),
    async settled(sessionId, turnId) {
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
      if (turn.status !== "completed" || !isAgentTurn(turn) || turn.intent === "compact")
        return null;
      return {
        prompt: turn.userText ?? textOf(turn.userContent),
        text: turn.assistantContent?.length
          ? textOf(turn.assistantContent)
          : (turn.assistantText ?? ""),
      };
    },
    async readBytes(path) {
      const file = await space.files.get(path);
      return file ? file.bytes() : null;
    },
    async listMods() {
      return (await space.mods.list()).items;
    },
    async mountMod(modSpaceId) {
      await space.mods.create({ mountSlug: "cobo", modSpaceId });
    },
    async removeMod(id) {
      await space.mods.remove(id);
    },
    probe: (hooks) => probe(client, space, hooks),
    listCronJobs,
    async createCronJob({ sessionId, text, cronExpression, timezone }) {
      const result = await space.prompt({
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

  async getSpace(id: string) {
    const space = await this.client.space(id).get();
    if (space.id !== id) throw new Error("Unexpected workspace");
    return this.forOwner(space);
  }

  private forOwner(space: { id: string; userUuid: string }) {
    if (space.userUuid !== this.cohubUserId) throw new Error("Unexpected workspace owner");
    return bind(this.client, this.client.space(space.id));
  }

  async close() {
    if (this.owned) {
      await this.client.disconnect();
      this.client.dispose();
    }
  }
}
