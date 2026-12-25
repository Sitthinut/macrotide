CREATE TABLE `storage_guard` (
	`id` integer PRIMARY KEY NOT NULL,
	`max_user_bytes` integer DEFAULT 0 NOT NULL,
	`closed` integer DEFAULT false NOT NULL,
	`version` text
);
--> statement-breakpoint
CREATE TABLE `user_storage` (
	`user_id` text PRIMARY KEY NOT NULL,
	`bytes` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
