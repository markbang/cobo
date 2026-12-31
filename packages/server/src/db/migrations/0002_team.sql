CREATE TABLE `bots` (
	`user_id` text NOT NULL,
	`slug` text NOT NULL,
	`name` text,
	`role` text,
	`instructions` text,
	`anti_jobs` text,
	`avatar` text,
	`is_primary` integer DEFAULT false NOT NULL,
	`main_session_id` text,
	`memory_session_id` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	PRIMARY KEY(`user_id`, `slug`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "bots_primary" CHECK("bots"."is_primary" = ("bots"."slug" = 'cos'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `bots_main_session` ON `bots` (`user_id`,`main_session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `bots_memory_session` ON `bots` (`user_id`,`memory_session_id`);--> statement-breakpoint
CREATE TABLE `handoffs` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`from_bot_id` text NOT NULL,
	`to_bot_id` text NOT NULL,
	`goal` text NOT NULL,
	`status` text DEFAULT 'running' NOT NULL,
	`report` text,
	`artifact_ids` text DEFAULT '[]' NOT NULL,
	`delivery_key` text NOT NULL,
	`source_turn_id` text NOT NULL,
	`target_turn_id` text,
	`report_turn_id` text,
	`depth` integer DEFAULT 1 NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`,`from_bot_id`) REFERENCES `bots`(`user_id`,`slug`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`,`to_bot_id`) REFERENCES `bots`(`user_id`,`slug`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "handoffs_distinct" CHECK("handoffs"."from_bot_id" <> "handoffs"."to_bot_id"),
	CONSTRAINT "handoffs_status" CHECK("handoffs"."status" in ('running', 'completed', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `handoffs_delivery` ON `handoffs` (`user_id`,`from_bot_id`,`source_turn_id`,`delivery_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `handoffs_task` ON `handoffs` (`user_id`,`from_bot_id`,`source_turn_id`,`to_bot_id`,`goal`);--> statement-breakpoint
CREATE UNIQUE INDEX `handoffs_target` ON `handoffs` (`user_id`,`to_bot_id`,`target_turn_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `handoffs_report` ON `handoffs` (`user_id`,`from_bot_id`,`report_turn_id`);--> statement-breakpoint
CREATE INDEX `handoffs_thread` ON `handoffs` (`user_id`,`created_at`);--> statement-breakpoint
INSERT INTO bots (user_id, slug, is_primary, main_session_id, memory_session_id)
SELECT u.id, 'cos', 1, a.main_session_id, a.memory_session_id
FROM users u LEFT JOIN assistants a ON a.user_id = u.id;
--> statement-breakpoint
INSERT INTO bots (user_id, slug) SELECT id, 'pm' FROM users;
--> statement-breakpoint
CREATE TRIGGER users_seed_bots AFTER INSERT ON users BEGIN
	INSERT INTO bots (user_id, slug, is_primary) VALUES (NEW.id, 'cos', 1), (NEW.id, 'pm', 0);
END;
--> statement-breakpoint
CREATE TRIGGER assistants_bind_cos AFTER INSERT ON assistants BEGIN
	UPDATE bots SET main_session_id = NEW.main_session_id, memory_session_id = NEW.memory_session_id,
		updated_at = unixepoch('subsec') * 1000
	WHERE user_id = NEW.user_id AND slug = 'cos';
END;
--> statement-breakpoint
CREATE TRIGGER assistants_rebind_cos AFTER UPDATE OF main_session_id, memory_session_id ON assistants BEGIN
	UPDATE bots SET main_session_id = NEW.main_session_id, memory_session_id = NEW.memory_session_id,
		updated_at = unixepoch('subsec') * 1000
	WHERE user_id = NEW.user_id AND slug = 'cos';
END;
--> statement-breakpoint
CREATE TABLE `__new_artifacts` (
	`artifact_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`bot_id` text DEFAULT 'cos' NOT NULL,
	`cohub_space_id` text NOT NULL,
	`path` text NOT NULL,
	`mime` text NOT NULL,
	`hash` text,
	`visibility` text DEFAULT 'private' NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`,`bot_id`) REFERENCES `bots`(`user_id`,`slug`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO __new_artifacts (rowid, artifact_id, user_id, cohub_space_id, path, mime, hash, visibility, created_at)
SELECT rowid, artifact_id, user_id, cohub_space_id, path, mime, hash, visibility, created_at FROM artifacts;
--> statement-breakpoint
DROP TABLE `artifacts`;--> statement-breakpoint
ALTER TABLE `__new_artifacts` RENAME TO `artifacts`;--> statement-breakpoint
CREATE INDEX `artifacts_owner` ON `artifacts` (`user_id`,`bot_id`);--> statement-breakpoint
CREATE TABLE `__new_loops` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`bot_id` text DEFAULT 'cos' NOT NULL,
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
	`run_json` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`,`bot_id`) REFERENCES `bots`(`user_id`,`slug`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO __new_loops (rowid, id, user_id, title, trigger_json, schedule_cron, timezone, cohub_cron_job_id,
	hook_name, goal_path, enabled, last_digest_hash, last_triggered_at, run_json, created_at, updated_at)
SELECT rowid, id, user_id, title, trigger_json, schedule_cron, timezone, cohub_cron_job_id,
	hook_name, goal_path, enabled, last_digest_hash, last_triggered_at, run_json, created_at, updated_at FROM loops;
--> statement-breakpoint
DROP TABLE `loops`;--> statement-breakpoint
ALTER TABLE `__new_loops` RENAME TO `loops`;--> statement-breakpoint
CREATE INDEX `loops_owner` ON `loops` (`user_id`,`bot_id`);--> statement-breakpoint
CREATE TABLE `__new_notifications` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`bot_id` text DEFAULT 'cos' NOT NULL,
	`event_id` text NOT NULL,
	`collapse_key` text,
	`title` text NOT NULL,
	`delivery` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`read_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`,`bot_id`) REFERENCES `bots`(`user_id`,`slug`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "notifications_delivery" CHECK("__new_notifications"."delivery" in ('banner', 'silent'))
);
--> statement-breakpoint
INSERT INTO __new_notifications (rowid, id, user_id, event_id, collapse_key, title, delivery, created_at, read_at)
SELECT rowid, id, user_id, event_id, collapse_key, title, delivery, created_at, read_at FROM notifications;
--> statement-breakpoint
DROP TABLE `notifications`;--> statement-breakpoint
ALTER TABLE `__new_notifications` RENAME TO `notifications`;--> statement-breakpoint
CREATE UNIQUE INDEX `notifications_event` ON `notifications` (`user_id`,`bot_id`,`event_id`);--> statement-breakpoint
CREATE INDEX `notifications_inbox` ON `notifications` (`user_id`,`bot_id`,`read_at`,`collapse_key`);--> statement-breakpoint
CREATE TABLE `__new_decisions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`bot_id` text DEFAULT 'cos' NOT NULL,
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
	FOREIGN KEY (`user_id`,`bot_id`) REFERENCES `bots`(`user_id`,`slug`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "decisions_status" CHECK("__new_decisions"."status" in ('pending', 'resolved', 'dismissed'))
);
--> statement-breakpoint
INSERT INTO __new_decisions (rowid, id, user_id, message_id, block_id, cohub_session_id, cohub_turn_id, kind,
	title, options_json, status, resolution_json, created_at, updated_at, resolved_at)
SELECT rowid, id, user_id, message_id, block_id, cohub_session_id, cohub_turn_id, kind,
	title, options_json, status, resolution_json, created_at, updated_at, resolved_at FROM decisions;
--> statement-breakpoint
DROP TABLE `decisions`;--> statement-breakpoint
ALTER TABLE `__new_decisions` RENAME TO `decisions`;--> statement-breakpoint
CREATE UNIQUE INDEX `decisions_message_block` ON `decisions` (`user_id`,`message_id`,`block_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `decisions_origin` ON `decisions` (`user_id`,`cohub_session_id`,`cohub_turn_id`,`block_id`);--> statement-breakpoint
CREATE TABLE `__new_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`bot_id` text DEFAULT 'cos' NOT NULL,
	`cohub_session_id` text,
	`cohub_turn_id` text,
	`item_json` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`,`bot_id`) REFERENCES `bots`(`user_id`,`slug`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO __new_messages (rowid, id, user_id, cohub_session_id, cohub_turn_id, item_json, created_at, updated_at)
SELECT rowid, id, user_id, cohub_session_id, cohub_turn_id, item_json, created_at, updated_at FROM messages;
--> statement-breakpoint
DROP TABLE `messages`;--> statement-breakpoint
ALTER TABLE `__new_messages` RENAME TO `messages`;--> statement-breakpoint
CREATE INDEX `messages_thread` ON `messages` (`user_id`,`created_at`);