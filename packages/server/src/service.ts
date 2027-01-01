import { ProductId } from "@cobo/protocol";
import { and, eq } from "drizzle-orm";
import { initializeAgentMemory } from "./agent-memory";
import { trackSubmission } from "./agent-submissions";
import { createAuth, type Auth, type Principal } from "./auth";
import { resumeCollaboration } from "./cli/collaboration";
import { FakeCohubAdapter, SdkCohubAdapter, type AssistantSpace } from "./cohub";
import { assistants, messages, openDatabase, type CoboDatabase } from "./db";
import { tickOffline } from "./demo-loops";
import { demoCheck } from "./demo-review";
import { demoReply } from "./demo-team";
import { fail } from "./errors";
import { Feed } from "./feed";
import { provisionAssistantSpace, reopenOffline } from "./provision";
import { checkIntegration, provisionDirect } from "./provision/direct";
import { botForSession, refreshTeamMemory } from "./team";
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
  modSpaceId?: string;
  exclusive?: <T>(work: () => Promise<T>) => Promise<T>;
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
  private readonly initialized = new WeakSet<Feed>();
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
      this.webhookKeys =
        this.auth.integration === "direct"
          ? () => fail("forbidden")
          : webhookKeys(env, this.auth.origin);
      this.relayWebhook =
        this.auth.integration === "direct"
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
    execution: Execution | undefined,
    existingOnly: boolean,
  ) {
    if (existingOnly && this.auth.integration !== "agent") fail("forbidden");
    if (this.auth.direct) {
      if (adapter.kind !== "sdk") fail("forbidden");
      if (execution) {
        const { grant } = execution;
        if (!existingOnly || grant.actorUserId !== execution.cohubUserId) fail("forbidden");
        if (grant.exp <= Math.floor(Date.now() / 1000)) fail("unauthorized");
        const ready = this.db
          .select({ id: assistants.mainSessionId })
          .from(assistants)
          .where(
            and(
              eq(assistants.userId, userId),
              eq(assistants.cohubSpaceId, grant.spaceId),
              eq(assistants.spaceState, "ready"),
              eq(assistants.setupVersion, -1),
            ),
          )
          .get();
        if (!ready?.id) fail("forbidden");
      }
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
      execution: !!execution,
    });
  }

  private async resumeTurn(
    ctx: Workspace,
    row: typeof messages.$inferSelect,
    sessionId: string,
    turnId: string,
  ) {
    const { db, userId, space, signal, feed } = ctx;
    function bound() {
      try {
        const bot = botForSession(ctx, sessionId);
        return bot.botId === row.botId && bot.mainSessionId === sessionId ? bot : undefined;
      } catch {
        return undefined;
      }
    }
    const scope = and(
      eq(messages.userId, userId),
      eq(messages.botId, row.botId),
      eq(messages.cohubSessionId, sessionId),
      eq(messages.cohubTurnId, turnId),
    );
    const verified = bound();
    const submission = verified && trackSubmission(verified, row.id);
    let completed = false;
    let root = turnId;
    if (submission && space.waitNative) {
      try {
        const timeout = AbortSignal.timeout(10 * 60_000);
        completed =
          (await space.waitNative(sessionId, turnId, AbortSignal.any([signal, timeout]), (id) => {
            root = id;
          })) === "completed";
      } catch {
        if (signal.aborted) return submission.finish();
        // An unavailable status cannot invalidate an already committed delivery.
        completed = db
          .select({ item: messages.itemJson })
          .from(messages)
          .where(scope)
          .all()
          .some(
            ({ item }) =>
              item.role === "assistant" && item.status === "complete" && item.parts.length > 0,
          );
      }
    }
    if (signal.aborted) return submission?.finish();
    if (submission && completed && root !== turnId) {
      try {
        submission.verify(root, true);
      } catch {
        completed = false;
      }
    }
    const status = completed && bound() ? "complete" : "failed";
    const changed = db
      .update(messages)
      .set({
        itemJson: { ...row.itemJson, status },
        cohubTurnId: status === "complete" ? root : turnId,
        updatedAt: Date.now(),
      })
      .where(and(scope, eq(messages.id, row.id), eq(messages.itemJson, row.itemJson)))
      .returning({ id: messages.id })
      .get();
    if (changed && verified) feed.publish();
    await submission?.finish(changed && status === "complete" ? root : undefined);
  }

  private settleInterrupted(ctx: Workspace) {
    const { feed } = ctx;
    const rows = this.db.select().from(messages).where(eq(messages.userId, feed.userId)).all();
    for (const row of rows) {
      if (row.itemJson.status !== "streaming") continue;
      const item = { ...row.itemJson };
      item.status = "failed";
      if (feed.integration === "agent" && item.role === "assistant") {
        item.parts = [];
        item.canRecheck = row.cohubTurnId && row.agentPromptHash ? true : undefined;
      } else if (
        feed.integration === "agent" &&
        item.role === "user" &&
        row.cohubSessionId &&
        row.cohubTurnId &&
        ProductId.safeParse(row.cohubSessionId).success &&
        ProductId.safeParse(row.cohubTurnId).success
      ) {
        ctx.background(this.resumeTurn(ctx, row, row.cohubSessionId, row.cohubTurnId));
        continue;
      }
      this.db.update(messages).set({ itemJson: item }).where(eq(messages.id, row.id)).run();
    }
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
    const execution = "grant" in caller ? caller : undefined;
    let deferred = false;
    const run = async () => {
      const adapter = this.adapter(caller);
      const background: Promise<void>[] = [];
      try {
        const binding = await this.prepare(userId, adapter, execution, existingOnly);
        const feed = this.feeds.get(userId) ?? new Feed(this.db, userId, this.auth.integration);
        this.feeds.set(userId, feed);
        const ctx: Workspace = {
          ...binding,
          botId: "cos",
          userId,
          feed,
          db: this.db,
          origin: this.auth.origin,
          ...(this.auth.integration === "agent" &&
            !execution && {
              modSpaceId: this.env.COBO_PLATFORM_MOD_SPACE_ID!.trim(),
              exclusive: <T>(work: () => Promise<T>) => this.exclusive(userId, work),
            }),
          memoryIdleMs: this.memoryIdleMs,
          offline: adapter.kind === "fake",
          simulate: adapter.kind === "fake" ? demoReply : undefined,
          webhookKeys: (id) => this.webhookKeys(userId, binding.space.id, id),
          signal: this.shutdown.signal,
          background: (job) => {
            background.push(job.catch(() => {}));
          },
        };
        const loadMemory = !existingOnly && !execution && (!feed.memoryLoaded || refreshMemory);
        if (loadMemory && feed.integration === "agent") await initializeAgentMemory(ctx);
        if (!existingOnly && !this.initialized.has(feed)) {
          this.settleInterrupted(ctx);
          if (!execution && feed.integration === "agent") resumeCollaboration(ctx);
          this.initialized.add(feed);
        }
        if (loadMemory && feed.integration === "full") await refreshTeamMemory(ctx);
        return await work(ctx);
      } finally {
        if (!background.length) await adapter.close();
        else {
          deferred = true;
          const job = (async () => {
            try {
              // A running job may enqueue more work on this same adapter.
              while (background.length) await Promise.all(background.splice(0));
              await adapter.close();
            } finally {
              execution?.client.dispose();
            }
          })();
          this.jobs.add(job);
          void job.catch(() => {}).finally(() => this.jobs.delete(job));
        }
      }
    };
    try {
      return await this.exclusive(userId, run);
    } finally {
      if (!deferred) execution?.client.dispose();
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
