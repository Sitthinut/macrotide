ALTER TABLE `holdings` ADD `position_key` text;--> statement-breakpoint
CREATE UNIQUE INDEX `idx_holdings_position` ON `holdings` (`bucket_id`,`position_key`);