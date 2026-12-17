CREATE TABLE `fund_code_claims` (
	`code_key` text NOT NULL,
	`proj_id` text NOT NULL,
	`class_name` text NOT NULL,
	`source` text NOT NULL,
	`first_seen` text NOT NULL,
	`last_seen` text NOT NULL,
	PRIMARY KEY(`code_key`, `proj_id`, `class_name`)
);
--> statement-breakpoint
CREATE INDEX `idx_fund_code_claims_fund` ON `fund_code_claims` (`proj_id`,`class_name`);