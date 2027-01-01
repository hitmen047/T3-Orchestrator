CREATE TABLE `task_links` (
	`id` text PRIMARY KEY NOT NULL,
	`board_id` text NOT NULL,
	`source_task_id` text NOT NULL,
	`target_task_id` text NOT NULL,
	`source_finding_id` text,
	`kind` text NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`snapshot` text NOT NULL,
	`created_at` text NOT NULL,
	`retired_at` text,
	FOREIGN KEY (`board_id`) REFERENCES `boards`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_finding_id`) REFERENCES `review_findings`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `task_links_source` ON `task_links` (`source_task_id`);--> statement-breakpoint
CREATE INDEX `task_links_target` ON `task_links` (`target_task_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `task_links_transfer` ON `task_links` (`source_finding_id`) WHERE "task_links"."retired_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX `task_links_context` ON `task_links` (`source_task_id`,`target_task_id`,`kind`) WHERE "task_links"."source_finding_id" is null and "task_links"."retired_at" is null;--> statement-breakpoint
ALTER TABLE `boards` ADD `findings_assistant` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `finding_id` text REFERENCES review_findings(id);--> statement-breakpoint
CREATE INDEX `runs_finding` ON `runs` (`finding_id`) WHERE "runs"."finding_id" is not null;--> statement-breakpoint
ALTER TABLE `tasks` ADD `finding_check` text;--> statement-breakpoint
CREATE INDEX `review_findings_task_status` ON `review_findings` (`task_id`,`status`);