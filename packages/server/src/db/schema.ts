import type {
  AvatarMime,
  AvatarSlot,
  DecisionCard,
  HookTriggerSpec,
  LoopRun,
  ThreadItem,
} from "@cobo/protocol";
import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  blob,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { StoredWork } from "./message";

const createdAt = () =>
  integer("created_at")
    .notNull()
    .default(sql`(unixepoch('subsec') * 1000)`);
const updatedAt = () =>
  integer("updated_at")
    .notNull()
    .default(sql`(unixepoch('subsec') * 1000)`);

export const logtoSessions = sqliteTable(
  "logto_sessions",
  {
    sessionId: text("session_id").primaryKey(),
    data: text("data").notNull(),
    version: integer("version").notNull().default(1),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [index("logto_sessions_expiry").on(t.expiresAt)],
);

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  logtoSub: text("logto_sub").notNull().unique(),
  cohubUserId: text("cohub_user_id").notNull().unique(),
  displayName: text("display_name").notNull(),
  avatarUrl: text("avatar_url"),
  email: text("email"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

const userId = () =>
  text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" });

export const userPreferences = sqliteTable("user_preferences", {
  userId: userId().primaryKey(),
  locale: text("locale", { enum: ["zh-CN", "en"] })
    .notNull()
    .default("zh-CN"),
  theme: text("theme", { enum: ["light", "dark", "system"] })
    .notNull()
    .default("system"),
  notifications: integer("notifications_enabled", { mode: "boolean" }).notNull().default(true),
  updatedAt: updatedAt(),
});

export const assistants = sqliteTable(
  "assistants",
  {
    userId: userId().primaryKey(),
    cohubSpaceId: text("cohub_space_id").unique(),
    spaceState: text("space_state", { enum: ["provisioning", "ready", "migrating"] })
      .notNull()
      .default("provisioning"),
    mainSessionId: text("main_session_id"),
    memorySessionId: text("memory_session_id"),
    setupVersion: integer("setup_version").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("assistants_state", sql`${t.spaceState} in ('provisioning', 'ready', 'migrating')`),
    check(
      "assistants_space",
      sql`${t.spaceState} = 'provisioning' or ${t.cohubSpaceId} is not null`,
    ),
  ],
);

export const bots = sqliteTable(
  "bots",
  {
    userId: userId(),
    slug: text("slug").notNull(),
    name: text("name"),
    role: text("role"),
    instructions: text("instructions"),
    antiJobs: text("anti_jobs"),
    avatar: text("avatar", { enum: ["cos", "pm", "mint", "plum", "coral", "indigo"] }),
    isPrimary: integer("is_primary", { mode: "boolean" }).notNull().default(false),
    mainSessionId: text("main_session_id"),
    memorySessionId: text("memory_session_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.slug] }),
    check("bots_primary", sql`${t.isPrimary} = (${t.slug} = 'cos')`),
    uniqueIndex("bots_main_session").on(t.userId, t.mainSessionId),
    uniqueIndex("bots_memory_session").on(t.userId, t.memorySessionId),
  ],
);

const botId = () => text("bot_id").notNull().default("cos");
const botReference = (owner: AnySQLiteColumn, slug: AnySQLiteColumn) =>
  foreignKey({ columns: [owner, slug], foreignColumns: [bots.userId, bots.slug] });

export const botAvatars = sqliteTable(
  "bot_avatars",
  {
    userId: userId(),
    botId: text("bot_id").notNull(),
    slot: text("slot").$type<AvatarSlot>().notNull(),
    id: text("id").notNull().unique(),
    mime: text("mime").$type<AvatarMime>().notNull(),
    bytes: blob("bytes", { mode: "buffer" }).$type<Uint8Array>().notNull(),
  },
  (t) => [
    botReference(t.userId, t.botId).onDelete("cascade"),
    primaryKey({ columns: [t.userId, t.botId, t.slot] }),
    check(
      "bot_avatars_slot",
      sql`${t.slot} in ('still', 'idle', 'thinking', 'working', 'waiting', 'error')`,
    ),
    check(
      "bot_avatars_mime",
      sql`${t.mime} in ('image/png', 'image/apng', 'image/jpeg', 'image/webp', 'image/gif', 'video/webm', 'video/mp4')`,
    ),
    check(
      "bot_avatars_size",
      sql`typeof(${t.bytes}) = 'blob' and length(${t.bytes}) between 1 and 5242880`,
    ),
  ],
);

export const contextEpochs = sqliteTable(
  "context_epochs",
  {
    userId: userId(),
    botId: text("bot_id").notNull(),
    cohubSpaceId: text("cohub_space_id").notNull(),
    retiredSessionId: text("retired_session_id").notNull(),
    nextSessionId: text("next_session_id").notNull(),
    bootstrapAccepted: integer("bootstrap_accepted", { mode: "boolean" }).notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    botReference(t.userId, t.botId),
    primaryKey({ columns: [t.userId, t.retiredSessionId] }),
    uniqueIndex("context_epochs_next").on(t.userId, t.nextSessionId),
    check("context_epochs_distinct", sql`${t.retiredSessionId} <> ${t.nextSessionId}`),
  ],
);

export const handoffs = sqliteTable(
  "handoffs",
  {
    id: text("id").primaryKey(),
    userId: userId(),
    fromBotId: text("from_bot_id").notNull(),
    toBotId: text("to_bot_id").notNull(),
    goal: text("goal").notNull(),
    status: text("status", { enum: ["running", "completed", "failed"] })
      .notNull()
      .default("running"),
    report: text("report"),
    artifactIds: text("artifact_ids", { mode: "json" }).$type<string[]>().notNull().default([]),
    deliveryKey: text("delivery_key").notNull(),
    sourceTurnId: text("source_turn_id").notNull(),
    targetTurnId: text("target_turn_id"),
    reportTurnId: text("report_turn_id"),
    depth: integer("depth").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    botReference(t.userId, t.fromBotId),
    botReference(t.userId, t.toBotId),
    check("handoffs_distinct", sql`${t.fromBotId} <> ${t.toBotId}`),
    check("handoffs_status", sql`${t.status} in ('running', 'completed', 'failed')`),
    uniqueIndex("handoffs_owner").on(t.userId, t.id),
    uniqueIndex("handoffs_delivery").on(t.userId, t.fromBotId, t.sourceTurnId, t.deliveryKey),
    uniqueIndex("handoffs_task").on(t.userId, t.fromBotId, t.sourceTurnId, t.toBotId, t.goal),
    uniqueIndex("handoffs_target").on(t.userId, t.toBotId, t.targetTurnId),
    uniqueIndex("handoffs_report").on(t.userId, t.fromBotId, t.reportTurnId),
    index("handoffs_thread").on(t.userId, t.createdAt),
  ],
);

export const handoffBindings = sqliteTable(
  "handoff_bindings",
  {
    handoffId: text("handoff_id").primaryKey(),
    userId: userId(),
    fromSessionId: text("from_session_id").notNull(),
    toSessionId: text("to_session_id").notNull(),
    reportSessionId: text("report_session_id"),
  },
  (t) => [
    foreignKey({
      columns: [t.userId, t.handoffId],
      foreignColumns: [handoffs.userId, handoffs.id],
    }).onDelete("cascade"),
    check("handoff_bindings_distinct", sql`${t.fromSessionId} <> ${t.toSessionId}`),
  ],
);

export const workers = sqliteTable(
  "workers",
  {
    id: text("id").primaryKey(),
    userId: userId(),
    botId: text("bot_id").notNull(),
    cohubSpaceId: text("cohub_space_id").notNull(),
    ownerSessionId: text("owner_session_id").notNull(),
    sessionId: text("session_id").notNull(),
    spawnKey: text("spawn_key").notNull(),
    turnId: text("turn_id"),
    wakeTurnId: text("wake_turn_id"),
    status: text("status", { enum: ["running", "reported", "completed", "failed"] }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    botReference(t.userId, t.botId),
    check("workers_distinct", sql`${t.ownerSessionId} <> ${t.sessionId}`),
    check("workers_status", sql`${t.status} in ('running', 'reported', 'completed', 'failed')`),
    uniqueIndex("workers_spawn").on(t.userId, t.spawnKey),
    uniqueIndex("workers_session").on(t.userId, t.sessionId),
    uniqueIndex("workers_wake").on(t.userId, t.botId, t.wakeTurnId),
  ],
);

export const messages = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey(),
    userId: userId(),
    botId: botId(),
    cohubSessionId: text("cohub_session_id"),
    cohubTurnId: text("cohub_turn_id"),
    agentPromptHash: text("agent_prompt_hash"),
    itemJson: text("item_json", { mode: "json" }).$type<ThreadItem>().notNull(),
    workJson: text("work_json", { mode: "json" }).$type<StoredWork>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    botReference(t.userId, t.botId),
    index("messages_thread").on(t.userId, t.createdAt),
    check("messages_work_json", sql`${t.workJson} is null or json_valid(${t.workJson})`),
  ],
);

export const writeReceipts = sqliteTable(
  "write_receipts",
  {
    userId: userId(),
    clientRequestId: text("client_request_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
    pendingId: text("pending_id"),
    messageId: text("message_id").references(() => messages.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.clientRequestId] }),
    uniqueIndex("write_receipts_message").on(t.messageId),
  ],
);

type Brief = Extract<DecisionCard, { kind: "brief" }>;
type Resolution =
  | { optionId: string }
  | { optionIds: string[] }
  | NonNullable<Brief["confirmation"]>;

export const decisions = sqliteTable(
  "decisions",
  {
    id: text("id").primaryKey(),
    userId: userId(),
    botId: botId(),
    messageId: text("message_id").notNull(),
    blockId: text("block_id").notNull(),
    cohubSessionId: text("cohub_session_id").notNull(),
    cohubTurnId: text("cohub_turn_id").notNull(),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    optionsJson: text("options_json", { mode: "json" })
      .$type<DecisionCard["options"] | Pick<Brief, "time" | "parameters">>()
      .notNull(),
    status: text("status", { enum: ["pending", "resolved", "dismissed"] })
      .notNull()
      .default("pending"),
    resolutionJson: text("resolution_json", { mode: "json" }).$type<Resolution>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    resolvedAt: integer("resolved_at"),
  },
  (t) => [
    botReference(t.userId, t.botId),
    uniqueIndex("decisions_message_block").on(t.userId, t.messageId, t.blockId),
    uniqueIndex("decisions_origin").on(t.userId, t.cohubSessionId, t.cohubTurnId, t.blockId),
    check("decisions_status", sql`${t.status} in ('pending', 'resolved', 'dismissed')`),
  ],
);

export const notifications = sqliteTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    userId: userId(),
    botId: botId(),
    eventId: text("event_id").notNull(),
    collapseKey: text("collapse_key"),
    title: text("title").notNull(),
    delivery: text("delivery", { enum: ["banner", "silent"] }).notNull(),
    createdAt: createdAt(),
    readAt: integer("read_at"),
  },
  (t) => [
    botReference(t.userId, t.botId),
    uniqueIndex("notifications_event").on(t.userId, t.botId, t.eventId),
    index("notifications_inbox").on(t.userId, t.botId, t.readAt, t.collapseKey),
    check("notifications_delivery", sql`${t.delivery} in ('banner', 'silent')`),
  ],
);

export const loops = sqliteTable(
  "loops",
  {
    id: text("id").primaryKey(),
    userId: userId(),
    botId: botId(),
    title: text("title").notNull(),
    triggerJson: text("trigger_json", { mode: "json" }).$type<HookTriggerSpec>().notNull(),
    scheduleCron: text("schedule_cron"),
    timezone: text("timezone"),
    cohubCronJobId: text("cohub_cron_job_id"),
    hookName: text("hook_name"),
    goalPath: text("goal_path"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    lastDigestHash: text("last_digest_hash"),
    lastTriggeredAt: integer("last_triggered_at"),
    runJson: text("run_json", { mode: "json" }).$type<
      LoopRun & { turnId: string | null; eventKey?: string }
    >(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [botReference(t.userId, t.botId), index("loops_owner").on(t.userId, t.botId)],
);

export const artifacts = sqliteTable(
  "artifacts",
  {
    id: text("artifact_id").primaryKey(),
    userId: userId(),
    botId: botId(),
    cohubSpaceId: text("cohub_space_id").notNull(),
    path: text("path").notNull(),
    mime: text("mime").notNull(),
    hash: text("hash"),
    visibility: text("visibility").notNull().default("private"),
    createdAt: createdAt(),
    size: integer("size"),
  },
  (t) => [
    botReference(t.userId, t.botId),
    index("artifacts_owner").on(t.userId, t.botId),
    check(
      "artifacts_size",
      sql`${t.size} is null or (typeof(${t.size}) = 'integer' and ${t.size} between 0 and 134217728)`,
    ),
  ],
);

export const hookDeliveries = sqliteTable(
  "hook_deliveries",
  {
    userId: userId(),
    cohubSpaceId: text("cohub_space_id").notNull(),
    deliveryKey: text("delivery_key").notNull(),
    receivedAt: integer("received_at")
      .notNull()
      .default(sql`(unixepoch('subsec') * 1000)`),
  },
  (t) => [primaryKey({ columns: [t.userId, t.cohubSpaceId, t.deliveryKey] })],
);
