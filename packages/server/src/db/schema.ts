import type { DecisionCard, HookTriggerSpec, LoopRun, ThreadItem } from "@cobo/protocol";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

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

export const messages = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey(),
    userId: userId(),
    cohubSessionId: text("cohub_session_id"),
    cohubTurnId: text("cohub_turn_id"),
    itemJson: text("item_json", { mode: "json" }).$type<ThreadItem>().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("messages_thread").on(t.userId, t.createdAt)],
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
    eventId: text("event_id").notNull(),
    collapseKey: text("collapse_key"),
    title: text("title").notNull(),
    delivery: text("delivery", { enum: ["banner", "silent"] }).notNull(),
    createdAt: createdAt(),
    readAt: integer("read_at"),
  },
  (t) => [
    uniqueIndex("notifications_event").on(t.userId, t.eventId),
    index("notifications_inbox").on(t.userId, t.readAt, t.collapseKey),
    check("notifications_delivery", sql`${t.delivery} in ('banner', 'silent')`),
  ],
);

export const loops = sqliteTable(
  "loops",
  {
    id: text("id").primaryKey(),
    userId: userId(),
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
  (t) => [index("loops_owner").on(t.userId)],
);

export const artifacts = sqliteTable(
  "artifacts",
  {
    id: text("artifact_id").primaryKey(),
    userId: userId(),
    cohubSpaceId: text("cohub_space_id").notNull(),
    path: text("path").notNull(),
    mime: text("mime").notNull(),
    hash: text("hash"),
    visibility: text("visibility").notNull().default("private"),
    createdAt: createdAt(),
  },
  (t) => [index("artifacts_owner").on(t.userId)],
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
