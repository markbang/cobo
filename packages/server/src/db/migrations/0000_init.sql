CREATE TABLE `artifacts` (
	`artifact_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`cohub_space_id` text NOT NULL,
	`path` text NOT NULL,
	`mime` text NOT NULL,
	`hash` text,
	`visibility` text DEFAULT 'private' NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `artifacts_owner` ON `artifacts` (`user_id`);--> statement-breakpoint
CREATE TABLE `assistants` (
	`user_id` text PRIMARY KEY NOT NULL,
	`cohub_space_id` text,
	`space_state` text DEFAULT 'provisioning' NOT NULL,
	`main_session_id` text,
	`memory_session_id` text,
	`setup_version` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistants_state" CHECK("assistants"."space_state" in ('provisioning', 'ready', 'migrating')),
	CONSTRAINT "assistants_space" CHECK("assistants"."space_state" = 'provisioning' or "assistants"."cohub_space_id" is not null)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistants_cohub_space_id_unique` ON `assistants` (`cohub_space_id`);--> statement-breakpoint
CREATE TABLE `decisions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`message_id` text NOT NULL,
	`block_id` text NOT NULL,
	`cohub_session_id` text NOT NULL,
	`cohub_turn_id` text NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`options_json` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`resolution_json` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`resolved_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "decisions_status" CHECK("decisions"."status" in ('pending', 'resolved', 'dismissed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `decisions_message_block` ON `decisions` (`user_id`,`message_id`,`block_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `decisions_origin` ON `decisions` (`user_id`,`cohub_session_id`,`cohub_turn_id`,`block_id`);--> statement-breakpoint
CREATE TABLE `hook_deliveries` (
	`user_id` text NOT NULL,
	`cohub_space_id` text NOT NULL,
	`delivery_key` text NOT NULL,
	`received_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	PRIMARY KEY(`user_id`, `cohub_space_id`, `delivery_key`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `logto_sessions` (
	`session_id` text PRIMARY KEY NOT NULL,
	`data` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `logto_sessions_expiry` ON `logto_sessions` (`expires_at`);--> statement-breakpoint
CREATE TABLE `loops` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`title` text NOT NULL,
	`trigger_json` text NOT NULL,
	`schedule_cron` text,
	`timezone` text,
	`cohub_cron_job_id` text,
	`hook_name` text,
	`goal_path` text,
	`enabled` integer DEFAULT true NOT NULL,
	`last_digest_hash` text,
	`last_triggered_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `loops_owner` ON `loops` (`user_id`);--> statement-breakpoint
CREATE TABLE `messages` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`cohub_session_id` text,
	`cohub_turn_id` text,
	`item_json` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `messages_thread` ON `messages` (`user_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `notifications` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`event_id` text NOT NULL,
	`collapse_key` text,
	`title` text NOT NULL,
	`delivery` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`read_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "notifications_delivery" CHECK("notifications"."delivery" in ('banner', 'silent'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notifications_event` ON `notifications` (`user_id`,`event_id`);--> statement-breakpoint
CREATE INDEX `notifications_inbox` ON `notifications` (`user_id`,`read_at`,`collapse_key`);--> statement-breakpoint
CREATE TABLE `user_preferences` (
	`user_id` text PRIMARY KEY NOT NULL,
	`locale` text DEFAULT 'zh-CN' NOT NULL,
	`theme` text DEFAULT 'system' NOT NULL,
	`notifications_enabled` integer DEFAULT true NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`logto_sub` text NOT NULL,
	`cohub_user_id` text NOT NULL,
	`display_name` text NOT NULL,
	`avatar_url` text,
	`email` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_logto_sub_unique` ON `users` (`logto_sub`);--> statement-breakpoint
CREATE UNIQUE INDEX `users_cohub_user_id_unique` ON `users` (`cohub_user_id`);