import { createHash } from "node:crypto";
import { HttpError } from "@neta-art/cohub";
import { fakePublish } from "./fake-works";
import type {
  AssistantSpace,
  CohubAdapter,
  CronJob,
  Mount,
  Prompt,
  SpaceFiles,
  SpaceVersion,
} from "./types";

export type FakeResponder = (input: Prompt) => Iterable<string> | AsyncIterable<string>;

export class MemoryFiles implements SpaceFiles {
  private readonly files = new Map<string, { blob: Blob; mtimeMs: number }>();
  private version = 0;

  constructor(
    private readonly origin: string,
    private readonly mounted: () => boolean,
  ) {}

  private async deliverProbe(content: string) {
    const hookPath = ".cohub/hooks/10-fs-sync.yml";
    const sync = await this.files.get(hookPath)?.blob.text();
    const settled = await this.files.get(".cohub/hooks/00-turn-settled.yml")?.blob.text();
    if (!this.mounted() || !sync?.includes("hook fs-sync") || !settled) return;
    let nonce: unknown;
    try {
      const challenge = JSON.parse(content);
      if (challenge?.version !== 1 || typeof challenge.nonce !== "string") return;
      nonce = challenge.nonce;
    } catch {
      return;
    }
    const log = JSON.stringify({
      version: 1,
      eventId: crypto.randomUUID(),
      nonce,
      hookPath,
      origin: this.origin,
      checkedAt: Date.now(),
      digests: {
        "00-turn-settled.yml": createHash("sha256").update(settled).digest("hex"),
        "10-fs-sync.yml": createHash("sha256").update(sync).digest("hex"),
      },
    });
    this.put(".cohub/cobo/hook-probe.json", new Blob([log]));
  }

  readonly read = async (path: string) => {
    const file = this.files.get(path);
    if (!file) return null;
    return { content: await file.blob.text(), size: file.blob.size, mtimeMs: file.mtimeMs };
  };

  readonly write: SpaceFiles["write"] = async ({ path, content, expected }) => {
    this.put(path, new Blob([content]), expected);
    if (path === "goals/cobo-probe.json") await this.deliverProbe(content);
  };

  put(path: string, blob: Blob, expected?: SpaceVersion) {
    const file = this.files.get(path);
    if (expected && (file?.mtimeMs !== expected.mtimeMs || file.blob.size !== expected.size)) {
      throw new HttpError("Version conflict", 409, null);
    }
    this.files.set(path, { blob, mtimeMs: ++this.version });
  }

  open(path: string) {
    return this.files.get(path)?.blob.stream() ?? null;
  }
}

type Restored = { sessions: string[]; jobs: CronJob[] };

function fakeSpace(
  id: string,
  modSpaceId: string,
  origin: string,
  reply: FakeResponder,
  restored?: Restored,
): AssistantSpace {
  const sessions = new Set(restored?.sessions);
  const lastCompleted = new Map<string, number>();
  const jobs = new Map(restored?.jobs.map((job) => [job.id, job]));
  const turns = new Map<string, { sessionId: string; prompt: string; text: string }>();
  const submissions = new Map<string, string>();
  let sequence = 0;
  const next = (kind: string) => `${id}-${kind}-${restored ? crypto.randomUUID() : ++sequence}`;
  const mount = (modSpaceId: string): Mount => ({
    id: next("mount"),
    modSpaceId,
    mountSlug: "cobo",
    enabled: true,
  });
  let mod: Mount | undefined = mount(modSpaceId);
  const files = new MemoryFiles(origin, () => !!mod?.enabled);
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
    publishWork: async (input) => fakePublish(input),
    async *stream(input: Prompt & { simulate?: (turnId: string) => AsyncIterable<string> }) {
      input.signal?.throwIfAborted();
      await checkSession(input.sessionId);
      const turnId = next("turn");
      input.onAccepted?.(turnId);
      let text = "";
      for await (const chunk of input.simulate?.(turnId) ?? reply(input)) {
        input.signal?.throwIfAborted();
        text += chunk;
        yield { turnId, text, done: false };
      }
      input.signal?.throwIfAborted();
      turns.set(turnId, { sessionId: input.sessionId, prompt: input.text, text });
      lastCompleted.set(input.sessionId, Date.now());
      yield { turnId, text, done: true };
    },
    async submit(input) {
      const { sessionId, text, clientMessageId } = input;
      await checkSession(sessionId);
      const key = clientMessageId && `${sessionId}:${clientMessageId}`;
      const previous = key && submissions.get(key);
      if (previous) return previous;
      const id = next("turn");
      let result = "";
      if (/^\[cobo-loop:[\w-]+\]\n/.test(text)) {
        for await (const chunk of reply(input)) result += chunk;
      }
      turns.set(id, { sessionId, prompt: text, text: result });
      if (key) submissions.set(key, id);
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
    async openFile(path, signal) {
      signal.throwIfAborted();
      return files.open(path);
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

  restore(id: string, origin: string, restored: Restored) {
    if (this.spaces.has(id) || id !== `fake-${encodeURIComponent(this.userId)}-1`)
      throw new Error("Unknown workspace");
    this.spaces.set(id, fakeSpace(id, "local-cobo", origin, this.reply, restored));
  }

  async getSpace(id: string) {
    const space = this.spaces.get(id);
    if (!space) throw new HttpError("Unknown workspace", 404, null);
    return space;
  }

  async close() {}
}
