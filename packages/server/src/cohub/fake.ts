import { createHash } from "node:crypto";
import { HttpError } from "@neta-art/cohub";
import type {
  AssistantSpace,
  CohubAdapter,
  CronJob,
  Mount,
  Prompt,
  SpaceFiles,
  SpaceText,
} from "./types";

export type FakeResponder = (input: Prompt) => Iterable<string> | AsyncIterable<string>;

function memoryFiles(origin: string, mounted: () => boolean): SpaceFiles {
  const files = new Map<string, SpaceText>();
  let version = 0;
  function set(path: string, content: string) {
    files.set(path, { content, size: Buffer.byteLength(content), mtimeMs: ++version });
  }
  function deliverProbe(content: string) {
    const hookPath = ".cohub/hooks/10-fs-sync.yml";
    const sync = files.get(hookPath)?.content;
    const settled = files.get(".cohub/hooks/00-turn-settled.yml")?.content;
    if (!mounted() || !sync?.includes("hook fs-sync") || !settled) return;
    let nonce: unknown;
    try {
      const challenge = JSON.parse(content);
      if (challenge?.version !== 1 || typeof challenge.nonce !== "string") return;
      nonce = challenge.nonce;
    } catch {
      return;
    }
    set(
      ".cohub/cobo/hook-probe.json",
      JSON.stringify({
        version: 1,
        eventId: crypto.randomUUID(),
        nonce,
        hookPath,
        origin,
        checkedAt: Date.now(),
        digests: {
          "00-turn-settled.yml": createHash("sha256").update(settled).digest("hex"),
          "10-fs-sync.yml": createHash("sha256").update(sync).digest("hex"),
        },
      }),
    );
  }
  return {
    async read(path) {
      const file = files.get(path);
      return file ? { ...file } : null;
    },
    async write({ path, content, expected }) {
      const file = files.get(path);
      if (expected && (file?.mtimeMs !== expected.mtimeMs || file.size !== expected.size)) {
        throw new HttpError("Version conflict", 409, null);
      }
      set(path, content);
      if (path === "goals/cobo-probe.json") deliverProbe(content);
    },
  };
}

function fakeSpace(
  id: string,
  modSpaceId: string,
  origin: string,
  reply: FakeResponder,
): AssistantSpace {
  const sessions = new Set<string>();
  const lastCompleted = new Map<string, number>();
  const jobs = new Map<string, CronJob>();
  const turns = new Map<string, { sessionId: string; prompt: string; text: string }>();
  let sequence = 0;
  const next = (kind: string) => `${id}-${kind}-${++sequence}`;
  const mount = (modSpaceId: string): Mount => ({
    id: next("mount"),
    modSpaceId,
    mountSlug: "cobo",
    enabled: true,
  });
  let mod: Mount | undefined = mount(modSpaceId);
  const files = memoryFiles(origin, () => !!mod?.enabled);
  const checkSession = async (id: string) => {
    if (!sessions.has(id)) throw new HttpError("Unknown session", 404, null);
  };
  return {
    id,
    files,
    async createSession(role) {
      const sessionId = next(role);
      sessions.add(sessionId);
      return sessionId;
    },
    checkSession,
    async *stream(input) {
      input.signal?.throwIfAborted();
      await checkSession(input.sessionId);
      const turnId = next("turn");
      input.onAccepted?.(turnId);
      let text = "";
      for await (const chunk of reply(input)) {
        input.signal?.throwIfAborted();
        text += chunk;
        yield { turnId, text, done: false };
      }
      input.signal?.throwIfAborted();
      turns.set(turnId, { sessionId: input.sessionId, prompt: input.text, text });
      lastCompleted.set(input.sessionId, Date.now());
      yield { turnId, text, done: true };
    },
    async submit({ sessionId, text }) {
      await checkSession(sessionId);
      const id = next("turn");
      turns.set(id, { sessionId, prompt: text, text: "" });
      lastCompleted.set(sessionId, Date.now());
      return id;
    },
    async promptCache(sessionId) {
      await checkSession(sessionId);
      const completedAtMs = lastCompleted.get(sessionId);
      return completedAtMs === undefined ? null : { completedAtMs };
    },
    async settled(sessionId, turnId) {
      const turn = turns.get(turnId);
      if (turn?.sessionId !== sessionId) throw new HttpError("Unknown turn", 404, null);
      return turn;
    },
    async readBytes(path) {
      const file = await files.read(path);
      return file ? new TextEncoder().encode(file.content) : null;
    },
    async listMods() {
      return mod ? [{ ...mod }] : [];
    },
    async mountMod(modSpaceId) {
      if (mod) throw new HttpError("Already mounted", 409, null);
      mod = mount(modSpaceId);
    },
    async removeMod(id) {
      if (mod?.id !== id) throw new HttpError("Unknown mount", 404, null);
      mod = undefined;
    },
    async setup() {
      if (!mod?.enabled) throw new Error("Cobo not mounted");
    },
    async probe(hooks) {
      if (!mod?.enabled) throw new Error("Cobo not mounted");
      for (const [path, content] of hooks) {
        if ((await files.read(path))?.content !== content)
          throw new Error("Hook verification failed");
      }
      await files.write({
        path: ".cohub/cobo/probe.json",
        content: JSON.stringify({ ok: true, version: 1, origin, checkedAt: ++sequence }),
        encoding: "utf-8",
      });
    },
    async listCronJobs() {
      return Array.from(jobs.values(), (job) => ({ ...job }));
    },
    async createCronJob({ sessionId, cronExpression, timezone }) {
      await checkSession(sessionId);
      const id = next("job");
      jobs.set(id, { id, sessionId, cronExpression, timezone, enabled: true });
      return id;
    },
    async toggleCronJob(id, enabled) {
      const job = jobs.get(id);
      if (!job) throw new Error("Unknown cron job");
      job.enabled = enabled;
    },
    async deleteCronJob(id) {
      if (!jobs.delete(id)) throw new Error("Unknown cron job");
    },
  };
}

export class FakeCohubAdapter implements CohubAdapter {
  readonly kind = "fake";
  private readonly spaces = new Map<string, AssistantSpace>();

  constructor(
    private readonly userId: string,
    private readonly reply: FakeResponder = ({ text }) => [text],
  ) {
    if (!userId) throw new Error("Fake user required");
  }

  async createSpace({ origin, modSpaceId }: { origin: string; modSpaceId: string }) {
    const id = `fake-${encodeURIComponent(this.userId)}-${this.spaces.size + 1}`;
    const space = fakeSpace(id, modSpaceId, origin, this.reply);
    this.spaces.set(id, space);
    return space;
  }

  async getSpace(id: string) {
    const space = this.spaces.get(id);
    if (!space) throw new HttpError("Unknown workspace", 404, null);
    return space;
  }

  async close() {}
}
