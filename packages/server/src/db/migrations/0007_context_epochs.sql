CREATE TABLE `context_epochs` (
	`user_id` text NOT NULL,
	`bot_id` text NOT NULL,
	`cohub_space_id` text NOT NULL,
	`retired_session_id` text NOT NULL,
	`next_session_id` text NOT NULL,
	`bootstrap_accepted` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	PRIMARY KEY(`user_id`, `retired_session_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`,`bot_id`) REFERENCES `bots`(`user_id`,`slug`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "context_epochs_distinct" CHECK("retired_session_id" <> "next_session_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `context_epochs_next` ON `context_epochs` (`user_id`,`next_session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `handoffs_owner` ON `handoffs` (`user_id`,`id`);--> statement-breakpoint
CREATE TABLE `handoff_bindings` (
	`handoff_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`from_session_id` text NOT NULL,
	`to_session_id` text NOT NULL,
	`report_session_id` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`,`handoff_id`) REFERENCES `handoffs`(`user_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "handoff_bindings_distinct" CHECK("from_session_id" <> "to_session_id")
);
--> statement-breakpoint
CREATE TRIGGER bots_no_retired_insert BEFORE INSERT ON bots BEGIN
	SELECT RAISE(ABORT, 'retired session') FROM context_epochs
	WHERE user_id = NEW.user_id AND retired_session_id IN (NEW.main_session_id, NEW.memory_session_id);
END;
--> statement-breakpoint
CREATE TRIGGER bots_no_retired_update BEFORE UPDATE OF main_session_id, memory_session_id ON bots BEGIN
	SELECT RAISE(ABORT, 'retired session') FROM context_epochs
	WHERE user_id = NEW.user_id AND retired_session_id IN (NEW.main_session_id, NEW.memory_session_id);
END;
--> statement-breakpoint
CREATE TRIGGER workers_no_retired_insert BEFORE INSERT ON workers BEGIN
	SELECT RAISE(ABORT, 'retired session') FROM context_epochs
	WHERE user_id = NEW.user_id AND retired_session_id = NEW.session_id;
END;
--> statement-breakpoint
CREATE TRIGGER workers_no_retired_update BEFORE UPDATE OF session_id ON workers BEGIN
	SELECT RAISE(ABORT, 'retired session') FROM context_epochs
	WHERE user_id = NEW.user_id AND retired_session_id = NEW.session_id;
END;
