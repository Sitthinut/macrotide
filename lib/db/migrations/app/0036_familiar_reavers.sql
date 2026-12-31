CREATE TABLE `account_checks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text,
	`bucket_id` text NOT NULL,
	`check_id` text NOT NULL,
	`kind` text NOT NULL,
	`ticker` text NOT NULL,
	`position_key` text NOT NULL,
	`outcome` text NOT NULL,
	`record_units` real NOT NULL,
	`shown_units` real NOT NULL,
	`together` text,
	`as_of` text NOT NULL,
	`figures_from` text NOT NULL,
	`complete` integer NOT NULL,
	`fingerprint` text NOT NULL,
	`checked_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`bucket_id`) REFERENCES `buckets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_account_checks_bucket` ON `account_checks` (`bucket_id`);--> statement-breakpoint
CREATE INDEX `idx_account_checks_check` ON `account_checks` (`check_id`);