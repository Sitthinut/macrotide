CREATE TABLE `set_securities` (
	`code` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`security_type` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`source` text DEFAULT 'directory' NOT NULL,
	`dividends_fetched_at` text,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	`updated_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_set_securities_name` ON `set_securities` (`name`);--> statement-breakpoint
CREATE TABLE `stock_splits` (
	`symbol` text NOT NULL,
	`ex_date` text NOT NULL,
	`ratio` real NOT NULL,
	PRIMARY KEY(`symbol`, `ex_date`)
);
