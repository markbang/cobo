CREATE TABLE `image_orders` (
	`message_id` text PRIMARY KEY NOT NULL,
	`cohub_space_id` text NOT NULL,
	`cohub_turn_id` text NOT NULL,
	`task_id` text,
	`card` text NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `image_orders_cohub_turn_id_unique` ON `image_orders` (`cohub_turn_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `image_orders_task_id_unique` ON `image_orders` (`task_id`);