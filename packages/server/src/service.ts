import { eq } from "drizzle-orm";
import { initializeAgentMemory } from "./agent-memory";
import { createAuth, type Auth, type Principal } from "./auth";
import { FakeCohubAdapter, SdkCohubAdapter, type AssistantSpace } from "./cohub";
import { messages, openDatabase, type CoboDatabase } from "./db";
import { tickOffline } from "./demo-loops";
import { demoCheck } from "./demo-review";
import { demoReply } from "./demo-team";
import { fail } from "./errors";
import { Feed } from "./feed";
import { provisionAssistantSpace, reopenOffline } from "./provision";
import { checkIntegration, provisionDirect } from "./provision/direct";
import { refreshTeamMemory } from "./team";
import { createRelay, webhookKeys } from "./webhooks";

export type RunOptions = { refreshMemory?: boolean; existingOnly?: boolean };
export type Environment = Record<string, string | undefined>;
type Execution = NonNullable<ReturnType<Auth["readExecution"]>>;
export type Workspace = {
  db: CoboDatabase;
  userId: string;
  botId: string;
  feed: Feed;
  space: AssistantSpace;
  origin: string;
  mainSessionId: string;
  memorySessionId: string | null;
  memoryIdleMs: number;
  offline: boolean;
  webhookKeys: (id: string) => { external: string; relay: string };
  signal: AbortSignal;
  background: (run: Promise<void>) => void;
  simulate?: typeof demoReply;
};

export class Service {
  readonly db: CoboDatabase;
  readonly auth: Auth;
  readonly webhookKeys: ReturnType<typeof webhookKeys>;
  readonly relayWebhook: ReturnType<typeof createRelay>;
  private readonly fakes = new Map<string, FakeCohubAdapter>();
  private readonly feeds = new Map<string, Feed>();
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly jobs = new Set<Promise<void>>();
  private readonly shutdown = new AbortController();
  private readonly memoryIdleMs: number;
  private readonly demoClock?: Bun.CronJob;

  constructor(private readonly env: Environment) {
    this.memoryIdleMs = Number(env.COBO_MEMORY_IDLE_MINUTES?.trim() || 45) * 60_000;
    if (!Number.isFinite(this.memoryIdleMs) || this.memoryIdleMs < 0)
      throw new Error("COBO_MEMORY_IDLE_MINUTES must be a non-negative number");
    this.db = openDatabase(
      env.COBO_DB_PATH ??
        (env.COBO_AUTH_MODE === "dev"
          ? ":memory:"
          : env.COBO_INTEGRATION === "direct" || env.COBO_INTEGRATION === "agent"
            ? "cobo-direct.sqlite"
            : "cobo.sqlite"),
    );
    try {
      this.auth = createAuth(this.db, env);
      checkIntegration(this.db, this.auth.direct);
      this.webhookKeys = this.auth.direct
        ? () => fail("forbidden")
        : webhookKeys(env, this.auth.origin);
      this.relayWebhook = this.auth.direct
        ? () => fail("forbidden")
        : createRelay(env.COHUB_BASE_URL);
      if (!this.auth.direct && this.auth.mode !== "dev" && !env.COBO_PLATFORM_MOD_SPACE_ID?.trim())
        throw new Error("Missing COBO_PLATFORM_MOD_SPACE_ID");
      if (this.auth.mode === "dev" && env.NODE_ENV === "development") {
        this.demoClock = Bun.cron("* * * * *", () =>
          tickOffline(this).catch(() => console.error("cobo.demo_clock_failed")),
        ).unref();
      }
    } catch (error) {
      this.db.$client.close();
      throw error;
    }
  }

  private adapter(caller: Principal | Execution) {
    if (this.auth.mode !== "dev")
      return new SdkCohubAdapter(
        caller.cohubUserId,
        "grant" in caller ? caller.client : caller.accessToken,
        this.env.COHUB_BASE_URL,
      );
    const { userId } = caller;
    let fake = this.fakes.get(userId);
    if (!fake) {
      fake = new FakeCohubAdapter(caller.cohubUserId, (input) => demoCheck(this.db, userId, input));
      if ("grant" in caller) fail("unavailable");
      reopenOffline(this.db, userId, fake, this.auth.origin);
      this.fakes.set(userId, fake);
    }
    return fake;
  }

  private prepare(
    userId: string,
    adapter: SdkCohubAdapter | FakeCohubAdapter,
    execution: boolean,
    existingOnly: boolean,
  ) {
    if (existingOnly && this.auth.integration !== "agent") fail("forbidden");
    if (this.auth.direct) {
      if (execution || adapter.kind !== "sdk") fail("forbidden");
      return provisionDirect(
        this.db,
        userId,
        adapter,
        this.env.COHUB_SPACE_ID?.trim(),
        this.auth.integration === "agent" ? this.env.COBO_PLATFORM_MOD_SPACE_ID!.trim() : undefined,
        existingOnly,
      );
    }
    return provisionAssistantSpace(this.db, userId, adapter, {
      origin: this.auth.origin,
      modSpaceId: this.env.COBO_PLATFORM_MOD_SPACE_ID,
      execution,
    });
  }

  // Only serialize the short request phase, never the model generation or SSE lifetime.
  async exclusive<T>(userId: string, work: (feed?: Feed) => Promise<T>): Promise<T> {
    const previous = this.pending.get(userId);
    const task = (async () => {
      await previous?.catch(() => {});
      this.shutdown.signal.throwIfAborted();
      return work(this.feeds.get(userId));
    })();
    this.pending.set(userId, task);
    try {
      return await task;
    } finally {
      if (this.pending.get(userId) === task) this.pending.delete(userId);
    }
  }

  async run<T>(
    caller: Principal | Execution,
    work: (workspace: Workspace) => Promise<T> | T,
    { refreshMemory = false, existingOnly = false }: RunOptions = {},
  ): Promise<T> {
    const { userId } = caller;
    const run = async () => {
      const adapter = this.adapter(caller);
      let deferred = false;
      try {
        const binding = await this.prepare(userId, adapter, "grant" in caller, existingOnly);
        const feed = this.feeds.get(userId) ?? new Feed(this.db, userId, this.auth.integration);
        if (!existingOnly && !this.feeds.has(userId)) {
          for (const { id, itemJson, cohubTurnId, agentPromptHash } of this.db
            .select()
            .from(messages)
            .where(eq(messages.userId, userId))
            .all()) {
            if (itemJson.status !== "streaming") continue;
            const failed = { ...itemJson, status: "failed" as const };
            if (feed.integration === "agent" && itemJson.role === "assistant") {
              failed.parts = [];
              failed.canRecheck = cohubTurnId && agentPromptHash ? true : undefined;
            }
            this.db.update(messages).set({ itemJson: failed }).where(eq(messages.id, id)).run();
          }
          this.feeds.set(userId, feed);
        }
        const ctx: Workspace = {
          ...binding,
          botId: "cos",
          userId,
          feed,
          db: this.db,
          origin: this.auth.origin,
          memoryIdleMs: this.memoryIdleMs,
          offline: adapter.kind === "fake",
          simulate: adapter.kind === "fake" ? demoReply : undefined,
          webhookKeys: (id) => this.webhookKeys(userId, binding.space.id, id),
          signal: this.shutdown.signal,
          background: (run) => {
            deferred = true;
            const job = run.finally(() => adapter.close());
            this.jobs.add(job);
            void job.catch(() => {}).finally(() => this.jobs.delete(job));
          },
        };
        if (!existingOnly && !("grant" in caller) && (!feed.memoryLoaded || refreshMemory)) {
          if (feed.integration === "agent") await initializeAgentMemory(ctx);
          else if (feed.integration === "full") await refreshTeamMemory(ctx);
        }
        return await work(ctx);
      } finally {
        if (!deferred) await adapter.close();
      }
    };
    try {
      return await this.exclusive(userId, run);
    } finally {
      if ("grant" in caller) caller.client.dispose();
    }
  }

  async close() {
    this.demoClock?.stop();
    this.shutdown.abort();
    await Promise.allSettled(this.pending.values());
    for (const feed of this.feeds.values()) feed.close();
    await Promise.allSettled(this.jobs);
    this.db.$client.close();
  }
}
