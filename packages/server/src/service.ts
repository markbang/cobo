import type { Preferences } from "@cobo/protocol";
import { eq } from "drizzle-orm";
import { createAuth, readViewer, type Auth, type Principal } from "./auth";
import { FakeCohubAdapter, SdkCohubAdapter, type AssistantSpace, type CohubAdapter } from "./cohub";
import { messages, openDatabase, type CoboDatabase } from "./db";
import { demoCards } from "./demo-cards";
import { tickOffline } from "./demo-loops";
import { fail } from "./errors";
import { Feed } from "./feed";
import { provisionAssistantSpace, reopenOffline } from "./provision";
import { refreshTeamMemory } from "./team";
import { createRelay, webhookKeys } from "./webhooks";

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
  memorySessionId: string;
  memoryIdleMs: number;
  offline: boolean;
  webhookKeys: (id: string) => { external: string; relay: string };
  signal: AbortSignal;
  background: (run: Promise<void>) => void;
};

async function* demo(text: string, locale: Preferences["locale"]) {
  const zh = locale === "zh-CN";
  if (/^\[cobo-loop:[\w-]+\]\n/.test(text)) {
    const title = text.split("\n")[1];
    yield zh ? `${title}：已检查，没有待处理事项。` : `${title}: Checked, nothing needs attention.`;
    return;
  }
  const time = /^(08:00|09:00)$/.exec(text)?.[1];
  const parts = time
    ? zh
      ? ["选好了，", `工作日晨报时间是 ${time}。`]
      : ["Got it. ", `Weekday briefings at ${time}.`]
    : [
        zh ? "工作日的晨报，" : "For your weekday briefing, ",
        zh
          ? "我建议先列今天的日程，再列需要你拍板的事。"
          : "I’d put your calendar first, then decisions that need your attention.",
        "\n\n<interac",
        'tion-json>{"version":1,',
        `"fallback":"${zh ? "晨报选 08:00 还是 09:00？" : "Briefing at 08:00 or 09:00?"}",`,
        `"component":{"kind":"decision","title":"${zh ? "工作日几点看晨报？" : "When should your weekday briefing arrive?"}",`,
        '"options":[{"id":"early","label":"08:00"},{"id":"later","label":"09:00"}]}}</interaction-',
        "json>",
      ];
  for (const chunk of demoCards(text, locale) ?? parts) {
    await Bun.sleep(90);
    yield chunk;
  }
}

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
      env.COBO_DB_PATH ?? (env.COBO_AUTH_MODE === "dev" ? ":memory:" : "cobo.sqlite"),
    );
    try {
      this.auth = createAuth(this.db, env);
      this.webhookKeys = webhookKeys(env, this.auth.origin);
      this.relayWebhook = createRelay(env.COHUB_BASE_URL);
      if (this.auth.mode !== "dev" && !env.COBO_PLATFORM_MOD_SPACE_ID?.trim())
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
      fake = new FakeCohubAdapter(caller.cohubUserId, ({ text }) =>
        demo(text, readViewer(this.db, userId).preferences.locale),
      );
      if ("grant" in caller) fail("unavailable");
      reopenOffline(this.db, userId, fake, this.auth.origin);
      this.fakes.set(userId, fake);
    }
    return fake;
  }

  private prepare(userId: string, adapter: CohubAdapter, execution: boolean) {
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
    refreshMemory = false,
  ): Promise<T> {
    const { userId } = caller;
    const run = async () => {
      const adapter = this.adapter(caller);
      let deferred = false;
      try {
        const binding = await this.prepare(userId, adapter, "grant" in caller);
        let feed = this.feeds.get(userId);
        if (!feed) {
          feed = new Feed(this.db, userId);
          for (const { id, itemJson } of this.db
            .select()
            .from(messages)
            .where(eq(messages.userId, userId))
            .all()) {
            if (itemJson.status === "streaming")
              this.db
                .update(messages)
                .set({ itemJson: { ...itemJson, status: "failed" } })
                .where(eq(messages.id, id))
                .run();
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
          webhookKeys: (id) => this.webhookKeys(userId, binding.space.id, id),
          signal: this.shutdown.signal,
          background: (run) => {
            deferred = true;
            const job = run.finally(() => adapter.close());
            this.jobs.add(job);
            void job.catch(() => {}).finally(() => this.jobs.delete(job));
          },
        };
        if (!("grant" in caller) && (!feed.memoryLoaded || refreshMemory))
          await refreshTeamMemory(ctx);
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
