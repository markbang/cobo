CREATE TABLE `workers` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`bot_id` text NOT NULL,
	`cohub_space_id` text NOT NULL,
	`owner_session_id` text NOT NULL,
	`session_id` text NOT NULL,
	`spawn_key` text NOT NULL,
	`turn_id` text,
	`wake_turn_id` text,
	`status` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`,`bot_id`) REFERENCES `bots`(`user_id`,`slug`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "workers_distinct" CHECK("workers"."owner_session_id" <> "workers"."session_id"),
	CONSTRAINT "workers_status" CHECK("workers"."status" in ('running', 'reported', 'completed', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workers_spawn` ON `workers` (`user_id`,`spawn_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `workers_session` ON `workers` (`user_id`,`session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `workers_wake` ON `workers` (`user_id`,`bot_id`,`wake_turn_id`);
